import { v4 as uuid } from "uuid";
import { count, db, eq } from "@loxaic/db";
import { conversations, messages } from "@loxaic/db/schema";
import type {
  AttachmentRef,
  ContentBlock,
  FileRestoreReport,
  InstructionsDecision,
  McpOverrides,
  RunLimitChoices,
  ProjectInstructions,
  ThinkingLevel,
  Workspace,
} from "@loxaic/types";
import { runLimitColumns } from "../../conversations/run-limits.ts";
import type { PermissionMode } from "@loxaic/agent";
import {
  assertAttachmentsOwned,
  assertConversationAccess,
  assertParentInConversation,
  NotFoundError,
} from "../authz.ts";
import type { StreamProducer } from "../broker.ts";
import { claimConversation, unregisterRun, type RunHandle } from "../registry.ts";
import { hasNoMessages } from "./stageRun.ts";
import { startRunOnRow, type LoopOptions, type StartedRun } from "./start-run.ts";
import { removeAfterForRetry } from "../../conversations/rewind.ts";
import { writeContinueNote } from "../../conversations/continue.ts";
import { assertModelUsable } from "../../inference/providers.ts";
import { recordModelUse } from "../../inference/recent-models.ts";
import { rememberTimeZone, sentAtBlock, type SentFrom } from "./local-time.ts";
import { getSandboxMode } from "../../sandbox/provider.ts";
import { describeWorkspace, loadWorkspace } from "../../agent/workspace.ts";
import { combinedText, ensureInstructions, renderRootInstructions, resolveDecision, saveDecision } from "../../agent/instructions.ts";
import { modelRunInfo } from "../../inference/models.ts";
import { prepareInstructions } from "../../agent/instruction-updates.ts";
import { recordPermissionMode } from "../../conversations/permission-mode.ts";
import { announceConversationRenamed } from "../watchers.ts";

/**
 * Built at call time from the conversation's immutable workspace and the
 * deployment's sandbox mode — the two things that decide what is true to tell
 * the model about where it is working. Nothing live goes in here: the prompt
 * is the front of every request's prefix, and a prompt that varied between
 * turns would cost a full re-evaluation each time (see agent/workspace.ts).
 *
 * The old text told the model "the repository checked out at /home/loxaic/
 * repo" for every conversation, when there was never anything checked out.
 */
export function baseSystemPrompt(workspace: Workspace): string {
  return [
    `You are Loxaic, a coding agent working ${describeWorkspace(workspace, getSandboxMode())}`,
    "Work in small, verifiable steps: read before you edit, and prefer fs_edit over rewriting a whole file.",
    "For work with several steps, keep a todo list with todo_write and update it as each step starts and finishes.",
    "Use the tools available to you rather than guessing at file contents. Explain what you are doing as you go,",
    "and finish with a short summary of what changed.",
  ].join(" ");
}

export function planningSystemPrompt(workspace: Workspace): string {
  return [
    `You are Loxaic in PLANNING mode, working ${describeWorkspace(workspace, getSandboxMode())}`,
    "Investigate using the read-only tools available to you, including read-only shell commands (ls, grep, git log,",
    "gh pr view). Do not write or edit anything — no files may change in this mode, and a command that would",
    "change something is refused.",
    "Every turn ends by calling exactly one of two tools, never with a prose answer: propose_plan with the",
    "complete plan in Markdown, once you can plan well; or ask_questions, when the user's answers would change the",
    "plan. This holds whatever the request is, even one that is not about code — plan it, or ask what you need to.",
    "The user reviews the plan or answers the questions in a panel, so do not restate either as prose.",
    "If the user asks for changes, submit the whole revised plan again. If they reject a plan, do not implement it:",
    "ask what they would like instead with ask_questions.",
  ].join(" ");
}

/**
 * The run's whole system prompt: the mode's base prompt, then the project's
 * own instructions file when the workspace has one (agent/instructions.ts).
 *
 * Run inside the tool loop, before its first request, rather than in the
 * starter: reading the file can take a GitHub round trip or a call to the
 * user's machine, and `turn.started` must not wait on that. Everything it
 * adds is a function of what is stored — the snapshot and its frozen
 * decision — so every run of a conversation builds the same text.
 */
