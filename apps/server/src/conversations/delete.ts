/**
 * What deleting a conversation actually does.
 *
 * Two outcomes, decided by one deployment-wide setting (`settings.ts`'s
 * conversation group), and the client is told which before it asks:
 *
 * - **Retention off** (the default): the conversation is *erased*. Its row,
 *   its messages, its shares and its sandbox go; its uploads follow when the
 *   attachment sweep next runs; its usage rows survive with nothing left
 *   pointing at the conversation.
 * - **Retention on**: the row is marked `deletedAt` and becomes invisible to
 *   every ordinary path (`resolveAccess` refuses a deleted row, so the owner,
 *   its share-holders and every socket see what they would see if it were
 *   gone), readable only through the admin audit routes until
 *   `conversations/reaper.ts` erases it.
 *
 * The ordering below is the load-bearing part, and it is not the obvious one.
 */
import { db, and, eq, inArray, isNotNull, lt, sql } from "@loxaic/db";
import { checkpointFiles, conversations, messages, routineRuns, sandboxes, usageRecords } from "@loxaic/db/schema";
import { destroyConversationSandboxes } from "../agent/sandbox-manager.ts";
import { removeConversationFolder } from "../agent/workspace-storage.ts";
import type { Workspace } from "@loxaic/types";
import { closeConversationBrowser } from "../browser/manager.ts";
import { getConversationSettings } from "../settings.ts";
import { getRunByConversation, waitForRunEnd } from "../streams/registry.ts";
import { getStreamBroker, hasStreamBroker } from "../streams/index.ts";
import { eraseRunReviews } from "../streams/runs/run-reviews.ts";

/** Just enough of a logger to not depend on fastify's type here. */
export interface DeleteLogger {
  warn(obj: unknown, msg?: string): void;
  info?(obj: unknown, msg?: string): void;
}

/**
 * How long to wait for an aborted run to unwind before doing the cleanup
 * anyway. Generous: a run is usually gone in milliseconds once its inference
 * request is aborted, but one parked mid-`bash` only notices between calls.
 * Nothing is lost by giving up early — the second purge pass runs regardless.
 */
const DEFAULT_RUN_UNWIND_TIMEOUT_MS = 30_000;

/**
 * How long the *second* wait gives a run that missed the first one, before
 * giving up and erasing anyway.
 *
 * Long, because by this point the only cost of waiting is a timer nothing is
 * blocking on, and the alternative — orphan rows no reader can reach and no
 * sweep can collect — is permanent. Bounded rather than unbounded so a run
 * that never unregisters at all cannot pin this closure for the life of the
 * process.
 */
const DEFAULT_RUN_UNWIND_CEILING_MS = 10 * 60_000;

/**
 * Both read at call time, never at module load, so a test can make the first
 * wait expire without spending thirty real seconds on it — the same reason
 * `APPROVAL_TIMEOUT_MS` is read this way (a module-load read cannot be
 * overridden, since vitest shares one process across files).
 */
function unwindTimeoutMs(): number {
  return positiveIntEnv("DELETE_RUN_UNWIND_TIMEOUT_MS") ?? DEFAULT_RUN_UNWIND_TIMEOUT_MS;
}

function unwindCeilingMs(): number {
  return positiveIntEnv("DELETE_RUN_UNWIND_CEILING_MS") ?? DEFAULT_RUN_UNWIND_CEILING_MS;
}

function positiveIntEnv(name: string): number | null {
  const raw = process.env[name];
  if (!raw) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
}

export type DeleteOutcome = "erased" | "retained";

/**
 * Deletes a conversation on behalf of its owner, honouring the retention
 * policy. Returns which of the two happened, so the caller can log it.
 *
 * Callers authorize first — this function is the *how*, never the *whether*.
 */
