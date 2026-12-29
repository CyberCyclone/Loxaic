import type {
  PermissionCheckNote,
  PermissionChecking,
  PermissionMode,
  StreamEventKind,
  TimeoutBasis,
  WaitDeadlineFields,
} from '@loxaic/api-client';

/**
 * When a parked run stops waiting for an approval, on *this device's* clock.
 *
 * The server stamps `expires_at` on its own clock. A phone a minute fast would
 * show a minute too few if it counted down to that directly, so the deadline
 * is converted once, on receipt: a live event is taken as just emitted (its
 * `timeout_ms` from now — off only by delivery latency), and a snapshot is
 * corrected by the `server_now` its `stream.sync` carries.
 */
export interface WaitDeadline {
  /** Local epoch ms at which the wait ends. */
  deadlineAt: number;
  timeoutMs: number;
  basis?: TimeoutBasis;
}

export interface PendingApproval {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
  deadline?: WaitDeadline;
  /** The asking run's mode, and the one user whose "Allow always" the server
   * records. Both absent from a server that predates them. */
  mode?: PermissionMode;
  granterUserId?: string;
  /** For `bash`: the command rules "Allow always" records, proposed by the
   * server. Absent or empty: no rule says exactly this, and "Allow always" is
   * not offered for it. */
  rules?: string[];
  /** Why an auto-mode command is asking (the permission check's answer). */
  check?: PermissionCheckNote;
  /** For `bash`: why the command rules ask, when the mode alone is not why. */
  askReason?: string;
  /** The run that asked. The answer has to name it — see `approvalStreamId`. */
  streamId?: string;
  /** Local epoch ms this device sent an answer at, until the server says it
   * landed. Client-only: never from the wire. */
  answeringAt?: number;
}

/**
 * A call auto mode's permission check is judging. A person can answer it
 * while the check works, exactly as they answer an approval, so it carries
 * what an answer needs and is confirmed the same way.
 */
export interface CheckingCall {
  callId: string;
  tool: string;
  /** The run that made the call, which an answer has to name. */
  streamId: string;
  /** Absent from an older server, which takes no answer during a check. */
  args?: Record<string, unknown>;
  mode?: PermissionMode;
  granterUserId?: string;
  /** The check's own conversation, once it can be opened. */
  conversationId?: string;
  model?: string;
  effort?: string;
  /** As `PendingApproval.answeringAt`. */
  answeringAt?: number;
}

export function toCheckingCall(src: PermissionChecking, streamId: string): CheckingCall {
  return {
    callId: src.call_id,
    tool: src.tool,
    streamId,
    ...(src.args ? { args: src.args } : {}),
    ...(src.mode ? { mode: src.mode } : {}),
    ...(src.granter_user_id ? { granterUserId: src.granter_user_id } : {}),
    ...(src.conversation_id ? { conversationId: src.conversation_id } : {}),
    ...(src.model ? { model: src.model } : {}),
    ...(src.effort ? { effort: src.effort } : {}),
  };
}

/** Anything a person's answer can be on its way for. */
export interface Answerable {
  callId: string;
  streamId?: string;
  answeringAt?: number;
}

/** `serverNow` present means "from a snapshot"; absent means "live, just now". */
export function localDeadline(src: WaitDeadlineFields, now: number, serverNow?: number): WaitDeadline | undefined {
  if (src.timeout_ms == null) return undefined;
  const deadlineAt =
    serverNow != null && src.expires_at != null ? now + (src.expires_at - serverNow) : now + src.timeout_ms;
  return { deadlineAt, timeoutMs: src.timeout_ms, ...(src.timeout_basis ? { basis: src.timeout_basis } : {}) };
}

/**
 * Which question a prompt on screen is, as a React `key`. The permission bar
 * dismisses a phone's keyboard when it mounts, and a prop change is not a
 * mount: switching between two threads that are both waiting — or from a
 * sub-agent's approval to the run's own — kept the same
 * instance with new props, and a keyboard left up stayed over the new
 * question's buttons. A key per question remounts it. A resync of the same
 * question keeps the key, so it does not take the keyboard from someone
 * typing ahead each time the socket reconnects.
 */
export function approvalKey(pending: Answerable): string {
  return `${pending.streamId ?? ''}:${pending.callId}`;
}

export function toPendingApproval(
  src: WaitDeadlineFields & {
    call_id: string;
    tool: string;
    args: Record<string, unknown>;
    mode?: PermissionMode;
    granter_user_id?: string;
    rules?: string[];
    check?: PermissionCheckNote;
    ask_reason?: string;
  },
  now: number,
  serverNow?: number,
  streamId?: string,
): PendingApproval {
  const deadline = localDeadline(src, now, serverNow);
  return {
    callId: src.call_id,
    tool: src.tool,
    args: src.args,
    ...(deadline ? { deadline } : {}),
    ...(src.mode ? { mode: src.mode } : {}),
    ...(src.granter_user_id ? { granterUserId: src.granter_user_id } : {}),
    ...(src.rules && src.rules.length > 0 ? { rules: src.rules } : {}),
    ...(src.check ? { check: src.check } : {}),
    ...(src.ask_reason ? { askReason: src.ask_reason } : {}),
    ...(streamId ? { streamId } : {}),
  };
}

