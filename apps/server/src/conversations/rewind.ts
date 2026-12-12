/**
 * Removing the end of a conversation: a rewind to one of its messages, or the
 * old reply a retry replaces (#166).
 *
 * `delete.ts` knows what deleting a whole conversation means; this is the
 * only thing that removes part of one, and it follows the same setting. With
 * retention off the removed rows are erased. With "keep for an audit" on they
 * are stamped `deletedAt` — gone for everyone using the conversation and for
 * the model, readable by admins in the transcript — or rewinding would be a
 * way round the audit.
 *
 * What "the end" is: every row created at or after the message rewound to.
 * `createdAt`, not lamport, because a summary written inside a run is placed
 * just *below* the message that run was answering (`cutoffBefore`), yet it was
 * that run's work and goes with it.
 */
import { v4 as uuid } from "uuid";
import { db, and, desc, eq, gt, gte, inArray, isNull, ne, sql } from "@loxaic/db";
import { attachments, conversations, messages, sandboxes, usageRecords } from "@loxaic/db/schema";
import {
  isRetryNote,
  isServerNote,
  RUN_ANSWER_AGAIN_NUDGE,
  RUN_CONTINUE_NUDGE,
  type AttachmentRef,
  type ContentBlock,
} from "@loxaic/types";
import { getConversationSettings } from "../settings.ts";
import { assertConversationAccess, NotFoundError } from "../streams/authz.ts";
import { getStreamBroker, hasStreamBroker } from "../streams/index.ts";
import { claimConversation, unregisterRun } from "../streams/registry.ts";
import { announceConversationEvent } from "../streams/watchers.ts";
import { checkpointsSince, dropTurns, hasCheckpointsSince, restoreCheckpoints, type RestoreReport } from "../agent/checkpoints.ts";
import { attachActiveSandbox, attachRunningSandbox } from "../agent/sandbox-manager.ts";
import type { SandboxHandle } from "../sandbox/provider.ts";
import { eraseRunReviews, removeRunReviewsSince } from "../streams/runs/run-reviews.ts";
import { monotonicLamport } from "../streams/runs/engine.ts";

/** What a rewind does: the conversation and the files the agent edited (the
 * default), the conversation alone, or the files alone. */
export type RewindScope = "both" | "conversation" | "files";

export function isRewindScope(value: unknown): value is RewindScope {
  return value === "both" || value === "conversation" || value === "files";
}

/** A rewind or retry that cannot be done, with the reason the person sees. */
export class RewindError extends Error {
  constructor(
    readonly code: "not_rewindable" | "nothing_to_retry" | "not_retryable",
    message: string,
  ) {
    super(message);
    this.name = "RewindError";
  }
}

/** The message a run answers, as a starter needs it. */
export interface AnsweredRow {
  id: string;
  lamport: number;
  parentId: string | null;
  text: string;
  attachments: AttachmentRef[];
}

export interface RewindResult {
  /** The rewound message's text, to put back in the composer. */
  text: string;
  /** Its attachments — only for the person who sent it, since only the
   * uploader may send an attachment again. */
  attachments: AttachmentRef[];
  /** True when it had attachments that are not the caller's to send. */
  attachmentsWithheld: boolean;
  removedIds: string[];
  /** What a files restore put back and what it could not; null when files
   * were not asked for. */
  files: RestoreReport | null;
}

export interface RewindPreview {
  /** The messages people typed that would go, the rewound one included. */
  turns: number;
  /** How many of those someone else sent. */
  others: number;
  /** Whether admins can still read what is removed (audit retention). */
  retained: boolean;
  /** Files the agent's edit tools changed from here on, which a rewind can
   * put back. 0 hides the file choices. */
  files: number;
}

/**
 * Rewinds `conversationId` to `messageId`: that message and everything after
 * it are removed, and its text comes back for the composer. Editors only — the
 * same people who can send — and never while a run is going (the claim is
 * refused with `ConversationBusyError`, which the routes answer with 409).
 */
