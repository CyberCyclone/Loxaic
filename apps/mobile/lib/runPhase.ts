import { SUBAGENT_TOOL_NAME } from '@loxaic/types';
import { toolSummary } from './streamMessages';

/**
 * What a run on screen is doing, or waiting for, in one word.
 *
 * Mid-run, a chat used to say nothing at all: the indicator under the
 * composer ("Processing prompt…", "Queued · #2") went as soon as the first
 * token came, so a run parked on a permission prompt, a permission check or a
 * queue looked exactly like one that had hung — only the Stop button said it
 * was alive. Every state a live run can be in has a phase here, and the run
 * status line above the composer says it.
 */
export type RunPhase =
  | 'stopping'
  | 'reconnecting'
  | 'awaitingApproval'
  | 'answering'
  | 'location'
  | 'questions'
  | 'plan'
  | 'restoring'
  | 'checking'
  | 'queued'
  | 'loadingModel'
  | 'reviewing'
  | 'subagents'
  | 'runningTool'
  | 'writing'
  | 'thinking'
  | 'reading';

/** A tool call as the line describes it. */
export interface PhaseCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface RunPhaseInput {
  /** A run is going on this thread. */
  live: boolean;
  /** Stop was pressed and the run has not ended yet. */
  stopping?: boolean;
  /** The server can be reached. */
  reachable: boolean;
  /** The approval on screen: the run's own, or a sub-agent's (`fromSubAgent`).
   * `answering`: an answer was sent and the server has not confirmed it. */
  approval?: (PhaseCall & { answering: boolean; fromSubAgent?: boolean }) | null;
  /** A location request: from this device (`ask`), or one another device of
   * the sender's answers (`other`). */
  location?: 'ask' | 'other' | null;
  /** The agent's questions, or its plan, wait for the person. */
  questions?: boolean;
  plan?: boolean;
  /** The server says the run waits on a person, and this device has nothing
   * to show for it yet: a fresh snapshot has been asked for. */
  restoring?: boolean;
  /** A call under auto mode's permission check. */
  checking?: PhaseCall | null;
  queuePosition?: number | null;
  loadingModel?: boolean;
  /** A progress review has paused the run to borrow its slot. One running
   * beside the run (`alongside`) does not stop it, so it is not the phase. */
  reviewPaused?: boolean;
  /** Sub-agents of this run still working. */
  subagentsRunning?: number;
  /** A call that has passed its gate and has no result yet. */
  runningTool?: PhaseCall | null;
  /** The newest output of the reply being written: its answer, or reasoning. */
  output?: 'text' | 'thinking' | null;
}

export interface RunPhaseView {
  phase: RunPhase;
  /** The line, as said. */
  text: string;
  /** The run is doing something itself (a spinner), as against waiting on a
   * person, a queue or the network (a pause dot). */
  working: boolean;
}

/** Longest a command or path is quoted in the line before it is cut. */
const CALL_CHARS = 60;

/** `bash` → the command, a file tool → its path: what a person recognises. */
export function describeCall(call: PhaseCall): string {
  const said = toolSummary(call.tool, call.args).replace(/\s+/g, ' ').trim();
  if (!said) return call.tool;
  return said.length > CALL_CHARS ? `${said.slice(0, CALL_CHARS - 1)}…` : said;
}

/**
 * The phase, or null when no run is going. Order is precedence: what the
 * person can act on comes before what the run is doing, and anything that
 * stops the run (a stop, a lost connection) before both.
 */
export function runPhase(input: RunPhaseInput): RunPhaseView | null {
  if (!input.live && !input.restoring) return null;
  if (input.stopping) return { phase: 'stopping', text: 'Stopping…', working: true };
  if (!input.reachable) return { phase: 'reconnecting', text: 'Reconnecting to the server…', working: false };
  if (input.approval) {
    const what = describeCall(input.approval);
    if (input.approval.answering) return { phase: 'answering', text: 'Sending your answer…', working: true };
    return {
      phase: 'awaitingApproval',
      text: input.approval.fromSubAgent
        ? `A sub-agent is waiting for your permission to run ${what}`
        : `Waiting for your permission to run ${what}`,
      working: false,
    };
  }
  if (input.location === 'ask') return { phase: 'location', text: 'Waiting for you to share your location', working: false };
  if (input.location === 'other') {
    return { phase: 'location', text: 'Waiting for a location answer on another device', working: false };
  }
  if (input.questions) return { phase: 'questions', text: 'Waiting for your answers', working: false };
  if (input.plan) return { phase: 'plan', text: 'Waiting for you to review the plan', working: false };
  if (input.restoring) return { phase: 'restoring', text: 'Waiting on you — fetching the request…', working: true };
  if (input.checking) {
    return { phase: 'checking', text: `Checking ${describeCall(input.checking)} before it runs (auto mode)`, working: true };
  }
  if (input.queuePosition) {
    return { phase: 'queued', text: `Queued for the model · #${String(input.queuePosition)}`, working: false };
  }
  if (input.loadingModel) return { phase: 'loadingModel', text: 'Loading the model…', working: true };
  if (input.reviewPaused) return { phase: 'reviewing', text: 'Reviewing progress…', working: true };
  if (input.subagentsRunning && input.subagentsRunning > 0) {
    const n = input.subagentsRunning;
    return { phase: 'subagents', text: `Waiting for ${String(n)} sub-agent${n === 1 ? '' : 's'}`, working: true };
  }
  if (input.runningTool) return { phase: 'runningTool', text: `Running ${describeCall(input.runningTool)}`, working: true };
  if (input.output === 'text') return { phase: 'writing', text: 'Writing…', working: true };
  if (input.output === 'thinking') return { phase: 'thinking', text: 'Thinking…', working: true };
  return { phase: 'reading', text: 'Reading the conversation…', working: true };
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
  text?: string;
  thinking?: string;
  tools?: { tool: string; args?: Record<string, unknown>; callId?: string; hasResult?: true }[];
}

