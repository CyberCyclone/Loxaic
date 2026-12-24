import type { PermissionMode, ReviewMode, StreamEventKind, StreamSnapshot } from '@loxaic/api-client';
import { toCheckingCall, toPendingApproval, type CheckingCall, type PendingApproval } from './pendingWaits';

/**
 * `queued` means the run exists and is waiting for an inference slot —
 * distinct from `running`, because nothing is happening yet and the user is
 * owed the reason.
 *
 * `stopping` is client-side only: the server has no such status, and the run
 * really is still running until its stream ends. It exists because pressing
 * Stop used to change nothing on screen — the run kept saying "Running" until
 * it actually wound up, which for a run mid-tool-call is not instant — so the
 * button read as broken (#113). This is the acknowledgement, not a claim that
 * anything has stopped yet.
 */
export type RunState =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'stopping'
  | 'done'
  | 'error';

/**
 * Where one agent conversation's run is: what it is doing, what it is asking,
 * how far it has got. Kept per conversation, never as one value for "the
 * thread on screen".
 *
 * It used to be flat hook state, cleared on every thread switch and written
 * only by events for the thread on screen. A run that asked for an MCP tool's
 * approval while its thread was open, then had its thread switched away from
 * and back to, came back with no prompt and a "Done" pill — while the run sat
 * parked on the server waiting for an answer nobody could give. Nothing
 * brought it back: the socket had already subscribed to that conversation, so
 * reopening it asked for no snapshot. Seen on the beta.
 */
export interface AgentRunLevel {
  runState: RunState;
  pendingApproval: PendingApproval | null;
  /** A progress review of this run is under way, and how (beside it, or with
   * the run paused for it); null when none is. */
  reviewing: ReviewMode | null;
  /** The step the run is on. No limit: an older server also sent one, which
   * nothing reads now. */
  iteration: { n: number } | null;
  queuePosition: number | null;
  /** The live run's permission mode, as the server says it is (#311), or
   * null with no run going or from an older server. Never the selector's. */
  runMode: PermissionMode | null;
  /** The call auto mode's permission check is judging, between its
   * `check.start` and `check.end`; null otherwise and from an older server. */
  checking: CheckingCall | null;
}

/** The check a snapshot says is under way — only an active run's. */
export function checkingFromSnapshot(
  snapshot: StreamSnapshot,
  status: 'active' | 'complete' | 'error' | 'cancelled',
  streamId: string,
): CheckingCall | null {
  if (status !== 'active' || !snapshot.checking) return null;
  return toCheckingCall(snapshot.checking, streamId);
}

/** One live event's effect on the check under way. Returns `prev` when unchanged. */
export function checkingAfterEvent(prev: CheckingCall | null, event: StreamEventKind, streamId: string): CheckingCall | null {
  if (event.kind === 'check.start') {
    const next = toCheckingCall(event, streamId);
    // Said again for the same check once it can be opened: an answer already
    // on its way is still on its way.
    return prev?.callId === next.callId && prev.streamId === streamId && prev.answeringAt !== undefined
      ? { ...next, answeringAt: prev.answeringAt }
      : next;
  }
  if ((event.kind === 'check.end' || event.kind === 'tool.result') && prev?.callId === event.call_id) return null;
  return prev;
}

export const IDLE_RUN: AgentRunLevel = Object.freeze({
  runState: 'done',
  pendingApproval: null,
  reviewing: null,
  iteration: null,
  queuePosition: null,
  runMode: null,
  checking: null,
});

export type RunLevels = Partial<Record<string, AgentRunLevel>>;

/**
 * The answers on their way, one entry per thread, as a string: the timer that
 * waits for their confirmation is set again only when one is sent or settled,
 * not on every streamed event that gives `levels` a new identity.
 */
export function answeringKeyOf(levels: RunLevels): string {
  const out: string[] = [];
  for (const [convId, level] of Object.entries(levels)) {
    for (const wait of [level?.pendingApproval, level?.checking]) {
      if (wait?.answeringAt === undefined) continue;
      out.push(`${convId}:${wait.streamId ?? ''}:${wait.callId}:${String(wait.answeringAt)}`);
    }
  }
  return out.sort().join('|');
}

