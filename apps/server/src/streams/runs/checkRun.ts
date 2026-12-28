import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { conversations, messages, usageRecords } from "@loxaic/db/schema";
import type { CheckEndOutcome, ContentBlock, PermissionMode, SubAgentInfo, SubAgentStatus, TurnUsage } from "@loxaic/types";
import type { ChatMessage, CompletionResult } from "../../inference/provider.ts";
import { acquireRunSlot, type RunSlot } from "../../inference/scheduler.ts";
import {
  ASK_AGAIN,
  askAgainMessages,
  canAskAgain,
  checkMaxTokens,
  runPermissionCheck,
  secondOutcome,
  type CheckOutcome,
} from "../../permissions/check.ts";
import type { ReviewerTarget } from "../../permissions/reviewer-target.ts";
import type { StreamProducer } from "../broker.ts";
import { getStreamBroker } from "../index.ts";
import {
  clearRunCheck,
  getRun,
  onRunModeChange,
  registerRun,
  setRunCheck,
  unregisterRun,
  type RunHandle,
} from "../registry.ts";
import { announceNewRun } from "../watchers.ts";
import { jsonbSafe } from "./jsonb-safe.ts";
import { markSubagentEnded, mirrorProgress, subagentClock, subagentLabel } from "./subagentRun.ts";
import { turnDraftUsage, usageRecordValues } from "./usage-record.ts";

/**
 * One attempt at auto mode's permission check, as something a person can open,
 * watch and stop (engine.ts's `checkOrAsk` decides what follows from it).
 *
 * It is a child conversation like a sub-agent's (`SubAgentInfo.role: "check"`):
 * its prompt, thinking and reply are rows a person reads in the same panel, on
 * a stream of its own, and access, deletion, reload and the cleanup after a
 * restart are a sub-agent's already. It is not a run of the tool loop: one
 * request, no tools, and a second only when the first reply could not be read.
 *
 * It always belongs to the thread, even when the call it judges is a
 * sub-agent's: `authz.ts` follows one parent and no further.
 */

/** Why a check ended before it had a verdict. */
export type CheckEnding =
  /** A person answered the call itself while the check was still working. */
  | { kind: "answered"; approved: boolean; userId: string | null }
  /** Decide the call again: a retry was asked for, or the run's mode changed. */
  | { kind: "again" }
  /** A routine's wait for a person ran out. */
  | { kind: "expired" }
  /** The run was stopped. */
  | { kind: "stopped" };

/** How `check.end` says each. */
const ENDING_OUTCOME: Record<CheckEnding["kind"], CheckEndOutcome> = {
  answered: "answered",
  again: "cancelled",
  expired: "timeout",
  stopped: "stopped",
};

export interface CheckWatch {
  /** Fires when anything below ends the check, and only then. */
  signal: AbortSignal;
  ending: () => CheckEnding | null;
  /**
   * The check has its verdict: nothing after this can end it. Returns what had
   * already ended it, whose word stands over a verdict that arrives later.
   */
  close: () => CheckEnding | null;
}

/**
 * Watches everything that can end one call's check before its verdict: an
 * Allow or Deny, a retry, a switch of the run's mode, a routine's deadline and
 * the run's own stop. The first of them wins. `onEnding` is told at once, while
 * the check may still be waiting to get its slot back, so a device that sent an
 * answer learns that it landed.
 */
export function watchCheck(input: {
  streamId: string;
  callId: string;
  signal: AbortSignal;
  /** The mode the check was started in: a switch since then ends it. */
  mode: PermissionMode;
  /** Server epoch ms, for a run nobody is watching. Null: no deadline. */
  expiresAt: number | null;
  onEnding: (outcome: CheckEndOutcome) => void;
}): CheckWatch {
  const controller = new AbortController();
  const run = getRun(input.streamId);
  let ending: CheckEnding | null = null;
  let over = false;
  const release = () => {
    over = true;
    clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
    stopWatchingMode?.();
    if (run) clearRunCheck(run, input.callId);
  };
  const end = (next: CheckEnding) => {
    if (over) return;
    ending = next;
    release();
    input.onEnding(ENDING_OUTCOME[next.kind]);
    controller.abort();
  };
  const onAbort = () => { end({ kind: "stopped" }); };
  const timer =
    input.expiresAt === null
      ? undefined
      : setTimeout(() => { end({ kind: "expired" }); }, Math.max(0, input.expiresAt - Date.now()));
  const stopWatchingMode = run && onRunModeChange(run, () => { end({ kind: "again" }); });
  if (run) {
    setRunCheck(run, input.callId, {
      answer: (approved, by) => { end({ kind: "answered", approved, userId: by?.userId ?? null }); },
      retry: () => { end({ kind: "again" }); },
    });
  }
  input.signal.addEventListener("abort", onAbort, { once: true });
  // Either may have happened before its listener was on.
  if (input.signal.aborted) onAbort();
  else if ((run?.mode ?? input.mode) !== input.mode) end({ kind: "again" });
  return {
    signal: controller.signal,
    ending: () => ending,
    close: () => {
      if (!over) release();
      return ending;
    },
  };
}