export async function deleteConversation(id: string, log: DeleteLogger, opts?: { removeFolder?: boolean }): Promise<DeleteOutcome> {
  // Read while the row is still there: the folder goes only after the run has
  // ended, by which time an erased row says nothing.
  const folderOf = opts?.removeFolder ? await workspaceOf(id) : undefined;
  if (!getConversationSettings().keepDeleted) {
    await purgeConversation(id, log, folderOf);
    return "erased";
  }

  // Its sub-agents' conversations are not stamped. Whether a child can be
  // reached is decided by its parent (`resolveAccess`), so the parent's
  // `deletedAt` hides them, a restore brings them back, and a hold covers
  // them — where a date of their own would have the sweep erase a child out
  // from under a held parent.
  const childIds = await childConversationIds(id);
  await db.update(conversations).set({ deletedAt: new Date() }).where(eq(conversations.id, id));
  // The run stops on this path too. `resolveAccess` refuses a deleted row, so
  // nothing *new* can start — but a run already in flight holds its own
  // references and keeps generating into a conversation the user has been told
  // is gone, and the cleanup below is about to destroy the sandbox its tool
  // calls are using. Leaving it running would make "deleted" mean two
  // different things depending on a setting the user cannot see.
  abortRuns(id, childIds);
  // A retained conversation is still one the user is finished with, and its
  // sandbox is not retained by anything: nothing can reach the conversation to
  // resume it, and the admin audit view reads rows, not containers. So the
  // live resources go either way — only the record is kept.
  detachedCleanup(id, log, { childIds, folderOf });
  return "retained";
}

async function workspaceOf(id: string): Promise<Workspace | null> {
  const rows = await db.select({ workspace: conversations.workspace }).from(conversations).where(eq(conversations.id, id));
  return rows.length > 0 ? ((rows[0].workspace as Workspace | null) ?? null) : null;
}

/**
 * The conversations of the sub-agents `id` spawned. Found by the parent's id
 * alone, so it still answers after the parent's row is gone — which is what
 * lets the second erase pass collect a child created by a run that was already
 * past authorization when the first pass committed.
 */
async function childConversationIds(id: string): Promise<string[]> {
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.parentConversationId, id));
  return rows.map((r) => r.id);
}

/** Stops the conversation's run and its sub-agents'. A child's run aborts with
 * its parent's anyway (they share the signal); naming them covers a child
 * whose parent run is already gone from the registry. */
function abortRuns(id: string, childIds: readonly string[]): void {
  getRunByConversation(id)?.abort.abort();
  for (const childId of childIds) getRunByConversation(childId)?.abort.abort();
}

/**
 * Erases a conversation and everything that describes it. The one place that
 * knows what "fully deleted" means here.
 *
 * Idempotent, because it is called from three places that can race each other
 * (the owner's delete, an admin's "Delete now", the sweep) and because it runs
 * its own second pass below.
 */
export async function purgeConversation(id: string, log: DeleteLogger, folderOf?: Workspace | null): Promise<void> {
  // The row goes *first*, and in the same transaction as the messages.
  //
  // Every authorization path in the server ends at `resolveAccess`, which
  // answers null for a row that is not there — so the instant this commits,
  // nothing new can start a run, send a message, or read the thread. Deleting
  // the messages first and the row second would leave a window in which the
  // conversation still exists and is empty, which a live socket can write into.
  // Its sub-agents' ids come back from the erase itself: their stream logs
  // are keyed by them, and after it nothing else remembers what they were. A
  // separate read before it would miss a child created in between.
  const childIds = await eraseRows(id);

  // Only now stop the run. Anything it writes from here on is an orphan by
  // construction (its conversation is gone), which is what the second pass
  // below collects; doing this first would just widen the window above.
  abortRuns(id, childIds);

  detachedCleanup(id, log, { purge: true, childIds, folderOf });
}

/**
 * The part of a delete the user does not wait on.
 *
 * Reclaiming a container and re-running a DELETE are not things a click should
 * block on, or fail on — the record is already gone as far as every reader is
 * concerned. Deliberately fire-and-forget, with its own catch, exactly like
 * the sandbox destruction it replaces.
 */
