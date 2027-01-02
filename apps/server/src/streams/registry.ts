import type { DeviceAnswer, PermissionMode, RunActivity, RunLimits } from "@loxaic/types";
import { announceRunActivity } from "./watchers.ts";

/**
 * Process-local registry of in-flight runs. This is deliberately NOT the
 * durable record of "what's active" (that's StreamLog meta, which survives
 * restart in Redis mode) — it only holds the things that can't be durable by
 * nature: the AbortController driving this process's inference request, and
 * pending approval resolvers for this process's tool loop.
 */
/**
 * Settles a pending approval. `answer` says who answered and whether they
 * asked for the tool to stop asking ("Allow always"); the engine decides
 * whether that person may grant it.
 */
export type ApprovalResolver = (approved: boolean, answer?: { userId: string; always: boolean }) => void;

/** Settles a waiting device request (`get_location`) with the sender's
 * device's answer. */
export type DeviceRequestResolver = (answer: DeviceAnswer) => void;

/** What a person can do about a call auto mode's permission check is judging,
 * or has sent to them without a verdict. */
export interface RunCheck {
  /** Decides the call. Absent once the check is over: the approval takes the
   * answer then. */
  answer?: (approved: boolean, by?: { userId: string }) => void;
  /** Checks the call again. */
  retry: () => void;
}

export interface RunHandle {
  streamId: string;
  conversationId: string;
  userId: string;
  abort: AbortController;
  /** The model reference the run is using, so a context-stage switch can say
   * how many conversations are replying on a model right now. Absent on runs
   * that name none. */
  model?: string;
  /** call_id -> resolver. Approvals are run-scoped, not connection-scoped: a
   * different device/socket than the one that started the run can approve. */
  approvals: Map<string, ApprovalResolver>;
  /** call_id -> its permission check. Apart from `approvals`, which say the run
   * waits on a person: during a check it does not. Written only by
   * `setRunCheck` and `clearRunCheck`. */
  checks?: Map<string, RunCheck>;
  /** call_id -> a request waiting on the sender's device (`get_location`).
   * `ask`: the device is asking the person, which makes the run wait on a
   * person as an approval does. Written only by `setRunDeviceRequest` and
   * `clearRunDeviceRequest`. */
  deviceRequests?: Map<string, { ask: boolean; resolve: DeviceRequestResolver }>;
  /** A sub-agent's run names the conversation that spawned it, so a question
   * about "other conversations" can tell a thread's own children from them. */
  parentConversationId?: string;
  /**
   * Place in the inference queue while the run is waiting for a slot, null
   * once it has one. Kept here as well as in the stream log because the log's
   * `run.queued` reaches only a socket following that run, and the thread list
   * needs the same fact about runs nobody is following (#282).
   *
   * Written only by `setRunQueuePosition` / `clearRunQueuePosition`, which are
   * what make the announcement below exact.
   */
  queuePosition?: number | null;
  /** Internal bookkeeping for the announcement below: what this run's
   * conversation was last told about — the activity and, while queued, the
   * place in line. Nothing outside this module reads or writes it. */
  announcedActivity?: string;
  /**
   * The run's permission mode now (#311): what it was sent in, until someone
   * switches it between Manual and Auto mid-run. The tool loop reads it for
   * every call. Absent on runs that call no tools of their own (compaction,
   * a context stage, a rewind's claim). Written only by `setRunMode`.
   */
  mode?: PermissionMode;
  /** Writes the change into the run's log, so every device following it
   * hears. Set by `startModeLog` the moment the run's producer opens. */
  emitMode?: (mode: PermissionMode) => void;
  /** The approvals waiting in this run, each told to decide its call again
   * when the mode changes. Through `onRunModeChange` only. */
  modeListeners?: Set<() => void>;
  /**
   * What its conversation's owner has switched off, as it stands now. The
   * progress review reads it each time one is due. Absent until the loop has
   * read the conversation, and meaning everything on. Written only by
   * `seedRunLimits` and `setRunLimits`.
   */
  limits?: RunLimits;
  /** Told when those change, by `setRunLimits`. Through `onRunLimitsChange` only. */
  limitsListeners?: Set<() => void>;
}