/** A conversation's run, or the idle state when nothing has been heard. */
export function runLevelOf(levels: RunLevels, convId: string | null | undefined): AgentRunLevel {
  return (convId ? levels[convId] : undefined) ?? IDLE_RUN;
}

/** `levels` with one conversation's run replaced; the same object when nothing changed. */
export function withRunLevel(
  levels: RunLevels,
  convId: string,
  update: (prev: AgentRunLevel) => AgentRunLevel,
): RunLevels {
  const prev = runLevelOf(levels, convId);
  const next = update(prev);
  return next === prev ? levels : { ...levels, [convId]: next };
}

/**
 * `prev` with everything a person could answer passed through `update`: the
 * approval, and the call under the permission check. `prev` itself when
 * neither changes.
 */
export function withRunWaits(
  prev: AgentRunLevel,
  update: <T extends PendingApproval | CheckingCall>(wait: T) => T | null,
): AgentRunLevel {
  const pendingApproval = prev.pendingApproval && update(prev.pendingApproval);
  const checking = prev.checking && update(prev.checking);
  return pendingApproval === prev.pendingApproval && checking === prev.checking ? prev : { ...prev, pendingApproval, checking };
}

/** `levels` without one conversation (deleted, say). */
export function withoutRunLevel(levels: RunLevels, convId: string): RunLevels {
  if (!(convId in levels)) return levels;
  return Object.fromEntries(Object.entries(levels).filter(([key]) => key !== convId));
}

/**
 * A run's state as a snapshot describes it. `serverNow` is passed through as
 * it arrived, never defaulted to `now`: absent, `localDeadline` re-bases the
 * wait as if it had just started, which only errs long. Substituting `now`
 * would instead read the server's `expires_at` straight off this device's
 * clock, skew and all.
 */
export function runLevelFromSnapshot(
  snapshot: StreamSnapshot,
  status: 'active' | 'complete' | 'error' | 'cancelled',
  streamId: string,
  now: number,
  serverNow?: number,
): AgentRunLevel {
  let runState: RunState;
  if (status === 'active') {
    // Order matters: a snapshot can carry both a queue position and a pending
    // approval (a run that yielded its slot to ask, then had to queue to get
    // it back). The approval is what the user can act on, so it wins.
    if (snapshot.pending_approval) runState = 'awaiting_approval';
    else if (snapshot.queued) runState = 'queued';
    else runState = 'running';
  } else runState = status === 'error' ? 'error' : 'done';
  return {
    runState,
    iteration: snapshot.iteration ? { n: snapshot.iteration.n } : null,
    // Only an active run can be waiting on anyone. The server strips a
    // finished run's question from its snapshot (delivery.ts), but the bar
    // renders on a prompt's presence alone, and every conversation's snapshot
    // is kept now — not only the one on screen — so a finished run must not
    // bring buttons that can do nothing back on a switch.
    pendingApproval: status === 'active' && snapshot.pending_approval
      ? toPendingApproval(snapshot.pending_approval, now, serverNow, streamId) : null,
    reviewing: status === 'active' ? (snapshot.reviewing?.mode ?? null) : null,
    queuePosition: snapshot.queued?.position ?? null,
    runMode: status === 'active' ? (snapshot.mode ?? null) : null,
    checking: checkingFromSnapshot(snapshot, status, streamId),
  };
}

