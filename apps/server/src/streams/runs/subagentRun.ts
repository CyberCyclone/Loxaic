import { v4 as uuid } from "uuid";
import { and, db, desc, eq, isNull, sql } from "@loxaic/db";
import { conversations, messages } from "@loxaic/db/schema";
import type {
  ContentBlock,
  ProjectInstructions,
  StreamEventKind,
  SubAgentInfo,
  SubAgentLive,
  SubAgentProgress,
  SubAgentStatus,
  ThinkingLevel,
  Workspace,
} from "@loxaic/types";
import { LIMITS_ON, lostChildError, parseProgressNote } from "@loxaic/types";
import type { PermissionMode } from "@loxaic/agent";
import { jsonbSafe } from "./jsonb-safe.ts";
import type { SubagentOutcome } from "./subagent-policy.ts";
import { stripControl } from "../../mcp/sanitize.ts";
import { combinedText, renderRootInstructions, resolveDecision } from "../../agent/instructions.ts";
import { describeWorkspace, effectiveWorkspace } from "../../agent/workspace.ts";
import { modelRunInfo } from "../../inference/models.ts";
import { forgetPromptTrace } from "../../inference/prompt-reuse.ts";
import { assertModelUsable } from "../../inference/providers.ts";
import { getSandboxMode } from "../../sandbox/provider.ts";
import type { StreamProducer } from "../broker.ts";
import { turnErrorText } from "../error-text.ts";
import { getStreamBroker } from "../index.ts";
import { getRun, registerRun, seedRunLimits, startModeLog, type RunHandle } from "../registry.ts";
import { announceNewRun } from "../watchers.ts";
import { chatWorkspaceDescription } from "./chatRun.ts";
import { runToolLoop } from "./engine.ts";
import { answerWritten, carriedReply } from "./progress-review.ts";
import { subagentOutcome, unansweredReport, unfinishedReport } from "./subagent-policy.ts";
import type { CheckpointTurn } from "../../agent/checkpoints.ts";

/**
 * Sub-agents: one run handing a self-contained task to a child run.
 *
 * A child is a whole agent run of its own — its own conversation row, its own
 * stream, its own inference slot — started from inside its parent's tool loop
 * and awaited there. It is its own conversation rather than more rows in the
 * parent's because everything that makes a run correct is keyed by
 * conversation: `loadHistory` would replay the child's messages into the
 * parent's next prompt, the prompt-reuse trace and the request shape would be
 * overwritten by the child's requests, and registering the child under the
 * parent's id would hand it the parent's run lock (and release it, with the
 * parent still running, when the child finished).
 *
 * What a child shares with its parent is deliberate and narrow: the
 * **workspace** (its tools run in the parent's sandbox, so it sees and changes
 * the same files), the **permission mode** (a planning parent gets read-only
 * children; a manual one's children ask before they write), the **sender**
 * (its allowlist, MCP servers and wait settings are the person's who sent the
 * parent's message), and the **stop** (aborting the parent aborts it).
 *
 * What it reports is its final reply, once. Everything else it did stays in
 * its own conversation, which a person can open from its card.
 */

/** What the parent's tool loop knows when it spawns a child. */
export interface SubagentParent {
  convId: string;
  streamId: string;
  /** The parent run's sender — not the conversation's owner. */
  userId: string;
  mode: PermissionMode;
  surface: "chat" | "agent";
  /** The assistant message whose tool call this is. */
  assistantMsgId: string;
  producer: StreamProducer;
  signal: AbortSignal;
  thinkingLevel?: ThinkingLevel;
  /** The parent turn's checkpoint, which the child's file edits go under. */
  checkpointTurn?: CheckpointTurn;
  /** The parent is a routine's scheduled run: nobody is there to answer the
   * child's approvals or location requests either. */
  scheduled?: boolean;
}

export interface SubagentCall {
  callId: string;
  description: string;
  prompt: string;
  /** Already decided by `subagentModelFor`. */
  model: string;
}

export type { SubagentOutcome };

/** Read through a call: the type checker narrows `signal.aborted` to false
 * after the first check and cannot see that the awaits in between change it. */