function detachedCleanup(
  id: string,
  log: DeleteLogger,
  /** `folderOf`: the deleted chat's workspace, when its owner said to remove
   * the folder Loxaic made for it as well. */
  opts?: { purge?: boolean; childIds?: readonly string[]; folderOf?: Workspace | null },
): void {
  void (async () => {
    // Wait for the aborted run to actually finish before cleaning up: it is
    // still writing message rows, and its tool calls still hold the sandbox we
    // are about to destroy.
    const timeoutMs = unwindTimeoutMs();
    const deadline = Date.now() + timeoutMs;
    const parentEnded = await waitForRunEnd(id, timeoutMs);
    // Sub-agents the run spawned after the first pass read them are found
    // again here — after the wait, never before it: an unwinding run can
    // still be starting a child, and one read too early kept its stream log
    // (the task its parent's model wrote) until the TTL. Their ids are kept
    // from here on, because the second pass erases their rows and with them
    // the only way to find them by parent.
    const childIds = new Set(opts?.childIds ?? []);
    for (const childId of await childConversationIds(id).catch(() => [])) childIds.add(childId);
    // A child's run can outlive its parent's entry in the registry (the case
    // `abortRuns` names them for), and what it writes on its way out is as
    // orphaned as its parent's. Waited on within the same deadline.
    const childrenEnded = await waitForRunsEnd(childIds, Math.max(0, deadline - Date.now()));
    const ended = parentEnded && childrenEnded;
    if (!ended) {
      log.warn(
        { conversationId: id },
        "a run was still active when its conversation was deleted — cleaning up anyway",
      );
    }

    if (opts?.purge) {
      // The second pass. Two kinds of row can appear after the transaction
      // committed: the ones an unwinding run wrote (its cancelled assistant
      // message, a stopped tool result), and the ones a send that had already
      // passed authorization was about to write. Both reference a conversation
      // that no longer exists, so nothing but this will ever collect them.
      await eraseRows(id, childIds).catch((err: unknown) => {
        log.warn({ err, conversationId: id }, "failed to re-erase rows after a deleted conversation's run ended");
      });
    }

    // The stream log holds the transcript too — every text delta of every run,
    // for up to STREAM_TTL_SECONDS. Erasing the messages and leaving these
    // would keep the conversation's content readable by a resync for another
    // day. Best-effort: the broker is not initialized in every process that
    // can reach this code (route tests mount routes without a broker), and a
    // TTL will collect them regardless.
    for (const convId of [id, ...childIds]) {
      await deleteStreamLogs(convId).catch((err: unknown) => {
        log.warn({ err, conversationId: convId }, "failed to delete stream logs for a deleted conversation");
      });
    }

    // A sandbox now persists across idle periods rather than being cleaned up
    // by a short timer, so without this a deleted conversation leaves a
    // container holding its files running on the host with nothing left that
    // could ever reach it — the user cannot open the conversation, and the
    // abandoned reaper would take weeks.
    await destroyConversationSandboxes(id).catch((err: unknown) => {
      log.warn({ err, conversationId: id }, "failed to destroy sandboxes for a deleted conversation");
    });
    // After the sandbox, which may hold the folder open (a container mounted
    // on it), and judged again now (agent/workspace-storage.ts).
    if (opts?.folderOf) {
      const removal = await removeConversationFolder(id, opts.folderOf).catch((err: unknown) => {
        log.warn({ err, conversationId: id }, "failed to remove a deleted conversation's folder");
        return null;
      });
      for (const kept of removal?.kept ?? []) log.info?.({ conversationId: id, path: kept.path }, `kept a deleted conversation's folder: ${kept.reason}`);
    }
    // A host model's saved KV caches (llama/slot-store.ts) hold the whole
    // prompt as tokens: they go now, not at the next hourly sweep. Beside the
    // rest, not ahead of it: nothing below waits on them.
    void import("../llama/slot-store.ts")
      .then((m) => m.forgetConversationCaches([id, ...childIds]))
      .catch((err: unknown) => {
        log.warn({ err, conversationId: id }, "failed to delete saved prompt caches for a deleted conversation");
      });
    // Its browser (#281) and the logins in it go with it; a sub-agent's are
    // its own conversations' and go with those.
    for (const browserConvId of [id, ...childIds]) {
      await closeConversationBrowser(browserConvId).catch(() => undefined);
    }

    if (opts?.purge) {
      await deleteDestroyedSandboxRows(id).catch((err: unknown) => {
        log.warn({ err, conversationId: id }, "failed to delete sandbox rows for a deleted conversation");
      });

      // The pass above collects what had landed *by then*, which is everything
      // when the run ended on its own. When the wait timed out it is not: a run
      // wedged in a long tool call is exactly the case the timeout exists for,
      // and it is the case where rows land afterwards — permanently, because
      // nothing else looks for messages whose conversation is gone. Those rows
      // keep the content of a conversation the user was told was erased, and
      // they keep its uploads alive forever, since `files/reaper.ts` only
      // collects an attachment no message references.
      //
      // So wait again, with a much longer ceiling, and erase once more. The
      // sandbox was destroyed just above, which is what usually ends a wedged
      // run; waiting is free (nothing is blocking on any of this, and the
      // timer is unref'd) and the erase is idempotent, so the final pass runs
      // whether or not the run was seen to end.
      if (!ended) {
        const endedLate = await waitForRunsEnd([id, ...childIds], unwindCeilingMs());
        await eraseRows(id, childIds).catch((err: unknown) => {
          log.warn({ err, conversationId: id }, "failed the final erase for a deleted conversation");
        });
        if (!endedLate) {
          log.warn(
            { conversationId: id },
            "a run outlived the delete cleanup — rows it writes from here reference a conversation that is gone",
          );
        }
      }
    }
  })();
}