/** The call a check judges, and whose run it is in. */
export interface CheckSubject {
  /** The thread: the run's own conversation, or for a sub-agent its parent's. */
  threadConvId: string;
  /** The run the call is in. */
  convId: string;
  streamId: string;
  assistantMsgId: string;
  callId: string;
  /** What the call does, for the list and the panel's title. */
  label: string;
  /** The run's sender, whose access the check's model is used under. */
  userId: string;
}

export interface CheckRun<T> {
  /** What `decide` made of the outcome. */
  decided: T;
  /** Resolves once the attempt's rows are written and its stream has ended.
   * Never rejects. */
  recorded: Promise<void>;
}

/** One of the check's replies, as far as it has got. Kept outside the request,
 * so that a check that is cut short is still stored with what it had. */
interface CheckReply {
  id: string;
  parentId: string;
  lamport: number;
  text: string;
  thinking: string;
  result: CompletionResult | null;
}

/** The reply as it is stored and shown: thinking, then what it said. */
function replyBlocks({ thinking, text }: CheckReply): ContentBlock[] {
  return [
    ...(thinking.trim() ? [{ kind: "thinking" as const, text: thinking }] : []),
    ...(text.trim() ? [{ kind: "text" as const, text }] : []),
  ];
}

function usageOf(result: CompletionResult): TurnUsage {
  return {
    prompt_tokens: result.usage.prompt_tokens,
    completion_tokens: result.usage.completion_tokens,
    total_tokens: result.usage.total_tokens,
    prompt_tps: result.promptTps,
    gen_tps: result.genTps,
    total_ms: result.totalMs,
    ttft_ms: result.ttftMs,
    cached_tokens: result.cachedTokens,
    ...turnDraftUsage(result),
  };
}

/**
 * Sends the check, in a slot of the model it goes to, and records it.
 *
 * On the run's own model that is the slot the run already holds. On another it
 * hands that one back first and queues like any request: holding one slot
 * while waiting for a second, two runs each checking on the other's model
 * would wait for each other forever.
 *
 * Throws only when the run was stopped while its slot was lent out, which is
 * how `yieldWhile` says so. Whatever else goes wrong is an outcome, and one
 * the person is asked about: a check that could not even be written down never
 * holds a call up, and never lets it through.
 */