function hasFired(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The longest a description is kept, in characters (code points). It is a
 * label on a card, not prose. */
const MAX_DESCRIPTION_CHARS = 80;

/**
 * Reads a `subagent` call's arguments. They are a model's, so every one is a
 * claim: a missing prompt is an error the model reads and can correct, never a
 * child started on nothing.
 */
export function parseSubagentArgs(
  args: Record<string, unknown>,
): { description: string; prompt: string; model: unknown } | { error: string } {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) return { error: "A sub-agent needs a `prompt`: the complete task, with everything it needs to know." };
  const raw = typeof args.description === "string" ? stripControl(args.description).replace(/\s+/g, " ").trim() : "";
  // A missing label is not worth refusing the call over; the task itself is
  // what matters, and its first words name it well enough.
  return { description: subagentLabel(raw || prompt), prompt, model: args.model };
}

/** A child's label: one line, no longer than its card has room for. */
export function subagentLabel(text: string): string {
  const label = stripControl(text).replace(/\s+/g, " ").trim();
  // Cut by code point, never by UTF-16 unit: `slice` can leave half an emoji,
  // and Postgres refuses a lone surrogate in the jsonb this is stored in — the
  // child's insert fails and a valid task is answered "something went wrong".
  const points = Array.from(label);
  return points.length > MAX_DESCRIPTION_CHARS ? `${points.slice(0, MAX_DESCRIPTION_CHARS - 1).join("")}…` : label;
}

/**
 * The child's system prompt.
 *
 * Its own, not the parent's. The agent's planning prompt in particular demands
 * every turn end in `propose_plan` or `ask_questions` — tools a child is not
 * given, because it has no user to hand either to.
 *
 * Built once per child and never again (a child is one run), from things that
 * do not change while it runs: the parent's immutable workspace, the mode, and
 * the instructions snapshot the parent already holds.
 */
export function subagentSystemPrompt(input: {
  surface: "chat" | "agent";
  workspace: Workspace;
  mode: PermissionMode;
  /** The project's instructions block, already rendered, or null. */
  instructions: string | null;
}): string {
  const where =
    input.surface === "agent"
      ? `working ${describeWorkspace(input.workspace, getSandboxMode())}`
      : `working in ${chatWorkspaceDescription()}.`;
  const how =
    input.mode === "planning"
      ? "This run is read-only: investigate with the read-only tools you have. Do not write, edit or execute anything."
      : "Work in small, verifiable steps: read before you edit, and prefer fs_edit over rewriting a whole file. " +
        "For a task with several steps, keep a todo list with todo_write and update it as each step starts and finishes.";
  const base = [
    `You are a Loxaic sub-agent, ${where}`,
    "Another agent has handed you one task, in the message below. You share its workspace: files it or other",
    "sub-agents have changed are there, and what you change they will see.",
    how,
    "Do exactly the task you were given and nothing beyond it. Nobody is watching this run and you cannot ask",
    "anyone a question: where something is unclear, make a reasonable assumption and say what you assumed.",
    "Your final message is the only thing the agent that started you will read — not your tool calls, not your",
    "earlier messages. End with a complete, self-contained report: what you found or changed, with file paths,",
    "and anything it needs to know to carry on.",
  ].join(" ");
  return input.instructions ? `${base}\n\n${input.instructions}` : base;
}

/**
 * The project's instructions for a child, from the snapshot its parent stored.
 *
 * Read from the parent's row, never looked up afresh: the lookup can cost a
 * GitHub round trip or a call to someone's machine, and the answer would be
 * the same file. Whole-or-outline is decided for the child's own model and
 * not stored — the stored decision is the parent's, frozen so *its* prompt
 * holds still across runs, and a child has no later run to hold still for.
 */