/** One live event on a conversation's run. Returns `prev` when it changes nothing. */
export function runLevelAfterEvent(
  prev: AgentRunLevel,
  event: StreamEventKind,
  streamId: string,
  now: number,
): AgentRunLevel {
  let next = prev;
  // Anything that is not itself a queue update means the run is past the
  // queue: a compaction run never emits `iteration`, and an agent run
  // re-queued after an approval emits its tool results before its next one —
  // both left "Queued · #N" on screen with the response streaming underneath.
  // A mode switch can land while the run waits in line, and says nothing about it.
  if (event.kind !== 'run.queued' && event.kind !== 'run.mode' && (next.queuePosition !== null || next.runState === 'queued')) {
    next = { ...next, queuePosition: null, runState: next.runState === 'queued' ? 'running' : next.runState };
  }
  const checking = checkingAfterEvent(next.checking, event, streamId);
  if (checking !== next.checking) next = { ...next, checking };
  switch (event.kind) {
    case 'run.queued':
      return { ...next, runState: 'queued', queuePosition: event.position };
    case 'run.mode':
      // A switch has the waiting call decided again on the server: the
      // question goes, and comes back in the new mode if it still needs a
      // person. The first one, as the run starts, has nothing to withdraw.
      if (next.runMode === event.mode) return next;
      if (next.runMode === null) return { ...next, runMode: event.mode };
      return {
        ...next,
        runMode: event.mode,
        pendingApproval: null,
        runState: next.runState === 'awaiting_approval' ? 'running' : next.runState,
      };
    case 'iteration':
      return { ...next, runState: 'running', iteration: { n: event.n } };
    case 'approval.request':
      return { ...next, runState: 'awaiting_approval', pendingApproval: toPendingApproval(event, now, undefined, streamId) };
    case 'check.start':
      // Checked again: someone asked for a retry, so the question is
      // withdrawn until the new check has its say.
      if (next.pendingApproval?.callId !== event.call_id) return next;
      return { ...next, runState: 'running', pendingApproval: null };
    case 'approval.resolved':
      // Answered, here or on another device: the buttons go now, though the
      // command it allowed may take minutes to give its result.
      if (next.pendingApproval?.callId !== event.call_id) return next;
      return { ...next, runState: 'running', pendingApproval: null };
    case 'tool.result':
      return {
        ...next,
        runState: 'running',
        pendingApproval: next.pendingApproval?.callId === event.call_id ? null : next.pendingApproval,
      };
    case 'run.review.start':
      return next.reviewing === event.mode ? next : { ...next, reviewing: event.mode };
    case 'run.review.end':
      return next.reviewing === null ? next : { ...next, reviewing: null };
    default:
      return next;
  }
}

/** The run's stream ended. */
export function runLevelAfterEnd(prev: AgentRunLevel, status: string): AgentRunLevel {
  return {
    ...prev,
    runState: status === 'error' ? 'error' : 'done',
    iteration: null,
    queuePosition: null,
    pendingApproval: null,
    reviewing: null,
    runMode: null,
    checking: null,
  };
}

/**
 * A rewind or retry removed runs. A prompt from a removed run goes; the live
 * counters go only when the run being followed is a removed one
 * (`clearsLiveRun`, from `rewindClearsLiveRun`) — a retry's new run can
 * already be the one on screen.
 *
 * The state goes with the prompt. A run left `awaiting_approval` with no
 * approval kept Stop and refused a send, and Stop then found no stream (the
 * rewind cleared it) and said to reload. Switching threads used to reset
 * `runState`, which hid this; with state kept per conversation nothing did.
 * When the followed run was removed, nothing of it is running any more:
 * `done`. When a retry's run is the one followed, an approval from a removed
 * run was never that run's question, so it is `running`.
 */
export function runLevelAfterRewind(
  prev: AgentRunLevel,
  removedStreams: ReadonlySet<string>,
  clearsLiveRun: boolean,
): AgentRunLevel {
  // A prompt that names its run goes when that run went. One that does not
  // (from before `streamId`) can only be the followed run's.
  const removed = (streamId: string | undefined) =>
    streamId ? removedStreams.has(streamId) : clearsLiveRun;
  const pendingApproval = prev.pendingApproval && removed(prev.pendingApproval.streamId) ? null : prev.pendingApproval;
  const dropped = pendingApproval !== prev.pendingApproval;
  if (!dropped && !clearsLiveRun) return prev;
  let runState = prev.runState;
  if (pendingApproval) runState = 'awaiting_approval';
  else if (clearsLiveRun) runState = prev.runState === 'error' ? 'error' : 'done';
  else if (prev.runState === 'awaiting_approval') runState = 'running';
  return {
    ...prev,
    runState,
    pendingApproval,
    ...(clearsLiveRun ? { iteration: null, queuePosition: null, reviewing: null, checking: null } : {}),
  };
}

/**
 * A new conversation's placeholder id became its real one (`turn.started`).
 * Whatever was recorded under the placeholder moves, unless the real id has
 * already been heard from — its own events are newer.
 */
export function withPromotedRunLevel(levels: RunLevels, localId: string, realId: string): RunLevels {
  const local = levels[localId];
  if (!local || localId === realId) return levels;
  const rest = withoutRunLevel(levels, localId);
  return realId in levels ? rest : { ...rest, [realId]: local };
}