export async function rewindConversation(input: {
  userId: string;
  conversationId: string;
  messageId: string;
  /** Default "both". */
  scope?: RewindScope;
}): Promise<RewindResult> {
  const scope = input.scope ?? "both";
  const { userId, conversationId: convId } = input;
  const grant = await assertConversationAccess(userId, convId, "editor");
  if (grant.kind === "subagent") throw new NotFoundError();
  // Held for the whole rewind: a send arriving meanwhile is refused, never
  // written into the suffix being removed. A stream id of its own, which no
  // stream ever has, so nothing can tap or stop it — which is why a files
  // restore under it is bounded by time (`restoreFiles`).
  const claim = {
    streamId: `rewind-${uuid()}`,
    conversationId: convId,
    userId,
    abort: new AbortController(),
    approvals: new Map(),
  };
  claimConversation(claim);
  try {
    const target = await rewindTarget(convId, input.messageId);
    // Files first: a restore reads the checkpoints of the turns about to go.
    const files =
      scope === "conversation" ? null : await restoreFiles(convId, target.createdAt, { inclusive: true }, claim.abort.signal);
    if (scope === "files") {
      // The conversation stays, and so do its checkpoints: the same point can
      // be restored again.
      return { text: target.text, attachments: [], attachmentsWithheld: false, removedIds: [], files };
    }
    const removed = await removeSuffix(convId, target, { inclusive: true, reason: "rewind" });
    await dropRemovedCheckpoints(convId, removed.removedIds);
    const mine = target.authorUserId === userId;
    if (mine && target.attachments.length > 0) await refreshAttachments(target.attachments.map((a) => a.ref));
    return {
      text: target.text,
      attachments: mine ? target.attachments : [],
      attachmentsWithheld: !mine && target.attachments.length > 0,
      removedIds: removed.removedIds,
      files,
    };
  } finally {
    unregisterRun(claim.streamId);
  }
}

/** What a rewind to `messageId` would remove, for the confirm dialog. */
export async function previewRewind(input: {
  userId: string;
  conversationId: string;
  messageId: string;
}): Promise<RewindPreview> {
  const { userId, conversationId: convId } = input;
  const grant = await assertConversationAccess(userId, convId, "editor");
  if (grant.kind === "subagent") throw new NotFoundError();
  const target = await rewindTarget(convId, input.messageId);
  const rows = await suffixRows(convId, target.id, true);
  const typed = rows.filter((r) => r.authorType === "user" && !isServerNote(textOf(r.content as ContentBlock[]), r.authorUserId));
  return {
    turns: typed.length,
    others: typed.filter((r) => r.authorUserId !== userId).length,
    retained: getConversationSettings().keepDeleted,
    files: await hasCheckpointsSince(convId, target.createdAt),
  };
}

/** Files the newest message's turn changed, for retry's file question. */
export async function retryFileCount(convId: string): Promise<number> {
  const row = await newestTyped(convId);
  return row ? hasCheckpointsSince(convId, row.createdAt, false) : 0;
}

/** What a retry answers. */
export interface RetryPoint {
  /** The newest typed message again, or a note after the steps kept. A note
   * has no author: the run's `message.start` says so (start-run.ts). */
  row: AnsweredRow & { authorUserId?: null };
  /** The typed message whose turn the run carries on, when steps were kept:
   * its file checkpoints stay that turn's, so a later rewind or retry of it
   * still puts back the files from before the first attempt. Null when the
   * typed message itself is answered, which is its own turn already. */
  turnMessageId: string | null;
  /** What putting files back did; null when none were asked for. */
  files: RestoreReport | null;
}

/** A row of the turn being retried, as `retryPlan` reads it. */
export interface TurnTail {
  authorType: string;
  authorUserId: string | null;
  status: string;
  errorCode?: string | null;
  content: ContentBlock[];
}

/** Said when a retry would only fail the same way: the steps it keeps no
 * longer fit the model's context, and nothing more could make room. */
export const RETRY_CANNOT_FIT =
  "This reply failed because the conversation is too long for the model, so retrying its last step would fail the same way. Compact the conversation, or edit the message to start over.";