async function instructionsFor(snapshot: unknown, model: string, parentConvId: string): Promise<string | null> {
  const snap = snapshot as ProjectInstructions | null;
  if (snap?.status !== "found") return null;
  try {
    const windowTokens = (await modelRunInfo(model).catch(() => null))?.windowTokens ?? null;
    const { decision } = resolveDecision(combinedText(snap.text, snap.imports), snap.decision, model, windowTokens);
    return renderRootInstructions(snap, decision);
  } catch (err) {
    // A stranger's file, as in agentSystemPrompt: a render that fails costs
    // this block, never the child.
    console.warn(`could not render project instructions for a sub-agent of ${parentConvId}: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Children whose row is written and whose run is not registered yet, by
 * stream id. The row has to exist before the run can (the stream is opened for
 * its conversation), so for that moment a child is `running` in the database
 * and unknown to the registry — exactly what `listSubagents` reads as a child
 * a dead process left behind. A listing read in that gap ended the card as
 * "lost", after which the client ignored its progress and never showed its
 * approval until it finished.
 */
const starting = new Set<string>();

/**
 * Where each running child of this process is in the run queue, by stream id:
 * whether it is waiting for a slot, and when it first got one. Held here, not
 * in its row, because both change while it runs and a write per change is not
 * worth it — the admission time is written once, with the end
 * (`markSubagentEnded`).
 * What lets a reload tell "Queued" from "Running" and time each correctly.
 */
const childClock = new Map<string, { queued: boolean; admittedAt?: number }>();

/** Keeps one child's place in the run queue, in `childClock` and `info`, from
 * the `hooks` of its `mirrorProgress`, until `forget`. */
export function subagentClock(
  streamId: string,
  info: SubAgentInfo,
): { hooks: { onQueued: () => void; onAdmitted: (at: number) => void; onRunning: () => void }; forget: () => void } {
  return {
    hooks: {
      onQueued: () => {
        childClock.set(streamId, { ...childClock.get(streamId), queued: true });
      },
      onAdmitted: (at) => {
        info.admittedAt = at;
        childClock.set(streamId, { queued: false, admittedAt: at });
      },
      onRunning: () => {
        const clock = childClock.get(streamId);
        if (clock?.queued) childClock.set(streamId, { ...clock, queued: false });
      },
    },
    forget: () => { childClock.delete(streamId); },
  };
}

/** Whether a child's run is between its row and its registration. */
export function isSubagentStarting(streamId: string): boolean {
  return starting.has(streamId);
}

/**
 * Runs one sub-agent to its end and returns what the parent is told.
 *
 * Never rejects: every failure — the model cannot be served, a row cannot be
 * written, the child's loop throws — is an `ok: false` result the parent's
 * model reads. A rejection here would escape the parent's per-call handling
 * and fail a turn whose other calls may have run and written.
 *
 * Called from inside the parent's `slot.yieldWhile`, so everything it emits on
 * the parent's stream is out before the parent re-enters the queue.
 */
export async function runSubagent(
  parent: SubagentParent,
  call: SubagentCall,
  hooks?: {
    /**
     * Called once, when the child has its place: it holds an inference slot,
     * or is waiting in line for one. Never called for a child that ends before
     * that — its returned promise settling is the signal then. What lets the
     * caller start a message's children one after another, so they queue in
     * the order they were called.
     */
    onInLine?: () => void;
  },
): Promise<SubagentOutcome> {
  const failed = (reason: string): SubagentOutcome => ({ output: `Could not start the sub-agent: ${reason}`, ok: false });
  if (parent.signal.aborted) return { output: "Stopped by the user before this tool call ran.", ok: false };

  // The same gate a send goes through, before anything is written: a provider
  // that was deleted, a model the allowlist never permitted, or one that
  // pinned models leave no room for. Its messages are ours, written to be
  // shown.
  try {
    // The parent's sender is who uses the child's model, a device's included.
    await assertModelUsable(call.model, { userId: parent.userId });
  } catch (err) {
    return failed((err as Error).message);
  }

  const broker = getStreamBroker();
  const childId = uuid();
  const streamId = uuid();
  const userMsgId = uuid();
  const startedAt = Date.now();
  const info: SubAgentInfo = {
    description: call.description,
    model: call.model,
    mode: parent.mode,
    streamId,
    status: "running",
    startedAt,
  };

  let workspace: Workspace;
  let instructions: string | null;
  let producer: StreamProducer;
  try {
    const parentRow = await db.query.conversations.findFirst({
      where: eq(conversations.id, parent.convId),
      columns: { ownerId: true, workspace: true, instructions: true, deletedAt: true },
    });
    // Gone means deleted mid-run — erased, or kept for an audit and stamped.
    // The parent's run is being stopped either way; a child must not be
    // created under a conversation nobody can reach any more, where its
    // stream log would hold the task until the TTL.
    if (!parentRow || parentRow.deletedAt) return failed("the conversation no longer exists.");
    workspace = effectiveWorkspace(parentRow.workspace);
    instructions = parent.surface === "agent" ? await instructionsFor(parentRow.instructions, call.model, parent.convId) : null;

    starting.add(streamId);
    await db.transaction(async (tx) => {
      await tx.insert(conversations).values({
        id: childId,
        // The parent's owner, like the sandbox the child works in: what it
        // makes belongs to whoever owns the thread, whoever sent the message.
        ownerId: parentRow.ownerId,
        title: call.description,
        kind: "subagent",
        modelPref: { model: call.model },
        parentConversationId: parent.convId,
        parentMessageId: parent.assistantMsgId,
        parentCallId: call.callId,
        // No workspace of its own: the child's tools run in the parent's
        // sandbox (engine.ts's `role`). A copy here would be a second place a
        // checkout could be created from.
        subagent: info,
      });
      await tx.insert(messages).values({
        id: userMsgId,
        conversationId: childId,
        parentId: null,
        authorType: "user",
        // Nobody typed it: the parent's model wrote this task.
        authorUserId: null,
        origin: "server",
        lamport: startedAt,
        content: [{ kind: "text", text: call.prompt }] as ContentBlock[],
        status: "complete",
        createdAt: new Date(),
      });
    });

    producer = await broker.openProducer({
      streamId,
      conversationId: childId,
      userId: parent.userId,
      surface: parent.surface,
    });
  } catch (err) {
    starting.delete(streamId);
    console.error(`starting a sub-agent for ${parent.convId} failed:`, err);
    await markSubagentEnded(childId, info, "error", "The sub-agent could not be started.").catch(() => undefined);
    return failed("something went wrong on the server.");
  }

  producer.emit({
    kind: "message.start",
    message_id: userMsgId,
    author_type: "user",
    parent_id: null,
    lamport: startedAt,
    text: call.prompt,
    author_user_id: null,
  });
  producer.emit({ kind: "message.end", message_id: userMsgId, status: "complete" });

  // Its own controller, so a person can stop this child and leave its parent
  // (and its siblings) running — and tied to the parent's, so stopping the
  // parent stops it. Checked as well as listened for: a listener added to a
  // signal that has already fired never fires.
  const abort = new AbortController();
  const onParentAbort = () => { abort.abort(); };
  parent.signal.addEventListener("abort", onParentAbort, { once: true });
  if (hasFired(parent.signal)) abort.abort();

  // The child's own log, with its progress mirrored onto the parent's card.
  const clock = subagentClock(streamId, info);
  const childProducer = mirrorProgress(producer, parent.producer, childId, streamId, {
    onInLine: hooks?.onInLine,
    ...clock.hooks,
  });

  // The parent's mode as it is at this moment, not as it was when the batch
  // began: a switch made while this child was being set up has already
  // passed `listChildRuns` by (ws/run-actions.ts, `changeRunMode`), and every
  // later one reaches the child there. Planning never changes mid-run, so the
  // prompt below, built for `parent.mode`, still fits.
  const mode = getRun(parent.streamId)?.mode ?? parent.mode;
  // Under its own conversation id: reachable by `getRun(streamId)` for Stop
  // and approvals, without ever touching the parent's entry in the
  // one-run-per-conversation map.
  const handle: RunHandle = {
    streamId,
    conversationId: childId,
    userId: parent.userId,
    abort,
    approvals: new Map(),
    model: call.model,
    parentConversationId: parent.convId,
    mode,
  };
  registerRun(handle);
  // Bounded whatever the parent's switches say: a child asks nobody, so its
  // step window is what makes it wrap up (`asksNobody` in engine.ts).
  seedRunLimits(handle, LIMITS_ON);
  startModeLog(handle, (next) => { childProducer.emit({ kind: "run.mode", mode: next }); });
  starting.delete(streamId);
  announceNewRun(childId, streamId);

  parent.producer.emit({
    kind: "subagent.started",
    message_id: parent.assistantMsgId,
    call_id: call.callId,
    conversation_id: childId,
    stream_id: streamId,
    description: call.description,
    model: call.model,
    started_at: startedAt,
  });

  // How the child's stream ended, as the log recorded it. Held in an object
  // because it is written from the listener below, which the type checker
  // cannot see into from the code after the await.
  const ending: { end: { status: Exclude<SubAgentStatus, "running">; error?: string } | null } = { end: null };
  const offEnd = broker.onEnd(streamId, (end) => {
    ending.end = { status: end.status, ...(end.error === undefined ? {} : { error: end.error }) };
  });

  try {
    await runToolLoop({
      streamId,
      convId: childId,
      userId: parent.userId,
      userMsgId,
      userLamport: startedAt,
      model: call.model,
      mode,
      basePrompt: subagentSystemPrompt({ surface: parent.surface, workspace, mode: parent.mode, instructions }),
      surface: parent.surface,
      thinkingLevel: parent.thinkingLevel,
      nestedInstructions: parent.surface === "agent" && workspace.kind !== "scratch",
      role: { kind: "subagent", parentConvId: parent.convId },
      ...(parent.checkpointTurn ? { checkpointTurn: parent.checkpointTurn } : {}),
      ...(parent.scheduled ? { scheduled: true } : {}),
      abort,
      producer: childProducer,
    });
  } catch (err) {
    // `runToolLoop` rethrows anything that is not a cancellation. Awaited here
    // rather than detached, so unlike the starters' this cannot become an
    // unhandled rejection — but the stream still has to be ended, or it stays
    // "active" for anyone watching the child.
    const text = turnErrorText(err, `sub-agent ${streamId} failed in ${childId}`);
    await producer.end("error", { error: text }).catch(() => undefined);
    ending.end ??= { status: "error", error: text };
  } finally {
    offEnd();
    parent.signal.removeEventListener("abort", onParentAbort);
    // One run long: nothing will ever measure reuse against this again.
    forgetPromptTrace(childId);
    clock.forget();
  }
  if (!ending.end) {
    // Every deliberate exit of the loop ends the stream; this is the backstop
    // for one that did not, as in chatRun.ts.
    await producer.end("error", { error: "The run ended without a result." }).catch(() => undefined);
  }
  const end = ending.end ?? { status: "error" as const, error: "The run ended without a result." };

  // A failed read is not an empty reply. Returned as "", a child that ended
  // `complete` told its parent `ok: true` and "finished without a final
  // reply" — stored as the tool result and replayed on every later turn, with
  // the real report sitting unread in the child's conversation.
  const said = await finalText(childId).catch((err: unknown) => {
    console.warn(`could not read sub-agent ${childId}'s reply: ${(err as Error).message}`);
    return null;
  });
  await markSubagentEnded(childId, info, end.status, end.error).catch((err: unknown) => {
    console.warn(`could not record how sub-agent ${childId} ended: ${(err as Error).message}`);
  });
  parent.producer.emit({
    kind: "subagent.ended",
    conversation_id: childId,
    status: end.status,
    ended_at: Date.now(),
    ...(end.error === undefined ? {} : { error: end.error }),
  });

  return subagentOutcome({ description: call.description, status: end.status, text: said?.text ?? null, unanswered: said?.unanswered, error: end.error });
}