/**
 * The mode a live run moves to when someone picks `requested`, or null when
 * it stays as it is (#311).
 *
 * Only Manual and Auto trade places mid-run. Planning differs from both in
 * its system prompt, its tools (no writes, plus the plan and questions tools)
 * and the nudge to hand over, and those are fixed for the run so that every
 * request extends the prompt the backend has cached. Planning, in or out,
 * applies from the next message, which is built for it.
 */
export function liveModeAfter(current: PermissionMode | undefined, requested: PermissionMode): PermissionMode | null {
  if (current === undefined || current === requested) return null;
  if (current === "planning" || requested === "planning") return null;
  return requested;
}

/**
 * Switch a live run's mode, when `liveModeAfter` allows it: say so in its log,
 * then have every approval it is waiting on decide its call again. Returns
 * whether the mode changed. In that order, so a device that clears its prompt
 * on hearing the new mode is never behind a fresh prompt for the same call.
 */
export function setRunMode(handle: RunHandle, requested: PermissionMode): boolean {
  const next = liveModeAfter(handle.mode, requested);
  if (next === null) return false;
  handle.mode = next;
  handle.emitMode?.(next);
  for (const listener of [...(handle.modeListeners ?? [])]) listener();
  return true;
}

/**
 * Put the run's mode in its log now, and every switch from here on (#311).
 * Called by whatever opens the run's producer, so a switch made before the
 * tool loop starts is in the log too. A run with no mode (chat, compaction)
 * logs none.
 */
export function startModeLog(handle: RunHandle, emit: (mode: PermissionMode) => void): void {
  if (handle.mode === undefined) return;
  handle.emitMode = emit;
  emit(handle.mode);
}

/** Be told when the run's mode changes; returns the way to stop. */
export function onRunModeChange(handle: RunHandle, listener: () => void): () => void {
  handle.modeListeners ??= new Set();
  handle.modeListeners.add(listener);
  return () => { handle.modeListeners?.delete(listener); };
}

/**
 * The limits a run starts with, read from its conversation. A no-op once it has
 * any: a switch flipped between that read and this write is the newer of the two.
 */
export function seedRunLimits(handle: RunHandle, limits: RunLimits): void {
  handle.limits ??= limits;
}

/** Change a live run's switches. */
export function setRunLimits(handle: RunHandle, limits: RunLimits): void {
  handle.limits = limits;
  for (const listener of [...(handle.limitsListeners ?? [])]) listener();
}

/** Be told when one of the run's switches changes; returns the way to stop. */
export function onRunLimitsChange(handle: RunHandle, listener: () => void): () => void {
  handle.limitsListeners ??= new Set();
  handle.limitsListeners.add(listener);
  return () => { handle.limitsListeners?.delete(listener); };
}

/**
 * What this run is doing, in the words a thread-list row says (#282).
 *
 * The order is `runLevelFromSnapshot`'s (apps/mobile/lib/agentRunState.ts),
 * and for the same reason: a run parked on an approval has handed its slot
 * back and may well be queuing to get it again, so it can carry a queue
 * position and a question at once — and the question is the thing a person can
 * act on.
 */
export function runActivityOf(handle: RunHandle): RunActivity {
  if (handle.approvals.size > 0) return "awaiting_approval";
  // A device answering on its own is the run still working; one asking its
  // person is the run waiting on them.
  for (const request of handle.deviceRequests?.values() ?? []) if (request.ask) return "awaiting_approval";
  if (handle.queuePosition !== null && handle.queuePosition !== undefined) return "queued";
  return "running";
}

/** The dedup key: the activity, plus the place in line while queued, so a run
 * moving from #3 to #2 says something and one merely re-asking the same
 * question says nothing. */
function activityKeyOf(handle: RunHandle): string {
  const activity = runActivityOf(handle);
  return activity === "queued" ? `queued:${String(handle.queuePosition ?? 0)}` : activity;
}

/**
 * Tell the watchers what this run is doing now, if that is not what they were
 * last told. Every mutation of a run's activity goes through one of the
 * functions below so this stays exact — a direct `run.approvals.set(...)`
 * would change the answer with nobody noticing.
 */
function announceActivity(handle: RunHandle): void {
  const key = activityKeyOf(handle);
  if (handle.announcedActivity === key) return;
  handle.announcedActivity = key;
  announceRunActivity(handle.conversationId);
}