export async function runCheck<T>(input: {
  subject: CheckSubject;
  target: ReviewerTarget;
  /** The run's own model, whose slot it already holds. */
  runModel: string;
  prompt: ChatMessage[];
  /** The prompt as it is stored and shown (`permissionCheckRequest`). */
  kept: string;
  /** `CheckWatch.signal`: the run's stop, an answer, a retry. */
  signal: AbortSignal;
  slot: RunSlot;
  /** The judged run's producer, which mirrors to the thread's if it is a
   * sub-agent's. */
  producer: StreamProducer;
  /** The attempt can be opened now, under this conversation id. */
  onOpen: (conversationId: string) => void;
  /** Told the outcome the moment there is one, before the run waits to get
   * back a slot it lent: nothing should wait in a queue to hear a verdict. */
  decide: (outcome: CheckOutcome) => T;
}): Promise<CheckRun<T>> {
  const { subject, target } = input;
  const conversationId = uuid();
  const streamId = uuid();
  const promptId = uuid();
  const againId = uuid();
  const startedAt = Date.now();
  const label = subagentLabel(subject.label);
  const promptText = jsonbSafe(input.kept);
  const info: SubAgentInfo = {
    role: "check",
    description: label,
    model: target.model,
    ...(target.effort ? { effort: target.effort } : {}),
    mode: "auto",
    streamId,
    status: "running",
    startedAt,
  };

  // Its own controller, so a person can stop this check and leave the run
  // going, tied to the watch's. Checked as well as listened for.
  const abort = new AbortController();
  const onAbort = () => { abort.abort(); };
  input.signal.addEventListener("abort", onAbort, { once: true });
  if (input.signal.aborted) abort.abort();

  // Registered before its row exists, so no listing can find a check marked
  // running that no run is driving and call it lost.
  const handle: RunHandle = {
    streamId,
    conversationId,
    userId: subject.userId,
    abort,
    approvals: new Map(),
    model: target.model,
    parentConversationId: subject.threadConvId,
  };
  registerRun(handle);

  let own: StreamProducer;
  let messageId: string;
  try {
    const owner = await db.query.conversations.findFirst({
      where: eq(conversations.id, subject.threadConvId),
      columns: { ownerId: true, deletedAt: true },
    });
    // Deleted while the run was going: nothing may be written under it, and
    // the run is being stopped.
    if (!owner || owner.deletedAt) throw new Error("the thread is gone");
    messageId = await threadMessageId(subject);
    await db.transaction(async (tx) => {
      await tx.insert(conversations).values({
        id: conversationId,
        ownerId: owner.ownerId,
        title: label,
        kind: "subagent",
        modelPref: { model: target.model },
        parentConversationId: subject.threadConvId,
        parentMessageId: messageId,
        parentCallId: subject.callId,
        subagent: jsonbSafe(info),
      });
      await tx.insert(messages).values({
        id: promptId,
        conversationId,
        parentId: null,
        authorType: "user",
        // Nobody typed it: the server wrote it.
        authorUserId: null,
        origin: "server",
        lamport: startedAt,
        content: [{ kind: "text", text: promptText }] satisfies ContentBlock[],
        status: "complete",
        createdAt: new Date(startedAt),
      });
    });
    own = await getStreamBroker().openProducer({
      streamId,
      conversationId,
      userId: subject.userId,
      surface: "agent",
    });
  } catch (err) {
    input.signal.removeEventListener("abort", onAbort);
    unregisterRun(streamId);
    // Its row, if that much was written, must not be left running.
    await markSubagentEnded(conversationId, info, "error", "The check could not be started.").catch(() => undefined);
    console.error(`could not start a permission check for ${subject.threadConvId}:`, err);
    const outcome: CheckOutcome = abort.signal.aborted
      ? { allow: false, outcome: "cancelled", result: null }
      : { allow: false, outcome: "error", reason: "Something went wrong on the server.", result: null };
    return { decided: input.decide(outcome), recorded: Promise.resolve() };
  }

  const clock = subagentClock(streamId, info);
  const producer = mirrorProgress(own, input.producer, conversationId, streamId, clock.hooks);
  own.emit({
    kind: "message.start",
    message_id: promptId,
    author_type: "user",
    parent_id: null,
    lamport: startedAt,
    text: promptText,
    author_user_id: null,
  });
  own.emit({ kind: "message.end", message_id: promptId, status: "complete" });
  announceNewRun(conversationId, streamId);
  input.producer.emit({
    kind: "subagent.started",
    role: "check",
    message_id: messageId,
    call_id: subject.callId,
    conversation_id: conversationId,
    stream_id: streamId,
    description: label,
    model: target.model,
    ...(target.effort ? { effort: target.effort } : {}),
    started_at: startedAt,
  });
  input.onOpen(conversationId);

  type Finished = CheckRun<T>;
  const finish = (outcome: CheckOutcome): Finished => ({ decided: input.decide(outcome), recorded: record(outcome) });

  const replies: CheckReply[] = [];
  const ask = async (messages: ChatMessage[], parentId: string): Promise<{ outcome: CheckOutcome; reply: CheckReply }> => {
    const n = replies.length + 1;
    // After the message it answers: the prompt, or the second asking.
    const reply: CheckReply = { id: uuid(), parentId, lamport: startedAt + 2 * n - 1, text: "", thinking: "", result: null };
    replies.push(reply);
    producer.emit({ kind: "iteration", n });
    own.emit({
      kind: "message.start",
      message_id: reply.id,
      author_type: "assistant",
      parent_id: parentId,
      lamport: reply.lamport,
      model: target.model,
      started_at: Date.now(),
    });
    const promptChars = messages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : 0), 0);
    const outcome = await runPermissionCheck({
      model: target.model,
      userId: subject.userId,
      messages,
      thinking: target.thinking,
      maxTokens: checkMaxTokens(target.limits, promptChars),
      signal: abort.signal,
      onText: (text) => {
        reply.text += text;
        own.emit({ kind: "text.delta", message_id: reply.id, text });
      },
      onThinking: (text) => {
        reply.thinking += text;
        own.emit({ kind: "thinking.delta", message_id: reply.id, text });
      },
    });
    reply.result = outcome.result;
    return { outcome, reply };
  };
  const endReply = (reply: CheckReply, status: "complete" | "cancelled" | "error", error?: string) => {
    const usage = reply.result ? usageOf(reply.result) : undefined;
    if (usage) producer.emit({ kind: "message.usage", message_id: reply.id, usage });
    own.emit({ kind: "message.end", message_id: reply.id, status, ...(usage ? { usage } : {}), ...(error ? { error } : {}) });
  };
  const againLamport = startedAt + 2;
  const send = async (): Promise<Finished> => {
    const first = await ask(input.prompt, promptId);
    if (!canAskAgain(first.outcome)) return finish(first.outcome);
    // Stopped as its reply ended: there is nobody to ask again for.
    if (abort.signal.aborted) return finish({ allow: false, outcome: "cancelled", result: first.outcome.result });
    endReply(first.reply, "complete");
    own.emit({
      kind: "message.start",
      message_id: againId,
      author_type: "user",
      parent_id: first.reply.id,
      lamport: againLamport,
      text: ASK_AGAIN,
      author_user_id: null,
    });
    own.emit({ kind: "message.end", message_id: againId, status: "complete" });
    const second = await ask(askAgainMessages(input.prompt), againId);
    return finish(secondOutcome(first.reply, second.outcome, second.reply.text));
  };

  const record = async (outcome: CheckOutcome): Promise<void> => {
    input.signal.removeEventListener("abort", onAbort);
    const failed = !outcome.allow && (outcome.outcome === "error" || outcome.outcome === "unparseable");
    const status: Exclude<SubAgentStatus, "running"> =
      !outcome.allow && outcome.outcome === "cancelled" ? "cancelled" : failed ? "error" : "complete";
    // May quote the model or its backend.
    const error = failed && outcome.reason ? jsonbSafe(outcome.reason) : undefined;
    const last = replies.at(-1);
    if (last) {
      // An answer that could not be read is still a finished reply: it is the
      // check that failed, and its card says so.
      const ended = status === "error" && last.result ? "complete" : status;
      const failure = ended === "error" && error ? { error } : {};
      endReply(last, ended, failure.error);
      const row = (reply: CheckReply) => ({
        id: reply.id,
        conversationId,
        parentId: reply.parentId,
        authorType: "assistant" as const,
        origin: "server" as const,
        model: target.model,
        lamport: reply.lamport,
        content: jsonbSafe(replyBlocks(reply)),
        createdAt: new Date(),
      });
      const [first] = replies;
      await db
        .insert(messages)
        .values([
          // Asked again: the first reply was finished, whatever the second did.
          ...(last !== first
            ? [
                { ...row(first), status: "complete" as const },
                {
                  id: againId,
                  conversationId,
                  parentId: first.id,
                  authorType: "user" as const,
                  authorUserId: null,
                  origin: "server" as const,
                  lamport: againLamport,
                  content: [{ kind: "text", text: ASK_AGAIN }] satisfies ContentBlock[],
                  status: "complete" as const,
                  createdAt: new Date(),
                },
              ]
            : []),
          { ...row(last), status: ended, ...failure },
        ])
        .catch((err: unknown) => {
          console.warn(`could not store a permission check's reply: ${(err as Error).message}`);
        });
    }
    // Real tokens, so recorded, one row a request; never mistaken for a turn
    // (`purpose`).
    const spent = replies.flatMap(({ result }) =>
      result
        ? [
            usageRecordValues({
              userId: subject.userId,
              conversationId,
              messageId: null,
              runId: streamId,
              model: target.model,
              result,
              purpose: "permission_check",
            }),
          ]
        : [],
    );
    if (spent.length > 0) {
      await db
        .insert(usageRecords)
        .values(spent)
        .catch((err: unknown) => {
          console.warn(`could not record a permission check's usage: ${(err as Error).message}`);
        });
    }
    await markSubagentEnded(conversationId, info, status, error).catch((err: unknown) => {
      console.warn(`could not record how a permission check ended: ${(err as Error).message}`);
    });
    clock.forget();
    unregisterRun(streamId);
    await own.end(status, error ? { error } : {}).catch(() => undefined);
    input.producer.emit({
      kind: "subagent.ended",
      conversation_id: conversationId,
      status,
      ended_at: Date.now(),
      ...(error ? { error } : {}),
    });
  };

  if (target.model === input.runModel) return send();
  return input.slot.yieldWhile(async (working) => {
    const slot = await acquireRunSlot({
      signal: abort.signal,
      onQueued: (position) => { producer.emit({ kind: "run.queued", position }); },
      providerId: target.providerId,
      model: target.model,
    }).catch((err: unknown) => {
      console.warn(`a permission check could not queue for its model: ${(err as Error).message}`);
      return null;
    });
    if (!slot) {
      return finish(
        abort.signal.aborted
          ? { allow: false, outcome: "cancelled", result: null }
          : { allow: false, outcome: "error", reason: "It could not get a turn on its model.", result: null },
      );
    }
    try {
      // A model at work for this run, wherever it is: only the queue is a wait.
      return await working(send);
    } finally {
      slot.release();
    }
  });
}

/** The thread's message a check is filed under, which is what a rewind of the
 * thread removes it by. A sub-agent's own messages are not the thread's: its
 * check goes with the message that started the sub-agent. */
async function threadMessageId(subject: CheckSubject): Promise<string> {
  if (subject.convId === subject.threadConvId) return subject.assistantMsgId;
  const child = await db.query.conversations.findFirst({
    where: eq(conversations.id, subject.convId),
    columns: { parentMessageId: true },
  });
  return child?.parentMessageId ?? subject.assistantMsgId;
}