/**
 * The child's producer, with each event that changes what its card shows
 * mirrored onto the parent's stream as `subagent.progress`.
 *
 * On the parent's stream so a thread's cards, its Sub-agents list and a
 * child's approval need no subscription to the child: subscribing to every
 * running child would put several streams of text deltas on one socket for a
 * view that shows none of them. Only the child's open panel subscribes.
 *
 * Emitted on change, with no timer behind it: every structural event is kept
 * in the stream log for its TTL, and the one figure that moves continuously —
 * elapsed time — is the client's to count, from `started_at` while it waits
 * for a slot and from `admitted_at` once it has one.
 */
export function mirrorProgress(
  child: StreamProducer,
  parent: StreamProducer,
  childConvId: string,
  childStreamId: string,
  hooks: {
    onInLine?: () => void;
    /** It is waiting for a slot: first in line, or back in line after
     * handing its slot back (an approval). */
    onQueued?: () => void;
    /** Its first iteration: the moment it got a slot, once. */
    onAdmitted?: (at: number) => void;
    /** Any later iteration: it has a slot again. */
    onRunning?: () => void;
  } = {},
): StreamProducer {
  const { onInLine } = hooks;
  let tokensOut = 0;
  let pendingCallId: string | null = null;
  let inLine = false;
  let admitted = false;
  // The first sign the child has reached the scheduler: a place in the queue,
  // or — when a slot was free — its first iteration.
  const reachedLine = () => {
    if (inLine) return;
    inLine = true;
    onInLine?.();
  };
  const report = (fields: Omit<SubAgentProgress, "conversation_id">) => {
    parent.emit({ kind: "subagent.progress", conversation_id: childConvId, ...fields });
  };
  const observe = (event: StreamEventKind) => {
    switch (event.kind) {
      case "run.queued":
        reachedLine();
        hooks.onQueued?.();
        report({ state: "queued", queue_position: event.position });
        break;
      case "iteration":
        reachedLine();
        if (!admitted) {
          // The first iteration is the run's real start: whatever came before
          // it was the queue. The card counts the wait until here and the
          // running time from here, so a child that queued behind a sibling
          // does not begin at "100s".
          admitted = true;
          const at = Date.now();
          hooks.onAdmitted?.(at);
          report({ state: "running", iteration: event.n, admitted_at: at });
        } else {
          hooks.onRunning?.();
          report({ state: "running", iteration: event.n });
        }
        break;
      case "message.usage": {
        tokensOut += event.usage.completion_tokens;
        report({
          // What is in the child's window now: the breakdown's own total when
          // there is one (it counts the reply), else prompt plus reply.
          context_used: event.usage.context?.used_tokens ?? event.usage.prompt_tokens + event.usage.completion_tokens,
          window_tokens: event.usage.context?.window_tokens ?? null,
          last_gen_tps: event.usage.gen_tps,
          last_prompt_tps: event.usage.prompt_tps,
          tokens_out: tokensOut,
        });
        break;
      }
      case "approval.request": {
        pendingCallId = event.call_id;
        const { kind: _kind, ...request } = event;
        report({ state: "awaiting_approval", pending_approval: { stream_id: childStreamId, ...request } });
        break;
      }
      case "check.start": {
        // Asked for again: the question the last check left is withdrawn.
        const { kind: _kind, ...call } = event;
        const again = pendingCallId === event.call_id;
        if (again) pendingCallId = null;
        report({ checking: { stream_id: childStreamId, ...call }, ...(again ? { state: "running", pending_approval: null } : {}) });
        break;
      }
      case "check.end":
        report({ checking: null });
        break;
      case "run.mode":
        // A switch between Manual and Auto has the waiting call decided again
        // (#311): the question is withdrawn, and either asked afresh in the
        // new mode or answered without anyone.
        if (pendingCallId !== null) {
          pendingCallId = null;
          report({ state: "running", pending_approval: null });
        }
        break;
      case "tool.result":
        // However the wait ended — allowed, refused, timed out, stopped — its
        // call now has a result, and the question is no longer open. It is
        // also back on a slot: `yieldWhile` re-enters the queue before the
        // call runs, so this result is written holding one. The next
        // `iteration` is on the far side of the message's whole tool batch,
        // and leaving the queued flag until then had the listing say "Queued"
        // for a child two minutes into a command.
        if (pendingCallId === event.call_id) {
          pendingCallId = null;
          hooks.onRunning?.();
          report({ state: "running", pending_approval: null });
        }
        break;
      default:
        break;
    }
  };
  return {
    emit: (event) => {
      // A permission check of this child's call is the thread's child, listed
      // and opened there: its events are not part of this child's own log.
      if (event.kind === "subagent.started" || event.kind === "subagent.progress" || event.kind === "subagent.ended") {
        parent.emit(event);
        return;
      }
      child.emit(event);
      observe(event);
    },
    end: (status, info) => child.end(status, info),
  };
}