/**
 * The run an Allow or Deny is for.
 *
 * A call id is the model's and repeats (`call_0` every message), and an answer
 * that names no run is given to the first run holding that id that the person
 * may act on — any of their conversations', sub-agents included. So pressing
 * Allow on one thread could run a write waiting in another, one whose prompt
 * nobody had been shown, while the thread on screen stayed parked until its
 * timeout. The stream the prompt arrived on is the answer; the conversation's
 * tracked stream stands in for a prompt recorded without one. Undefined only
 * when neither is known, which sends the answer as an older client would.
 */
export function approvalStreamId(
  pending: Answerable | null | undefined,
  callId: string,
  trackedStreamId: string | undefined,
): string | undefined {
  if (pending?.callId === callId && pending.streamId) return pending.streamId;
  return trackedStreamId;
}

/**
 * How long an answer may go unconfirmed before the device stops trusting it.
 *
 * A sent answer is not a delivered one: on Android a socket that came back
 * from the background can say it is open while nothing reaches the server,
 * and the answer goes nowhere. The run then waits on a person who believes
 * they answered — and with the prompt cleared on send, nothing on screen said
 * so. Past this, the device asks for the run afresh.
 */
export const ANSWER_CONFIRM_MS = 10_000;

/**
 * The prompt once its answer is sent: still there, buttons held, until the
 * server says it was answered (`approval.resolved`, the call's `tool.result`,
 * or the run's end). Null in, null out; a different call is left alone.
 */
export function withAnswering<T extends Answerable>(pending: T | null | undefined, callId: string, now: number): T | null {
  if (!pending) return null;
  if (pending.callId !== callId) return pending;
  return { ...pending, answeringAt: now };
}

/** Whether this live event says the prompt has been answered or is over. A
 * new check of the same call is one: someone asked for a retry. */
export function settlesApproval(pending: PendingApproval | null | undefined, event: StreamEventKind): boolean {
  if (!pending) return false;
  return (
    (event.kind === 'approval.resolved' || event.kind === 'tool.result' || event.kind === 'check.start') &&
    event.call_id === pending.callId
  );
}

/**
 * The prompt a snapshot brings, against the one held. The same question
 * already answered here stays "answering": a resync is not an answer, and
 * offering the buttons again would invite a second one. Anything else is the
 * snapshot's word.
 */
export function pendingAfterSnapshot<T extends Answerable>(have: T | null | undefined, incoming: T | null): T | null {
  if (!incoming) return null;
  if (have?.answeringAt !== undefined && approvalKey(have) === approvalKey(incoming)) {
    return { ...incoming, answeringAt: have.answeringAt };
  }
  return incoming;
}

/** An answer sent long enough ago, with no word from the server, to ask again. */
export function answerOverdue(pending: Answerable | null | undefined, now: number): boolean {
  return pending?.answeringAt !== undefined && now - pending.answeringAt >= ANSWER_CONFIRM_MS;
}

/**
 * The prompt again with its buttons, when the answer is known not to have
 * landed (`approval.stale`, or overdue). The fresh snapshot asked for at the
 * same time then either confirms the prompt or removes it.
 */
export function withoutAnswering<T extends Answerable>(pending: T | null | undefined): T | null {
  if (!pending) return null;
  if (pending.answeringAt === undefined) return pending;
  const rest = { ...pending };
  delete rest.answeringAt;
  return rest;
}

/** Whether an `approval.stale` reply is about this prompt. */
export function staleFor(pending: Answerable | null | undefined, callId: string, streamId: string | undefined): boolean {
  if (pending?.callId !== callId) return false;
  return !streamId || !pending.streamId || pending.streamId === streamId;
}

/**
 * The server says the run waits on a person (`conversation.run` activity),
 * and this device has neither a prompt nor a location request to show for
 * it: something that should have arrived did not.
 */
export function approvalMissing(
  activity: string | undefined,
  pending: PendingApproval | null | undefined,
  deviceRequest: unknown,
): boolean {
  return activity === 'awaiting_approval' && !pending && !deviceRequest;
}

/**
 * `approvalMissing`, while the server's notice saying so has not yet had its
 * one fresh look. `spent` is the notice that look was spent on: a run that
 * does wait on a person brings its prompt with that look, so one that brings
 * none means the notice itself is out of date (a lost "running", a lost end)
 * and is not believed again. Notices are compared by identity, so the next
 * notice the server sends, even one saying the same, gets a look of its own.
 */
export function restoringApproval(
  notice: { activity: string } | undefined,
  spent: unknown,
  pending: PendingApproval | null | undefined,
  deviceRequest: unknown,
): boolean {
  return notice !== undefined && notice !== spent && approvalMissing(notice.activity, pending, deviceRequest);
}