/** Offer an approval for one tool call and say the run is waiting on a person. */
export function setRunApproval(handle: RunHandle, callId: string, resolver: ApprovalResolver): void {
  handle.approvals.set(callId, resolver);
  announceActivity(handle);
}

/** Withdraw it — answered, timed out, or stopped. Idempotent: a call that
 * never had one pending changes nothing, and a stray delete must not clear a
 * *later* call's prompt from the row. */
export function clearRunApproval(handle: RunHandle, callId: string): void {
  if (!handle.approvals.delete(callId)) return;
  announceActivity(handle);
}

/** Offer what a person can do about one call's permission check. It changes
 * nothing a thread list says: the run is still working. */
export function setRunCheck(handle: RunHandle, callId: string, check: RunCheck): void {
  (handle.checks ??= new Map()).set(callId, check);
}

export function clearRunCheck(handle: RunHandle, callId: string): void {
  handle.checks?.delete(callId);
}

/** Wait for the sender's device to answer one call. */
export function setRunDeviceRequest(
  handle: RunHandle,
  callId: string,
  request: { ask: boolean; resolve: DeviceRequestResolver },
): void {
  (handle.deviceRequests ??= new Map()).set(callId, request);
  announceActivity(handle);
}

/** Withdraw it — answered, timed out, or stopped. Idempotent, as
 * `clearRunApproval` is. */
export function clearRunDeviceRequest(handle: RunHandle, callId: string): void {
  if (!handle.deviceRequests?.delete(callId)) return;
  announceActivity(handle);
}

/** Record where a waiting run is in line. */
export function setRunQueuePosition(handle: RunHandle, position: number): void {
  handle.queuePosition = position;
  announceActivity(handle);
}

/** The run has its slot. A no-op on a run that never waited, which is the
 * common case — an immediately-admitted run must not announce twice. */
export function clearRunQueuePosition(handle: RunHandle): void {
  if (handle.queuePosition === null || handle.queuePosition === undefined) return;
  handle.queuePosition = null;
  announceActivity(handle);
}

const runsByStreamId = new Map<string, RunHandle>();
/** conversationId -> streamId — enforces one active run per conversation. */
const runByConversation = new Map<string, string>();

export function registerRun(handle: RunHandle): void {
  runsByStreamId.set(handle.streamId, handle);
  runByConversation.set(handle.conversationId, handle.streamId);
  announceActivity(handle);
}

/** Refused because the conversation already has a run (or a rewind) going. */
export class ConversationBusyError extends Error {
  readonly code = "conversation_busy";
  constructor(message = "A response is already in progress for this conversation") {
    super(message);
    this.name = "ConversationBusyError";
  }
}

/**
 * Takes the conversation's one run slot, or throws when something holds it.
 *
 * Synchronous on purpose: the check and the claim have to be one step. With
 * an await between them, two requests arriving together each pass the check
 * and `registerRun` silently overwrites the first — a send and a rewind could
 * then both proceed, the send writing into the very suffix the rewind is
 * removing. Every starter claims this way before its first await that matters.
 */
export function claimConversation(handle: RunHandle): void {
  if (runByConversation.has(handle.conversationId)) throw new ConversationBusyError();
  registerRun(handle);
}

export function unregisterRun(streamId: string): void {
  const handle = runsByStreamId.get(streamId);
  if (!handle) return;
  runsByStreamId.delete(streamId);
  if (runByConversation.get(handle.conversationId) === streamId) {
    runByConversation.delete(handle.conversationId);
    const waiters = runEndWaiters.get(handle.conversationId);
    if (waiters) {
      runEndWaiters.delete(handle.conversationId);
      for (const resolve of waiters) resolve(true);
    }
    // The conversation is idle now — say so. Inside this branch, so only the
    // run holding the conversation announces: a stale unregister of a
    // superseded stream must not announce the *new* run's conversation idle.
    announceRunActivity(handle.conversationId);
  }
}

/** conversationId -> resolvers waiting for its run to finish. */
const runEndWaiters = new Map<string, ((ended: boolean) => void)[]>();