/**
 * The child's report: the text of its last assistant message. Ordered as the
 * engine replays, never by insertion (see the root AGENTS.md). Empty when it
 * never wrote one.
 *
 * A child told to answer that never wrote a word ends on a note saying so
 * (`answerUnwritten` in engine.ts). That note is then its report, built from
 * the row and so the same on every read: why it was ended, and where its
 * thinking had got to. `unanswered` marks it, so the parent's call fails
 * rather than passing as a finished job.
 *
 * One whose request for the answer failed or was stopped, or whose backend
 * called a tool all the same, has no such note.
 * Its work is in the note that asked, and in the failed reply's thinking
 * (`unfinishedReport`). Read here rather than written into the thread as a
 * closing note: this holds however the run ended, and a failed reply stays the
 * newest thing in its thread, where Retry looks for it.
 */
async function finalText(childConvId: string): Promise<{ text: string; unanswered?: true }> {
  const said = (content: unknown, kind: "text" | "thinking"): string =>
    ((content ?? []) as ContentBlock[])
      .flatMap((b) => (b.kind === kind ? [b.text] : []))
      .join("\n")
      .trim();
  const textOf = (content: unknown): string => said(content, "text");
  const newest = await db
    .select({ content: messages.content, authorType: messages.authorType, authorUserId: messages.authorUserId })
    .from(messages)
    .where(eq(messages.conversationId, childConvId))
    .orderBy(desc(messages.lamport), desc(messages.createdAt))
    .limit(1);
  const last = newest.at(0);
  if (last?.authorType === "user" && last.authorUserId === null) {
    const note = parseProgressNote(textOf(last.content));
    if (note?.action === "ended") return { text: unansweredReport(note), unanswered: true };
  }
  const newestBy = async (author: "assistant" | "user") =>
    (
      await db
        .select({ content: messages.content, lamport: messages.lamport, authorUserId: messages.authorUserId })
        .from(messages)
        .where(and(eq(messages.conversationId, childConvId), eq(messages.authorType, author)))
        .orderBy(desc(messages.lamport), desc(messages.createdAt))
        .limit(1)
    ).at(0);
  const reply = await newestBy("assistant");
  const text = textOf(reply?.content);
  if (answerWritten(text)) return { text };
  const asked = await newestBy("user");
  const note = asked?.authorUserId === null ? parseProgressNote(textOf(asked.content)) : null;
  if (!asked || note?.action !== "answer") return { text };
  // A reply from before the note is the one it cut, and the note carries that.
  const own = reply && reply.lamport > asked.lamport ? carriedReply({ text, thinking: said(reply.content, "thinking") }) : "";
  return { text: unfinishedReport([note.carried ?? "", own]), unanswered: true };
}