export interface LiveCallWaits {
  /** A run is going on this thread. */
  runLive: boolean;
  /** The server says the run waits on a person this device has no prompt for
   * yet (`restoring`): the run is going, but which call waits is not known. */
  restoring?: boolean;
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
 * all are `queued`; with none, the first is `running` (sub-agent calls start
 * together, so with it every unfinished sub-agent call) and the rest are
 * `queued`. While `restoring`, which call waits is not known, so those cards
 * get no state and say only that no result has come.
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
  if (waitHeld) {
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

/**
 * The newest output of the reply being written, for the phase: its answer
 * (`text`) or its reasoning. Null once the reply has made tool calls (what
 * follows is those calls, then the next request reading the conversation)
 * and before it has said anything.
 */
export function replyOutput(msgs: readonly CardMessage[]): 'text' | 'thinking' | null {
  const last = msgs.at(-1);
  if (last?.role !== 'assistant' || (last.tools?.length ?? 0) > 0) return null;
  if (last.text) return 'text';
  if (last.thinking) return 'thinking';
  return null;
}

/** The newest call `liveToolStates` says is running, for the phase. */
export function runningCall(msgs: readonly CardMessage[], states: ReadonlyMap<string, ToolCardState>): PhaseCall | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const tools = msgs[i].tools ?? [];
    for (let j = tools.length - 1; j >= 0; j--) {
      const tool = tools[j];
      if (states.get(cardKey(msgs[i].id, tool.callId)) === 'running') return { tool: tool.tool, args: tool.args ?? {} };
    }
  }
  return null;
}

/** How long a phase has lasted, as the line says it: `12s`, `3m 12s`, `1h 4m`. */
export function formatPhaseElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${String(total)}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${String(minutes)}m ${String(total % 60)}s`;
  return `${String(Math.floor(minutes / 60))}h ${String(minutes % 60)}m`;
}

/** What a screen knows about the thread on screen and its run. */
export interface ThreadRunState {
  msgs: readonly CardMessage[];
  live: boolean;
  stopping?: boolean;
  reachable: boolean;
  /** The approval on screen, and whether it is a sub-agent's. */
  approval?: { callId: string; tool: string; args: Record<string, unknown>; answeringAt?: number } | null;
  approvalFromSubAgent?: boolean;
  location?: 'ask' | 'other' | null;
  questions?: boolean;
  plan?: boolean;
  restoring?: boolean;
  /** The call under the permission check, from the run's state. */
  checking?: { callId: string; tool: string } | null;
  queuePosition?: number | null;
  loadingModel?: boolean;
  reviewPaused?: boolean;
  subagentsRunning?: number;
}

/**
 * The run status line and every card's state for a thread, in one place, so
 * the line and the cards never disagree and the chat and agent screens say
 * the same thing about the same run.
 */
export function threadRunView(state: ThreadRunState): { phase: RunPhaseView | null; cards: Map<string, ToolCardState> } {
  const ownApproval = state.approval && !state.approvalFromSubAgent ? state.approval : null;
  const cards = liveToolStates(state.msgs, {
    runLive: state.live,
    restoring: state.restoring,
    checkingCallId: state.checking?.callId ?? null,
    awaitingCallId: ownApproval?.callId ?? null,
  });
  const checked = state.checking ? (callNamed(state.msgs, state.checking.callId) ?? { tool: state.checking.tool, args: {} }) : null;
  const phase = runPhase({
    live: state.live,
    stopping: state.stopping,
    reachable: state.reachable,
    approval: state.approval
      ? {
          tool: state.approval.tool,
          args: state.approval.args,
          answering: state.approval.answeringAt !== undefined,
          fromSubAgent: state.approvalFromSubAgent,
        }
      : null,
    location: state.location,
    questions: state.questions,
    plan: state.plan,
    restoring: state.restoring,
    checking: checked,
    queuePosition: state.queuePosition,
    loadingModel: state.loadingModel,
    reviewPaused: state.reviewPaused,
    subagentsRunning: state.subagentsRunning,
    runningTool: runningCall(state.msgs, cards),
    output: replyOutput(state.msgs),
  });
  return { phase, cards };
}

/** The newest call with this id that has no result yet. */
function callNamed(msgs: readonly CardMessage[], callId: string): PhaseCall | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const tool = msgs[i].tools?.find((t) => t.callId === callId && !t.hasResult);
    if (tool) return { tool: tool.tool, args: tool.args ?? {} };
  }
  return null;
}