/** Said to a client from before Retry kept steps that asks to put files back:
 * they were changed by steps a retry now keeps. */
export const RETRY_KEEPS_FILES =
  "Retry now keeps the steps this reply finished, and the files they changed. Keep the files to retry, or rewind to your message to put them back.";

/** What a retry does with the turn of the newest typed message. */
export type RetryPlan =
  /** No step finished: the reply goes and the typed message is answered. */
  | { kind: "again" }
  /** Steps finished, and stay. `remove`: the newest row goes (the step that
   * broke, or the final answer). The run answers `note`: a new row, or with
   * `reuse` the retry note left newest, rather than a second one under it. */
  | { kind: "resume"; remove: boolean; note: string; reuse: boolean }
  /** Not done: `reason` says why, and nothing is changed. */
  | { kind: "refuse"; reason: string };

/**
 * Retry never removes a step the run finished: a tool call whose result is
 * stored, with whatever it did to the files. Before the first one, there is
 * nothing to keep and the message is answered again. After it, only the
 * newest row can go, and only if it is the model's: a reply that failed, was
 * stopped or is still marked streaming, one whose tool calls never returned
 * (the step that broke), or a final answer (the one asked for again).
 * Anything else newest (a tool's result, a progress note) is kept.
 *
 * Refused, changing nothing: a reply too long for the model's context, which
 * the same steps would fail again; and a request to put files back, which
 * kept steps changed (an older client's "Put files back and answer again").
 */
export function retryPlan(turn: {
  finishedStep: boolean;
  newest: TurnTail | undefined;
  /** The row before the newest, which stays newest when that one goes. */
  previous: TurnTail | undefined;
  restoreFiles?: boolean;
}): RetryPlan {
  const { finishedStep, newest, previous } = turn;
  if (!finishedStep || !newest) return { kind: "again" };
  if (newest.errorCode === "context_cannot_fit" || newest.errorCode === "context_overflow") return { kind: "refuse", reason: RETRY_CANNOT_FIT };
  if (turn.restoreFiles) return { kind: "refuse", reason: RETRY_KEEPS_FILES };
  const remove = newest.authorType === "assistant";
  const stays = remove ? previous : newest;
  if (stays && isRetryNoteRow(stays)) return { kind: "resume", remove, note: textOf(stays.content), reuse: true };
  const answered = remove && newest.status === "complete" && !hasToolCall(newest.content);
  return { kind: "resume", remove, note: answered ? RUN_ANSWER_AGAIN_NUDGE : RUN_CONTINUE_NUDGE, reuse: false };
}

function isRetryNoteRow(row: TurnTail): boolean {
  return row.authorType === "user" && row.authorUserId === null && isRetryNote(textOf(row.content));
}

function hasToolCall(blocks: ContentBlock[]): boolean {
  return blocks.some((b) => b.kind === "tool_call");
}

/**
 * For a retry, whose caller already holds the conversation's claim: finds
 * what the new run answers (`retryPlan`), and removes what it replaces.
 * Throws `RewindError` for a retry refused, having changed nothing.
 */