export async function markSubagentEnded(
  childConvId: string,
  info: SubAgentInfo,
  status: Exclude<SubAgentStatus, "running">,
  error?: string,
): Promise<void> {
  const ended: SubAgentInfo = { ...info, status, endedAt: Date.now(), ...(error ? { error } : {}) };
  await db.update(conversations).set({ subagent: jsonbSafe(ended), updatedAt: new Date() }).where(eq(conversations.id, childConvId));
}

/**
 * When this process started. A child still marked `running` in the database
 * from before then belongs to a process that is gone.
 */
const BOOT_AT = Date.now();

/**
 * Ends the children a dead process left marked `running`.
 *
 * A run lives in one process's memory; after a restart nothing will ever move
 * such a row, and its card would say "running" for good, with a Stop that
 * reaches nothing. Bounded by this process's own start, like the routines
 * reconcile, so a child spawned while the server is still coming up is never
 * caught by the sweep meant for the previous process's.
 *
 * `ownerId` scopes it for tests, which share one database.
 */
export async function reconcileOrphanedSubagents(ownerId?: string): Promise<number> {
  const rows = await db
    .select({ id: conversations.id, subagent: conversations.subagent })
    .from(conversations)
    .where(
      and(
        eq(conversations.kind, "subagent"),
        sql`${conversations.subagent}->>'status' = 'running'`,
        sql`(${conversations.subagent}->>'startedAt')::float8 < ${BOOT_AT}`,
        ...(ownerId ? [eq(conversations.ownerId, ownerId)] : []),
      ),
    );
  for (const row of rows) {
    const info = row.subagent as SubAgentInfo;
    await markSubagentEnded(row.id, info, "error", lostChildError(info.role));
  }
  return rows.length;
}

