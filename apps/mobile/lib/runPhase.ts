import { SUBAGENT_TOOL_NAME } from '@loxaic/types';

/** What the thread's indicator can be asked to say about a run. */
export interface RunStatusInput {
  /** A run is going on this thread. */
  live: boolean;
  /** Stop was pressed and the run has not ended yet. */
  stopping?: boolean;
  /** The server can be reached. */
  reachable: boolean;
  queuePosition?: number | null;
  loadingModel?: boolean;
}

/**
 * The words of the typing indicator: what the run is doing while the thread
 * has nothing of its own to show for it (`typingIndicatorFor` decides when).
 * Every other state a run can be in already has a face — a reply being
 * written, a tool card (`liveToolStates`), a bar above the composer for what
 * a person can answer — and is not said again here. Undefined with no run.
 * What stops the run (a stop, a lost connection) comes first.
 */
export function runStatusText(input: RunStatusInput): string | undefined {
  if (!input.live) return undefined;
  if (input.stopping) return 'Stopping…';
  if (!input.reachable) return 'Reconnecting to the server…';
  if (input.queuePosition) return `Queued for the model · #${String(input.queuePosition)}`;
  if (input.loadingModel) return 'Loading the model…';
  return 'Reading the conversation…';
}

/**
 * What a tool call's card says while it has no result.
 *
 * `pending = !hasResult` could not tell a call waiting for a person from one
 * running, or from one that never will (its run ended first): each said
 * "No result yet". A run takes a message's calls one at a time, in order, so
 * of its unfinished calls only the first is under way; the rest are `queued`.
 */
export type ToolCardState = 'done' | 'checking' | 'awaiting' | 'running' | 'queued' | 'notRun';

/** The fields of a thread's messages this needs. */
export interface CardMessage {
  id?: string;
  role: string;
  tools?: { tool: string; callId?: string; hasResult?: true }[];
}

export interface LiveCallWaits {
  /** A run is going on this thread. */
  runLive: boolean;
  /** The server says the run waits on a person this device has no prompt for
   * yet (`restoring`): the run is going, but which call waits is not known. */
  restoring?: boolean;
  /** The run is in line for the model. It takes its place back before it
   * starts a call a person has just allowed, so no call is under way. */
  runQueued?: boolean;
  /** The call under auto mode's permission check, and the call waiting for a
   * person, by call id. */
  checkingCallId?: string | null;
  awaitingCallId?: string | null;
}

/** A card's key in `liveToolStates`: call ids repeat across messages. */
export function cardKey(messageId: string | undefined, callId: string | undefined): string {
  return `${messageId ?? ''}:${callId ?? ''}`;
}

/**
 * The state of every call in the current run that has no result yet, keyed
 * by `cardKey`. The current run is everything after the newest message the
 * person sent; a model's call ids repeat (`call_0` in every message), so a
 * wait names the newest unfinished call with its id, never an older one.
 * Calls with no result before that, or in a run that has ended, never will
 * have one: `notRun`.
 *
 * Of the current run's other unfinished calls, in call order: behind a wait,
 * or while the run itself is in line for the model, all are `queued`;
 * otherwise the first is `running` (sub-agent calls start together, so with
 * it every unfinished sub-agent call) and the rest are `queued`. While
 * `restoring`, which call waits is not known, so those cards get no state and
 * say only that no result has come.
 */
export function liveToolStates(msgs: readonly CardMessage[], waits: LiveCallWaits): Map<string, ToolCardState> {
  const states = new Map<string, ToolCardState>();
  const going = waits.runLive || waits.restoring === true;
  let checking = going ? (waits.checkingCallId ?? null) : null;
  let awaiting = going ? (waits.awaitingCallId ?? null) : null;
  let currentRun = going;
  let waitHeld = false;
  /** The current run's unfinished calls under no wait, newest first. */
  const rest: { key: string; tool: string }[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i];
    if (msg.role === 'user') {
      currentRun = false;
      continue;
    }
    const tools = msg.tools ?? [];
    for (let j = tools.length - 1; j >= 0; j--) {
      const tool = tools[j];
      if (tool.hasResult || !tool.callId) continue;
      const key = cardKey(msg.id, tool.callId);
      if (!currentRun) {
        states.set(key, 'notRun');
      } else if (checking === tool.callId) {
        states.set(key, 'checking');
        checking = null;
        waitHeld = true;
      } else if (awaiting === tool.callId) {
        states.set(key, 'awaiting');
        awaiting = null;
        waitHeld = true;
      } else {
        rest.push({ key, tool: tool.tool });
      }
    }
  }
  if (rest.length === 0) return states;
  if (waitHeld || waits.runQueued) {
    for (const call of rest) states.set(call.key, 'queued');
    return states;
  }
  if (waits.restoring) return states;
  const first = rest[rest.length - 1];
  const group = first.tool === SUBAGENT_TOOL_NAME;
  for (const call of rest) {
    states.set(call.key, call === first || (group && call.tool === SUBAGENT_TOOL_NAME) ? 'running' : 'queued');
  }
  return states;
}

/** A card's state: from `liveToolStates` when given, else done or not. */
export function toolCardState(hasResult: boolean, key: string, states: ReadonlyMap<string, ToolCardState> | null): ToolCardState | null {
  if (hasResult) return 'done';
  // No map: a view that does not follow a run (a sub-agent's transcript) —
  // the card says what it always did.
  return states?.get(key) ?? null;
}

/** What a screen knows about the thread on screen and its run. */
export interface ThreadRunState extends RunStatusInput {
  msgs: readonly CardMessage[];
  /** The run's own approval waiting for a person, never a sub-agent's: that
   * one's call is not in this thread. */
  approval?: { callId: string } | null;
  restoring?: boolean;
  /** The call under the permission check, from the run's state. */
  checking?: { callId: string } | null;
}

/**
 * The typing indicator's words and every card's state for a thread, in one
 * place, so the chat, agent and routine screens say the same thing about the
 * same run.
 */
export function threadRunView(state: ThreadRunState): { statusText: string | undefined; cards: Map<string, ToolCardState> } {
  return {
    statusText: runStatusText(state),
    cards: liveToolStates(state.msgs, {
      runLive: state.live,
      restoring: state.restoring,
      runQueued: Boolean(state.queuePosition),
      checkingCallId: state.checking?.callId ?? null,
      awaitingCallId: state.approval?.callId ?? null,
    }),
  };
}