export async function retryPoint(
  convId: string,
  opts: { restoreFiles?: boolean; signal?: AbortSignal } = {},
): Promise<RetryPoint> {
  const typed = await newestTyped(convId);
  if (!typed) throw new RewindError("nothing_to_retry", "There is no message to answer again.");
  // The turn is what was written after the typed message — by `created_at`,
  // as a rewind reads it, so a summary a run wrote mid-turn (placed below the
  // message by its lamport) belongs to it.
  const after = gt(messages.createdAt, sql`(SELECT m2.created_at FROM messages m2 WHERE m2.id = ${typed.id})`);
  const inTurn = and(eq(messages.conversationId, convId), isNull(messages.deletedAt), after);
  // A step has finished once a tool's result is stored: the assistant row is
  // marked complete before its calls run.
  const finished = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(inTurn, eq(messages.authorType, "tool")))
    .limit(1);
  const newestRows = await db
    .select({
      id: messages.id,
      lamport: messages.lamport,
      parentId: messages.parentId,
      createdAt: messages.createdAt,
      authorType: messages.authorType,
      authorUserId: messages.authorUserId,
      status: messages.status,
      errorCode: messages.errorCode,
      content: messages.content,
    })
    .from(messages)
    .where(inTurn)
    .orderBy(desc(messages.lamport), desc(messages.createdAt), desc(messages.id))
    .limit(2);
  const tail = newestRows.map((r) => ({ ...r, content: r.content as ContentBlock[] }));
  const [newest, previous] = [tail.at(0), tail.at(1)];
  const plan = retryPlan({ finishedStep: finished.length > 0, newest, previous, restoreFiles: opts.restoreFiles });
  if (plan.kind === "refuse") throw new RewindError("not_retryable", plan.reason);
  if (plan.kind === "again" || !newest) {
    const row = await removeAfterForRetry(convId, opts);
    return { row, turnMessageId: null, files: row.files };
  }
  if (plan.remove) await removeSuffix(convId, { id: newest.id, createdAt: newest.createdAt }, { inclusive: true, reason: "retry" });
  // The row that stays newest: the one before the removed one, or the newest.
  const stays = plan.remove ? previous : newest;
  if (plan.reuse && stays) {
    return {
      row: { id: stays.id, lamport: stays.lamport, parentId: stays.parentId, text: plan.note, attachments: [], authorUserId: null },
      turnMessageId: typed.id,
      files: null,
    };
  }
  const parent = stays?.id ?? typed.id;
  const id = uuid();
  // After every row the turn wrote, the removed one included, whatever the
  // clock says now.
  const lamport = monotonicLamport(newest.lamport);
  await db.insert(messages).values({
    id,
    conversationId: convId,
    parentId: parent,
    authorType: "user",
    authorUserId: null,
    origin: "server",
    lamport,
    content: [{ kind: "text", text: plan.note }] as ContentBlock[],
    status: "complete",
    createdAt: new Date(),
  });
  return {
    row: { id, lamport, parentId: parent, text: plan.note, attachments: [], authorUserId: null },
    turnMessageId: typed.id,
    files: null,
  };
}

/**
 * Removes everything after the newest message someone typed, and returns that
 * message, which stays and is answered again: a retry before any step
 * finished (`retryPoint`). The caller holds the conversation's claim.
 */
export async function removeAfterForRetry(
  convId: string,
  opts: { restoreFiles?: boolean; signal?: AbortSignal } = {},
): Promise<AnsweredRow & { files: RestoreReport | null }> {
  const row = await newestTyped(convId);
  if (!row) throw new RewindError("nothing_to_retry", "There is no message to answer again.");
  // The retried turn's own edits, put back first. Its checkpoints are kept
  // either way: they record the files before this turn, which is still true.
  const files = opts.restoreFiles ? await restoreFiles(convId, row.createdAt, { inclusive: false }, opts.signal) : null;
  await removeSuffix(convId, { id: row.id, createdAt: row.createdAt }, { inclusive: false, reason: "retry" });
  const blocks = row.content as ContentBlock[];
  return { id: row.id, lamport: row.lamport, parentId: row.parentId, text: textOf(blocks), attachments: attachmentsOf(blocks), files };
}

/** User rows read per page while looking for the newest typed one. */
const TYPED_PAGE = 50;

/**
 * The newest user row a person typed, skipping notes the server wrote (a
 * progress review's, a compaction's or a retry's). Read page by page until
 * one is found: every retry and every review adds a note, so no fixed
 * number of rows is sure to reach it.
 */
export async function newestTyped(convId: string) {
  for (let offset = 0; ; offset += TYPED_PAGE) {
    const rows = await db
      .select({
        id: messages.id,
        lamport: messages.lamport,
        parentId: messages.parentId,
        authorUserId: messages.authorUserId,
        content: messages.content,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, convId), eq(messages.authorType, "user"), isNull(messages.deletedAt)))
      .orderBy(desc(messages.lamport), desc(messages.createdAt), desc(messages.id))
      .limit(TYPED_PAGE)
      .offset(offset);
    const typed = rows.find((r) => !isServerNote(textOf(r.content as ContentBlock[]), r.authorUserId));
    if (typed || rows.length < TYPED_PAGE) return typed;
  }
}