/**
 * The transaction: messages gone, usage detached, conversation gone.
 *
 * `conversation_shares` is the only table with a foreign key to
 * `conversations`, so it cascades; nothing else does, which is exactly why
 * this function exists rather than a bare DELETE.
 *
 * `knownChildIds` are sub-agents erased with it in an earlier pass, whose
 * conversation rows are gone and so cannot be found by parent any more.
 * Returns every sub-agent it erased, named or found.
 */
async function eraseRows(id: string, knownChildIds: Iterable<string> = []): Promise<string[]> {
  return db.transaction(async (tx) => {
    // Its sub-agents go with it, in the same transaction: their conversations
    // carry no foreign key to this one (and a cascade could not reach their
    // messages, which have none either), so nothing but this erases them — and
    // a child left behind is a transcript of the erased conversation's work
    // that no surface lists and no sweep collects.
    const children = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.parentConversationId, id));
    const childIds = [...new Set([...knownChildIds, ...children.map((c) => c.id)])];
    if (childIds.length > 0) {
      await tx.delete(messages).where(inArray(messages.conversationId, childIds));
      await tx
        .update(usageRecords)
        .set({ conversationId: null, messageId: null })
        .where(inArray(usageRecords.conversationId, childIds));
      await tx.delete(conversations).where(inArray(conversations.id, childIds));
    }
    await tx.delete(messages).where(eq(messages.conversationId, id));
    // Its progress reviews, and its sub-agents': each holds a digest of the
    // run's steps, which is the conversation's content.
    await eraseRunReviews(tx, [id, ...childIds]);
    // The file checkpoints' manifest. Their copies live in the workspace,
    // which this delete destroys (or, for a folder on someone's own machine,
    // in their home directory, which nothing here can reach).
    await tx.delete(checkpointFiles).where(eq(checkpointFiles.conversationId, id));
    // A routine's run points at its conversation with no foreign key, so
    // erasing the conversation without this leaves a row claiming a run whose
    // chat is gone — listed in the routine's history, opening onto nothing.
    // The routine itself is untouched: deleting one of its chats is not
    // deleting it.
    await tx.delete(routineRuns).where(eq(routineRuns.conversationId, id));
    // Usage rows are counts and timings — tokens, milliseconds, a model name —
    // with no content and no title. They are kept, because they are what the
    // Stats screen's lifetime totals are made of and deleting a conversation
    // is not a claim that the tokens were never spent. They are *detached*,
    // because a row still naming a conversation that no longer exists would
    // keep it in "recent conversations" as an id nothing can resolve.
    await tx
      .update(usageRecords)
      .set({ conversationId: null, messageId: null })
      .where(eq(usageRecords.conversationId, id));
    await tx.delete(conversations).where(eq(conversations.id, id));
    return childIds;
  });
}