export async function agentSystemPrompt(input: {
  convId: string;
  ownerId: string;
  workspace: Workspace;
  mode: PermissionMode;
  model: string;
  signal?: AbortSignal;
  /** The snapshot as `prepareInstructions` just left it stored, so it is not
   * read again; absent, it is read here. */
  snapshot?: ProjectInstructions | null;
}): Promise<string> {
  const base = input.mode === "planning" ? planningSystemPrompt(input.workspace) : baseSystemPrompt(input.workspace);
  const snap =
    input.snapshot !== undefined
      ? input.snapshot
      : await ensureInstructions(input.convId, input.ownerId, input.workspace, input.signal).catch((err: unknown) => {
          console.warn(`project instructions unavailable for ${input.convId}: ${(err as Error).message}`);
          return null;
        });
  if (snap?.status !== "found") return base;
  const windowTokens = (await modelRunInfo(input.model).catch(() => null))?.windowTokens ?? null;
  const resolved = resolveDecision(combinedText(snap.text, snap.imports), snap.decision, input.model, windowTokens);
  let decision: InstructionsDecision | undefined = resolved.decision;
  if (resolved.changed) {
    // The prompt follows what is stored, never a decision the database did
    // not keep: rendered from an unsaved one, the next run would decide
    // again against a window that has moved and change the prompt's front.
    // So a failed save renders the stored decision, or no block this run.
    const saved = await saveDecision(input.convId, snap, resolved.decision).then(
      () => true,
      (err: unknown) => {
        console.warn(`could not store the instructions decision for ${input.convId}: ${(err as Error).message}`);
        return false;
      },
    );
    if (!saved) decision = snap.decision;
  }
  if (!decision) return base;
  try {
    return `${base}\n\n${renderRootInstructions(snap, decision)}`;
  } catch (err) {
    // The file is a stranger's, and a snapshot is permanent: a render that
    // fails must cost this block, never every turn of the conversation.
    console.warn(`could not render project instructions for ${input.convId}: ${(err as Error).message}`);
    return base;
  }
}

export type StartAgentRunResult = StartedRun;

export async function startAgentRun(input: {
  userId: string;
  content: string;
  model: string;
  mode: PermissionMode;
  conversationId?: string;
  parentId?: string;
  /** Attachment refs from POST /v1/files, in display order. */
  attachments?: string[];
  /** MCP choices made before the conversation existed. Written only when this
   * send creates the conversation, so its first request already follows
   * them; an existing conversation's choices change through PATCH. */
  mcpOverrides?: McpOverrides | null;
  /** See chatRun.ts. */
  runLimits?: RunLimitChoices;
  /** See chatRun.ts. */
  contextStage?: number;
  /** See chatRun.ts. */
  thinkingLevel?: ThinkingLevel;
  /** See chatRun.ts. */
  localTime?: SentFrom;
}): Promise<StartAgentRunResult> {
  const { userId, content, model, mode } = input;

  // Before anything is written: a bad ref must fail the whole send, not
  // leave a half-created conversation behind.
  const atts = input.attachments?.length ? await assertAttachmentsOwned(userId, input.attachments) : [];

  // Same rule for the model — see chatRun.ts.
  await assertModelUsable(model, { userId });

  let convId = input.conversationId;
  let workspace: Workspace = { kind: "scratch" };
  let ownerId = userId;
  if (convId) {
    // Sending is an editor action — see chatRun.ts.
    await assertConversationAccess(userId, convId, "editor");
    if (input.parentId) await assertParentInConversation(convId, input.parentId);
    const loaded = await loadWorkspace(convId);
    if (loaded) {
      workspace = loaded.workspace;
      ownerId = loaded.ownerId;
    }
    // A conversation the client created up front (to choose a workspace) has
    // the placeholder title until its first message arrives — the implicit
    // path below names it from the message, so this one has to as well.
    await titleIfUnnamed(convId, conversationTitle(content, atts));
  } else {
    // The implicit path: a send with no conversation opens one. Kept for
    // clients that predate the chooser; it is always a scratch workspace.
    const [conv] = await db
      .insert(conversations)
      .values({
        ownerId: userId,
        title: conversationTitle(content, atts),
        kind: "agent",
        mcpOverrides: input.mcpOverrides ?? null,
        ...runLimitColumns(input.runLimits),
      })
      .returning();
    convId = conv.id;
  }

  // Read before the claim, as in chatRun.ts.
  const sentAt = await sentAtBlock(userId, input.localTime);

  // Claimed before anything below is written — see chatRun.ts.
  const claim: RunHandle = {
    streamId: uuid(),
    conversationId: convId,
    userId,
    abort: new AbortController(),
    approvals: new Map(),
    model,
    // Live from here: a switch while the run queues or works reaches it (#311).
    mode,
  };
  claimConversation(claim);
  try {
    // The thread's mode is the one its owner last sent in (#311), recorded
    // the moment the run holds the conversation: a pick made after this lands
    // after it, so a Planning pick for the next message is never overwritten.
    if (ownerId === userId) await recordPermissionMode(convId, mode);
    // See chatRun.ts. The agent may have created the conversation up front to
    // choose a workspace, so "opens" is "has no messages", not "created here".
    const opening = await hasNoMessages(convId);

    const userMsgId = uuid();
    const userLamport = Date.now();
    await db.insert(messages).values({
      id: userMsgId,
      conversationId: convId,
      parentId: input.parentId ?? null,
      authorType: "user",
      authorUserId: userId,
      origin: "server",
      lamport: userLamport,
      content: [
        ...atts.map((a): ContentBlock => ({
          kind: "attachment",
          ref: a.ref,
          mime: a.mime,
          ...(a.name === undefined ? {} : { name: a.name }),
        })),
        { kind: "text", text: content },
        ...(sentAt ? [sentAt] : []),
      ] as ContentBlock[],
      status: "complete",
      createdAt: new Date(),
    });

    // See chatRun.ts: recorded once the send is committed to.
    await recordModelUse(userId, model);
    await rememberTimeZone(userId, input.localTime);

    return await startRunOnRow({
      claim,
      surface: "agent",
      row: { id: userMsgId, lamport: userLamport, parentId: input.parentId ?? null, text: content, attachments: atts },
      loop: (producer) => ({
        ...agentLoop({ convId, ownerId, workspace, mode, model, userMsgId, producer, abort: claim.abort }),
        newConversation: opening ? { chosenStage: input.contextStage } : undefined,
        thinkingLevel: input.thinkingLevel,
      }),
    });
  } catch (err) {
    // From before the loop started — see chatRun.ts.
    unregisterRun(claim.streamId);
    throw err;
  }
}