/** How long a files restore may hold the conversation, in total. */
export const RESTORE_TIMEOUT_MS = 2 * 60_000;

/**
 * Puts back the files the agent edited from `since` on. Reaches the
 * workspace without creating one — a destroyed workspace has nothing to put
 * back — but wakes a paused one, since restoring its files is what was asked.
 *
 * Bounded as a whole (`REWIND_RESTORE_TIMEOUT_MS`, read at call time, default
 * {@link RESTORE_TIMEOUT_MS}): it runs under the conversation's claim, so
 * every send is refused meanwhile, and a hundred turns' paths on a slow
 * machine or a wedged engine is many 60-second execs. What it has not reached
 * by then is reported as skipped. `signal` is the claim's, for a caller whose
 * claim can be stopped (a retry's run).
 */
async function restoreFiles(
  convId: string,
  since: Date,
  opts: { inclusive: boolean },
  signal?: AbortSignal,
): Promise<RestoreReport> {
  const limit = AbortSignal.timeout(Number(process.env.REWIND_RESTORE_TIMEOUT_MS) || RESTORE_TIMEOUT_MS);
  const bounded = signal ? AbortSignal.any([signal, limit]) : limit;
  const records = await checkpointsSince(convId, since, opts);
  if (records.length === 0) return { restored: [], skipped: [] };
  let handle: SandboxHandle | null;
  try {
    handle = await workspaceHandle(convId, { wake: true });
  } catch (err) {
    // An offline machine, or an engine that will not answer: the files stay
    // as they are, and the report says why.
    return { restored: [], skipped: uniquePaths(records).map((path) => ({ path, reason: (err as Error).message })) };
  }
  if (!handle) {
    return { restored: [], skipped: uniquePaths(records).map((path) => ({ path, reason: "the workspace no longer exists" })) };
  }
  return restoreCheckpoints(handle, convId, records, bounded);
}

/** Removed turns' checkpoints go with them. Their copies are removed only when
 * the workspace is up; a paused one is not woken for it, and its copies go
 * when it is destroyed. */
async function dropRemovedCheckpoints(convId: string, removedIds: string[]): Promise<void> {
  if (removedIds.length === 0) return;
  const handle = await workspaceHandle(convId, { wake: false }).catch(() => null);
  await dropTurns(handle, convId, removedIds).catch((err: unknown) => {
    console.warn(`could not drop the checkpoints of a rewound part of ${convId}: ${(err as Error).message}`);
  });
}

async function workspaceHandle(convId: string, opts: { wake: boolean }): Promise<SandboxHandle | null> {
  const active = await attachActiveSandbox(convId);
  if (active || !opts.wake) return active;
  const conv = await db.query.conversations.findFirst({ where: eq(conversations.id, convId), columns: { ownerId: true } });
  if (!conv) return null;
  // The owner's own row, never one that merely names the conversation — the
  // rule routes/git.ts follows for the same reason.
  const row = await db.query.sandboxes.findFirst({
    where: and(eq(sandboxes.conversationId, convId), eq(sandboxes.ownerId, conv.ownerId), ne(sandboxes.status, "destroyed")),
    orderBy: desc(sandboxes.createdAt),
  });
  return row ? attachRunningSandbox(row) : null;
}

function uniquePaths(records: { path: string }[]): string[] {
  return [...new Set(records.map((r) => r.path))];
}

interface Target {
  id: string;
  createdAt: Date;
  authorUserId: string | null;
  text: string;
  attachments: AttachmentRef[];
}