/** True when every one of `ids` ended within `timeoutMs`. */
async function waitForRunsEnd(ids: Iterable<string>, timeoutMs: number): Promise<boolean> {
  const ended = await Promise.all([...ids].map((convId) => waitForRunEnd(convId, timeoutMs)));
  return ended.every(Boolean);
}

/**
 * Drops the conversation's sandbox rows, but only the ones whose container is
 * confirmed gone.
 *
 * A row whose destroy failed must stay: it is the only record that a container
 * exists, and the abandoned reaper is what eventually reclaims it. Deleting it
 * here would strand that container for good.
 */
async function deleteDestroyedSandboxRows(id: string): Promise<void> {
  await db
    .delete(sandboxes)
    .where(and(eq(sandboxes.conversationId, id), eq(sandboxes.status, "destroyed")));
}

async function deleteStreamLogs(id: string): Promise<void> {
  if (!hasStreamBroker()) return;
  const broker = getStreamBroker();
  const streamIds = await broker.driver.listConvStreams(id);
  for (const streamId of streamIds) await broker.driver.deleteStream(streamId);
}

/**
 * Restores a retained conversation to its owner.
 *
 * Its shares come back with it (they were never deleted — nothing cascaded,
 * because the row survived). Its sandbox does not: that was destroyed when the
 * conversation was deleted, and a workspace cannot be un-destroyed. An agent
 * conversation restored this way starts a fresh sandbox on its next tool call,
 * from the workspace it was created with.
 *
 * A routine's chat whose routine is gone comes back as an ordinary chat. Only
 * a routine lists its own conversations, so restoring one as `kind: "routine"`
 * with nothing left to list it would put it back where no surface can reach
 * it — restored in name only.
 */
export async function restoreConversation(id: string): Promise<void> {
  const orphaned = await isOrphanedRoutineChat(id);
  await db
    .update(conversations)
    .set({ deletedAt: null, deletedHold: false, ...(orphaned ? { kind: "chat" as const } : {}) })
    .where(eq(conversations.id, id));
}

async function isOrphanedRoutineChat(id: string): Promise<boolean> {
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, id),
    columns: { kind: true },
  });
  if (row?.kind !== "routine") return false;
  const runs = await db
    .select({ id: routineRuns.id })
    .from(routineRuns)
    .where(eq(routineRuns.conversationId, id))
    .limit(1);
  return runs.length === 0;
}

/** Erases a batch of conversations, one at a time so a single failure does not
 * abandon the rest. Used by the sweep. */
export async function purgeConversations(ids: string[], log: DeleteLogger): Promise<number> {
  let purged = 0;
  for (const id of ids) {
    try {
      await purgeConversation(id, log);
      purged++;
    } catch (err) {
      log.warn({ err, conversationId: id }, "failed to erase a retained conversation past its window");
    }
  }
  return purged;
}

/**
 * How old a row of a missing conversation must be before the sweep below takes
 * it. Every writer inserts its conversation first (a routine's run shares a
 * transaction with it), so this is a margin rather than a guard against a
 * known race, and it is well past the delete's own final pass.
 */
const ORPHAN_GRACE_MS = 60 * 60 * 1000;

/** How many conversations one sweep erases at most; the next takes the rest. */
const ORPHAN_SWEEP_LIMIT = 500;