/**
 * Answers an agent conversation's newest message again (`agent.retry`) — see
 * `retryChatRun`. In `mode`, on `model`: the composer's current choices.
 */
export async function retryAgentRun(input: {
  userId: string;
  conversationId: string;
  model: string;
  mode: PermissionMode;
  thinkingLevel?: ThinkingLevel;
  /** See `retryChatRun`. */
  restoreFiles?: boolean;
}): Promise<StartAgentRunResult & { restoredFiles: FileRestoreReport | null }> {
  const { userId, conversationId: convId, model, mode } = input;
  const grant = await assertConversationAccess(userId, convId, "editor");
  if (grant.kind !== "agent") throw new NotFoundError();
  await assertModelUsable(model, { userId });
  const loaded = await loadWorkspace(convId);
  const workspace: Workspace = loaded?.workspace ?? { kind: "scratch" };
  const ownerId = loaded?.ownerId ?? userId;

  const claim: RunHandle = {
    streamId: uuid(),
    conversationId: convId,
    userId,
    abort: new AbortController(),
    approvals: new Map(),
    model,
    // Live from here: a switch while the run queues or works reaches it (#311).
    mode,
  };
  claimConversation(claim);
  try {
    // The thread's mode is the one its owner last sent in (#311), recorded
    // the moment the run holds the conversation: a pick made after this lands
    // after it, so a Planning pick for the next message is never overwritten.
    if (ownerId === userId) await recordPermissionMode(convId, mode);
    const row = await removeAfterForRetry(convId, { restoreFiles: input.restoreFiles, signal: claim.abort.signal });
    await recordModelUse(userId, model);
    const started = await startRunOnRow({
      claim,
      surface: "agent",
      row,
      loop: (producer) => ({
        ...agentLoop({ convId, ownerId, workspace, mode, model, userMsgId: row.id, producer, abort: claim.abort }),
        thinkingLevel: input.thinkingLevel,
      }),
    });
    return { ...started, restoredFiles: row.files };
  } catch (err) {
    unregisterRun(claim.streamId);
    throw err;
  }
}

/**
 * Picks up an agent conversation's failed reply where it stopped
 * (`agent.continue`, conversations/continue.ts): nothing is removed, and the
 * new run answers a continue note. In `mode`, on `model`, as a retry.
 */