/** How many of each a listing holds, newest first. */
const MAX_LISTED_SUBAGENTS = 200;
const MAX_LISTED_CHECKS = 50;

/**
 * A thread's sub-agents, as `SubAgentLive` rows, from what is stored.
 *
 * What the Sub-agents list and the cards read after a reload, or once the
 * stream log's TTL has passed. The figures come from `usage_records`: the
 * newest request's rates and context, and the reply tokens over all of them.
 * A child this process is not running cannot be `running`, whatever its row
 * says — the caller passes what the registry knows — unless it is one this
 * process is in the middle of starting (`starting`).
 *
 * Its permission checks come in the same list, counted apart: a run makes one
 * for every command, and they must not push its sub-agents off the end.
 */
export async function listSubagents(
  parentConvId: string,
  isRunning: (streamId: string) => boolean,
): Promise<SubAgentLive[]> {
  const isCheck = sql`${conversations.subagent}->>'role' = 'check'`;
  const newest = (which: ReturnType<typeof eq>, limit: number) => db
    .select({
      id: conversations.id,
      subagent: conversations.subagent,
      parentMessageId: conversations.parentMessageId,
      parentCallId: conversations.parentCallId,
      // The outer table is named literally in both subqueries: drizzle renders
      // a column of a single-table select without its table, and a bare "id"
      // inside the subquery is `usage_records.id`.
      tokensOut: sql<number | null>`(
        SELECT SUM(u.output_tokens)::float8 FROM usage_records u WHERE u.conversation_id = "conversations"."id"
      )`,
      last: sql<{
        input: number | null;
        output: number | null;
        gen: number | null;
        prompt: number | null;
        window: number | null;
        used: number | null;
      } | null>`(
        SELECT jsonb_build_object(
          'input', u.input_tokens,
          'output', u.output_tokens,
          'gen', u.predicted_tps,
          'prompt', u.prompt_tps,
          'window', (u.context_breakdown->>'window_tokens')::float8,
          'used', (u.context_breakdown->>'used_tokens')::float8
        )
        FROM usage_records u
        WHERE u.conversation_id = "conversations"."id"
        ORDER BY u.created_at DESC
        LIMIT 1
      )`,
    })
    .from(conversations)
    .where(
      and(
        eq(conversations.parentConversationId, parentConvId),
        eq(conversations.kind, "subagent"),
        // A rewind on an audit-retaining deployment stamps the children of
        // what it removed (conversations/rewind.ts).
        isNull(conversations.deletedAt),
        which,
      ),
    )
    .orderBy(desc(conversations.createdAt))
    .limit(limit);
  const rows = (
    await Promise.all([newest(sql`(${isCheck}) IS NOT TRUE`, MAX_LISTED_SUBAGENTS), newest(isCheck, MAX_LISTED_CHECKS)])
  ).flat();

  const out: SubAgentLive[] = [];
  for (const row of rows) {
    const info = row.subagent as SubAgentInfo | null;
    if (!info || !row.parentMessageId || !row.parentCallId) continue;
    const lost = info.status === "running" && !isRunning(info.streamId) && !starting.has(info.streamId);
    const status: SubAgentStatus = lost ? "error" : info.status;
    const used = row.last ? (row.last.used ?? (row.last.input ?? 0) + (row.last.output ?? 0)) : null;
    const clock = status === "running" ? childClock.get(info.streamId) : undefined;
    const admittedAt = info.admittedAt ?? clock?.admittedAt;
    out.push({
      conversation_id: row.id,
      stream_id: info.streamId,
      message_id: row.parentMessageId,
      call_id: row.parentCallId,
      description: info.description,
      model: info.model,
      ...(info.role ? { role: info.role } : {}),
      ...(info.effort ? { effort: info.effort } : {}),
      started_at: info.startedAt,
      ...(admittedAt === undefined ? {} : { admitted_at: admittedAt }),
      status,
      // A child still waiting for its slot says so: this used to report every
      // running child as `running`, so a reload showed "Running" for one that
      // had not begun. Its place in line is not kept, so the card says
      // "Queued" without a number until the next report.
      ...(status === "running" ? { state: clock?.queued ? ("queued" as const) : ("running" as const) } : {}),
      ...(info.endedAt !== undefined ? { ended_at: info.endedAt } : {}),
      ...(lost ? { error: lostChildError(info.role) } : info.error ? { error: info.error } : {}),
      context_used: used,
      window_tokens: row.last?.window ?? null,
      last_gen_tps: row.last?.gen ?? null,
      last_prompt_tps: row.last?.prompt ?? null,
      ...(row.tokensOut != null ? { tokens_out: row.tokensOut } : {}),
    });
  }
  return out;
}