/** The message to rewind to, refused unless it is one a person typed here. */
async function rewindTarget(convId: string, messageId: string): Promise<Target> {
  const row = await db.query.messages.findFirst({
    where: and(eq(messages.id, messageId), eq(messages.conversationId, convId), isNull(messages.deletedAt)),
    columns: { id: true, authorType: true, authorUserId: true, content: true, createdAt: true },
  });
  if (!row) throw new NotFoundError();
  const blocks = row.content as ContentBlock[];
  const text = textOf(blocks);
  if (row.authorType !== "user" || isServerNote(text, row.authorUserId)) {
    throw new RewindError("not_rewindable", "Only a message someone typed can be rewound to.");
  }
  return { id: row.id, createdAt: row.createdAt, authorUserId: row.authorUserId, text, attachments: attachmentsOf(blocks) };
}

/** The rows a rewind (inclusive) or retry (exclusive) of `pivotId` removes.
 * Compared in SQL against the stored value: `created_at` has microseconds in
 * Postgres and milliseconds in a JS Date (see history-page.ts). */
function suffixRows(convId: string, pivotId: string, inclusive: boolean) {
  const pivot = sql`(SELECT m2.created_at FROM messages m2 WHERE m2.id = ${pivotId})`;
  return db
    .select({ id: messages.id, authorType: messages.authorType, authorUserId: messages.authorUserId, content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, convId),
        isNull(messages.deletedAt),
        inclusive ? gte(messages.createdAt, pivot) : gt(messages.createdAt, pivot),
      ),
    );
}

/**
 * Removes the suffix, its sub-agents, and the stream logs that would otherwise
 * bring it back, then tells every device watching. The caller holds the
 * conversation's claim.
 */
async function removeSuffix(
  convId: string,
  pivot: { id: string; createdAt: Date },
  opts: { inclusive: boolean; reason: "rewind" | "retry" },
): Promise<{ removedIds: string[]; removedStreamIds: string[] }> {
  const rows = await suffixRows(convId, pivot.id, opts.inclusive);
  const removedIds = rows.map((r) => r.id);
  // A removed notice that the project's instructions changed was the only
  // thing telling the model about that change. Forgetting the newest version
  // makes the next run compare against the system prompt's and say so again —
  // possibly repeating part of an older notice, which costs tokens and nothing
  // else. Reconstructing the version before the removed notice is not
  // possible: it is stored nowhere.
  const removedNotice = rows.some((r) => (r.content as ContentBlock[]).some((b) => b.kind === "instructions_update"));
  // The same for a notice that the skills changed (skills/session.ts): the
  // next run compares the live skills with the frozen list and says so again.
  const removedSkillsNotice = rows.some((r) => (r.content as ContentBlock[]).some((b) => b.kind === "skills_update"));
  const keep = getConversationSettings().keepDeleted;

  const children =
    removedIds.length === 0
      ? []
      : await db
          .select({ id: conversations.id })
          .from(conversations)
          .where(and(eq(conversations.parentConversationId, convId), inArray(conversations.parentMessageId, removedIds)));
  const childIds = children.map((c) => c.id);

  if (removedIds.length > 0) {
    await db.transaction(async (tx) => {
      const now = new Date();
      // The progress reviews that followed the removed rows go with them.
      // First: the pivot's `created_at` is read from its row, which a rewind
      // is about to remove. A removed child's are erased with its messages;
      // a stamped child keeps its own, as it keeps its messages.
      const pivotCreatedAt = sql`(SELECT m2.created_at FROM messages m2 WHERE m2.id = ${pivot.id})`;
      await removeRunReviewsSince(tx, convId, pivotCreatedAt, { inclusive: opts.inclusive, keep, now });
      if (!keep) await eraseRunReviews(tx, childIds);
      if (keep) {
        await tx.update(messages).set({ deletedAt: now }).where(inArray(messages.id, removedIds));
        // A child is reached only through its parent (`resolveAccess`), and a
        // stamped child is refused — so the stamp hides it as the rows'
        // stamps hide them, and the admin transcript can still read it.
        if (childIds.length > 0) {
          await tx.update(conversations).set({ deletedAt: now }).where(inArray(conversations.id, childIds));
        }
      } else {
        await tx.delete(messages).where(inArray(messages.id, removedIds));
        if (childIds.length > 0) {
          await tx.delete(messages).where(inArray(messages.conversationId, childIds));
          await tx
            .update(usageRecords)
            .set({ conversationId: null, messageId: null })
            .where(inArray(usageRecords.conversationId, childIds));
          await tx.delete(conversations).where(inArray(conversations.id, childIds));
        }
      }
      // Kept and detached, as a whole conversation's are (delete.ts): the
      // tokens were spent, and Stats' lifetime totals are made of them. Left
      // attached, the context ring would go on reading the removed turn as
      // the conversation's size.
      await tx
        .update(usageRecords)
        .set({ conversationId: null, messageId: null })
        .where(inArray(usageRecords.messageId, removedIds));
      const leaf = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.conversationId, convId), isNull(messages.deletedAt)))
        .orderBy(desc(messages.lamport), desc(messages.createdAt))
        .limit(1)
        .then((r) => r.at(0));
      await tx
        .update(conversations)
        .set({
          activeLeafId: leaf?.id ?? null,
          updatedAt: now,
          ...(removedNotice ? { instructions: sql`${conversations.instructions} - 'latest'` } : {}),
          ...(removedSkillsNotice ? { skillCatalog: sql`${conversations.skillCatalog} - 'latest'` } : {}),
        })
        .where(eq(conversations.id, convId));
    });
  }

  const removedStreamIds = await deleteRemovedStreams(convId, pivot.createdAt, childIds);
  announceConversationEvent({
    type: "conversation.rewound",
    conversation_id: convId,
    from_message_id: pivot.id,
    removed_ids: removedIds,
    removed_stream_ids: removedStreamIds,
    reason: opts.reason,
  });
  return { removedIds, removedStreamIds };
}