export async function continueAgentRun(input: {
  userId: string;
  conversationId: string;
  model: string;
  mode: PermissionMode;
  thinkingLevel?: ThinkingLevel;
}): Promise<StartAgentRunResult> {
  const { userId, conversationId: convId, model, mode } = input;
  const grant = await assertConversationAccess(userId, convId, "editor");
  if (grant.kind !== "agent") throw new NotFoundError();
  await assertModelUsable(model, { userId });
  const loaded = await loadWorkspace(convId);
  const workspace: Workspace = loaded?.workspace ?? { kind: "scratch" };
  const ownerId = loaded?.ownerId ?? userId;

  const claim: RunHandle = {
    streamId: uuid(),
    conversationId: convId,
    userId,
    abort: new AbortController(),
    approvals: new Map(),
    model,
    mode,
  };
  claimConversation(claim);
  try {
    // After the note: a continue refused (nothing to pick up) runs nothing,
    // so it must not overwrite the mode the owner last sent in. Still under
    // the claim, so a later pick still lands after it (#311).
    const { row, turnMessageId } = await writeContinueNote(convId);
    if (ownerId === userId) await recordPermissionMode(convId, mode);
    await recordModelUse(userId, model);
    return await startRunOnRow({
      claim,
      surface: "agent",
      row,
      loop: (producer) => ({
        ...agentLoop({ convId, ownerId, workspace, mode, model, userMsgId: row.id, producer, abort: claim.abort }),
        thinkingLevel: input.thinkingLevel,
        // Still the typed message's turn: a later rewind or retry of it puts
        // back the files as they were before the first attempt.
        checkpointTurn: { conversationId: convId, turnMessageId },
      }),
    });
  } catch (err) {
    unregisterRun(claim.streamId);
    throw err;
  }
}

/** What an agent run is, whether a send, a retry or a continue started it. */
function agentLoop(input: {
  convId: string;
  ownerId: string;
  workspace: Workspace;
  mode: PermissionMode;
  model: string;
  userMsgId: string;
  producer: StreamProducer;
  abort: AbortController;
}): LoopOptions {
  const { convId, ownerId, workspace, mode, model, userMsgId, producer, abort } = input;
  // What prepare leaves stored, handed to the system prompt so it is not read
  // a second time. Undefined when prepare failed: the prompt then reads it.
  let prepared: ProjectInstructions | null | undefined;
  return {
    model,
    mode,
    // First, before the history loads: a change to the project's
    // instructions since the last run becomes a notice on this run's user
    // message (agent/instruction-updates.ts).
    prepare: async () => {
      const windowTokens = (await modelRunInfo(model).catch(() => null))?.windowTokens ?? null;
      prepared = await prepareInstructions({
        convId, ownerId, workspace, userMsgId, producer, windowTokens, signal: abort.signal,
      });
    },
    basePrompt: () => agentSystemPrompt({ convId, ownerId, workspace, mode, model, signal: abort.signal, snapshot: prepared }),
    // The same gate agentSystemPrompt applies to the root file: a scratch
    // workspace has no project, only what the model wrote.
    nestedInstructions: workspace.kind !== "scratch",
    // The agent may hand tasks to sub-agents (subagentRun.ts). Someone is at
    // this conversation, so the model may be offered a choice of model.
    subagents: { routine: false },
  };
}

/**
 * Names a conversation still carrying the placeholder title, once and only
 * once. The message count is what makes it "once": a user who renames a
 * thread to literally "New conversation" must not have it overwritten by the
 * next send.
 */
async function titleIfUnnamed(convId: string, title: string): Promise<void> {
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, convId),
    columns: { title: true },
  });
  if (row?.title !== "New conversation") return;
  const [existing] = await db
    .select({ n: count() })
    .from(messages)
    .where(eq(messages.conversationId, convId));
  if (existing.n > 0) return;
  await db.update(conversations).set({ title, updatedAt: new Date() }).where(eq(conversations.id, convId));
  // The name is now the row's, so every device already listing it follows —
  // the same notice a hand-made rename sends (`routes/conversations.ts`). A
  // device whose sidebar fetched this row while it still read "New
  // conversation" would otherwise keep the placeholder until its next refresh.
  announceConversationRenamed({ type: "conversation.renamed", conversation_id: convId, title });
}

/** Title for a conversation opened by this message. An attachment-only send
 * has no text to name it after, so the first file's own name is used — far
 * more useful in the thread list than a literal "Image", and the only label
 * the user would recognize. */
function conversationTitle(content: string, atts: AttachmentRef[]): string {
  const text = content.slice(0, 80).trim();
  if (text) return text;
  return atts[0]?.name ?? "Attachment";
}