type ConversationIdColumn =
  | typeof messages.conversationId
  | typeof checkpointFiles.conversationId
  | typeof routineRuns.conversationId
  | typeof usageRecords.conversationId
  | typeof conversations.parentConversationId;

/**
 * Erases what a delete left behind, for conversations whose row is gone: runs
 * `eraseRows` for each, so this and a delete share one definition of "fully
 * erased". Returns how many conversations it erased.
 *
 * The backstop, not the mechanism. A delete collects its own rows in its
 * passes above; what it cannot collect is a row written after its last one, by
 * a run that outlived even the ceiling, or a sub-agent created just as its
 * parent's last pass committed. Such rows keep the content of a conversation
 * the user was told was erased, and its uploads with it, since
 * `files/reaper.ts` only collects an attachment no message references.
 *
 * Found two ways, each past the grace period: any conversation-keyed row whose
 * conversation is gone, and any sub-agent conversation whose parent is gone.
 * A retained conversation still has its row, so nothing of it is found.
 *
 * `scope` limits it to those conversation ids (and `limit` overrides the batch
 * size). Production passes nothing; the suites share one Postgres, and an
 * unscoped sweep would act on whatever another suite is in the middle of.
 */
export async function sweepOrphanedRows(
  log: DeleteLogger,
  scope?: { conversationIds: string[]; limit?: number },
): Promise<number> {
  const ids = await orphanedConversationIds(scope?.limit ?? ORPHAN_SWEEP_LIMIT, scope?.conversationIds);
  let erased = 0;
  for (const id of ids) {
    try {
      await eraseRows(id);
      erased++;
    } catch (err) {
      log.warn({ err, conversationId: id }, "failed to erase what an erased conversation left behind");
    }
  }
  return erased;
}

async function orphanedConversationIds(limit: number, scope?: string[]): Promise<string[]> {
  const cutoff = new Date(Date.now() - ORPHAN_GRACE_MS);
  const gone = (conversationId: ConversationIdColumn) =>
    sql`NOT EXISTS (SELECT 1 FROM ${conversations} AS c WHERE c.id = ${conversationId})`;
  const inScope = (conversationId: ConversationIdColumn | typeof conversations.id) =>
    scope ? inArray(conversationId, scope) : undefined;
  // Each source is bounded on its own, so the first sweep after a long gap
  // reads one batch rather than every orphan there is.
  const sources = [
    db.selectDistinct({ id: messages.conversationId }).from(messages)
      .where(and(gone(messages.conversationId), lt(messages.createdAt, cutoff), inScope(messages.conversationId))),
    db.selectDistinct({ id: checkpointFiles.conversationId }).from(checkpointFiles)
      .where(and(gone(checkpointFiles.conversationId), lt(checkpointFiles.createdAt, cutoff), inScope(checkpointFiles.conversationId))),
    db.selectDistinct({ id: routineRuns.conversationId }).from(routineRuns)
      .where(and(gone(routineRuns.conversationId), lt(routineRuns.startedAt, cutoff), inScope(routineRuns.conversationId))),
    db.selectDistinct({ id: sql<string>`${usageRecords.conversationId}` }).from(usageRecords)
      .where(and(isNotNull(usageRecords.conversationId), gone(usageRecords.conversationId), lt(usageRecords.createdAt, cutoff), inScope(usageRecords.conversationId))),
    // A sub-agent whose parent is gone still has its own row, so none of the
    // above would ever find it; erasing it takes its rows with it.
    db.select({ id: conversations.id }).from(conversations)
      .where(and(isNotNull(conversations.parentConversationId), gone(conversations.parentConversationId), lt(conversations.createdAt, cutoff), inScope(conversations.id))),
  ];
  const ids = new Set<string>();
  for (const source of sources) {
    if (ids.size >= limit) break;
    for (const row of await source.limit(limit - ids.size)) ids.add(row.id);
  }
  return [...ids];
}