/**
 * Deletes the stream logs of the runs that wrote the removed rows: a resync
 * folds the conversation's last runs into snapshots, and a snapshot of a
 * removed run would put its messages back on every device for as long as the
 * log is kept. A run belongs to the suffix when its stream began at or after
 * the pivot message — which also catches compaction and stage runs, which
 * write no rows of their own. Its sub-agents' logs go whole.
 *
 * Best-effort, as for a deleted conversation: not every process has a broker,
 * and the client ignores a removed run's snapshot anyway.
 */
async function deleteRemovedStreams(convId: string, pivotAt: Date, childIds: readonly string[]): Promise<string[]> {
  if (!hasStreamBroker()) return [];
  const broker = getStreamBroker();
  const removed: string[] = [];
  try {
    for (const streamId of await broker.driver.listConvStreams(convId)) {
      const meta = await broker.getMeta(streamId);
      if (!meta || meta.createdAt < pivotAt.getTime()) continue;
      await broker.driver.deleteStream(streamId);
      removed.push(streamId);
    }
    // Named in the event too: a client with a removed child's transcript open
    // is subscribed to its stream, and must ignore a snapshot still on its way.
    for (const childId of childIds) {
      for (const streamId of await broker.driver.listConvStreams(childId)) {
        await broker.driver.deleteStream(streamId);
        removed.push(streamId);
      }
    }
  } catch (err) {
    console.warn(`could not delete the stream logs of a rewound part of ${convId}: ${(err as Error).message}`);
  }
  return removed;
}

/**
 * Restarts the attachment sweep's grace for files going back to a composer.
 * The grace counts from upload, and erasing their message leaves them
 * unreferenced: without this an image sent a day ago would be collected
 * before it could be sent again.
 */
async function refreshAttachments(refs: string[]): Promise<void> {
  await db.update(attachments).set({ createdAt: new Date() }).where(inArray(attachments.id, refs));
}

function textOf(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { kind: "text" }> => b.kind === "text")
    .map((b) => b.text)
    .join("\n");
}

function attachmentsOf(blocks: ContentBlock[]): AttachmentRef[] {
  return blocks
    .filter((b): b is Extract<ContentBlock, { kind: "attachment" }> => b.kind === "attachment")
    .map((b) => ({ ref: b.ref, mime: b.mime, ...(b.name === undefined ? {} : { name: b.name }) }));
}