/**
 * Resolves once no run holds `conversationId` — true if it ended, false if
 * `timeoutMs` elapsed first.
 *
 * Deleting a conversation aborts its run and then has to wait for the loop to
 * actually unwind before it can claim the work is gone: an aborting run is
 * still writing (a stopped tool result, a cancelled assistant row), and those
 * rows land *after* the delete transaction commits. Polling would do, but an
 * abort is an event the registry already observes, and the wait is on the
 * cleanup path of a user action — a 250 ms poll would add a quarter-second to
 * every delete for nothing.
 *
 * Bounded, because the waiter is not the only thing that can go wrong: a run
 * wedged inside a tool call never reaches `unregisterRun`, and the caller
 * still has cleanup to do. Resolving false is a fact the caller logs, not an
 * error — the second purge pass is what makes the wait an optimisation rather
 * than a correctness requirement.
 */
export function waitForRunEnd(conversationId: string, timeoutMs: number): Promise<boolean> {
  if (!runByConversation.has(conversationId)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ended: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ended);
    };
    const timer = setTimeout(() => {
      const waiters = runEndWaiters.get(conversationId);
      if (waiters) {
        const next = waiters.filter((w) => w !== done);
        if (next.length === 0) runEndWaiters.delete(conversationId);
        else runEndWaiters.set(conversationId, next);
      }
      done(false);
    }, timeoutMs);
    // Never hold the process open for a wait whose whole purpose is cleanup.
    timer.unref();
    const existing = runEndWaiters.get(conversationId);
    if (existing) existing.push(done);
    else runEndWaiters.set(conversationId, [done]);
  });
}

/** Runs in flight on `model`, other than `exceptConversationId`'s own and
 * its sub-agents' — a thread's children are part of it, not other people. */
export function runsUsingModel(model: string, exceptConversationId?: string): RunHandle[] {
  return [...runsByStreamId.values()].filter(
    (r) =>
      r.model === model &&
      r.conversationId !== exceptConversationId &&
      (exceptConversationId === undefined || r.parentConversationId !== exceptConversationId),
  );
}

export function getRun(streamId: string): RunHandle | undefined {
  return runsByStreamId.get(streamId);
}

export function getRunByConversation(conversationId: string): RunHandle | undefined {
  const streamId = runByConversation.get(conversationId);
  return streamId ? runsByStreamId.get(streamId) : undefined;
}

/**
 * The runs in flight among `conversationIds` (#282), for the thread list's
 * watch to answer with. A plain scan: the registry holds one entry per live
 * run on this process — tens, not thousands — and building a second index
 * over it would be another thing to keep in step with the first.
 */
export function listBusyRuns(conversationIds: Iterable<string>): RunHandle[] {
  const wanted = new Set(conversationIds);
  const out: RunHandle[] = [];
  for (const handle of runsByStreamId.values()) {
    if (wanted.has(handle.conversationId)) out.push(handle);
  }
  return out;
}

/** The sub-agents running under `conversationId`'s run, which share its mode. */
export function listChildRuns(conversationId: string): RunHandle[] {
  return [...runsByStreamId.values()].filter((r) => r.parentConversationId === conversationId);
}

export function isConversationBusy(conversationId: string): boolean {
  return runByConversation.has(conversationId);
}

/**
 * Every run in which `callId` can be answered: an approval is pending, or its
 * permission check is still working.
 *
 * Approve/deny carry only a call_id, so this locates; it does **not**
 * authorize — callers check the caller's role on each `conversationId` (see
 * ws/chat.ts's `mayActOnRun`) and act on the one that passes.
 *
 * Plural, deliberately. `call_id` is *model*-supplied and only unique within
 * one response: chat templates routinely emit `call_0`, `call_1`, and the
 * local fallback is `call_<index>_<ms>`, which two runs starting in the same
 * millisecond share. Returning the first match let an approval land on a
 * different run that happened to hold the same id — and, across two users,
 * silently swallow the legitimate one. Handing back all candidates lets the
 * caller pick the run they are actually allowed to answer for.
 *
 * Questions only, never a call still under its permission check: nobody was
 * asked about that one, so an answer has to name its run to mean it.
 */
export function findRunsByApprovalCallId(callId: string): RunHandle[] {
  const out: RunHandle[] = [];
  for (const handle of runsByStreamId.values()) {
    if (handle.approvals.has(callId)) out.push(handle);
  }
  return out;
}

/** Whether an Allow or Deny for `callId` that names this run would reach
 * something here: its question, or its check. */
export function canAnswerCall(handle: RunHandle, callId: string): boolean {
  return handle.approvals.has(callId) || handle.checks?.get(callId)?.answer !== undefined;
}
