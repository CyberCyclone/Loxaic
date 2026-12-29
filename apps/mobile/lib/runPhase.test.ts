import { describe, expect, it } from 'vitest';
import {
  cardKey,
  liveToolStates,
  runStatusText,
  threadRunView,
  toolCardState,
  type CardMessage,
  type RunStatusInput,
} from './runPhase';

const live: RunStatusInput = { live: true, reachable: true };

describe('runStatusText', () => {
  it('says nothing with no run going', () => {
    expect(runStatusText({ live: false, reachable: true, queuePosition: 2, loadingModel: true })).toBeUndefined();
  });

  it('reads the conversation unless the run waits for the model', () => {
    expect(runStatusText(live)).toBe('Reading the conversation…');
    expect(runStatusText({ ...live, loadingModel: true })).toBe('Loading the model…');
    expect(runStatusText({ ...live, queuePosition: 2, loadingModel: true })).toBe('Queued for the model · #2');
  });

  it('puts a stop, then a lost connection, before the queue', () => {
    const queued = { ...live, queuePosition: 1 };
    expect(runStatusText({ ...queued, reachable: false })).toBe('Reconnecting to the server…');
    expect(runStatusText({ ...queued, reachable: false, stopping: true })).toBe('Stopping…');
  });
});

describe('a tool card with no result yet', () => {
  const msgs: CardMessage[] = [
    { id: 'u0', role: 'user' },
    // An earlier run: a call it never finished, with the same id the model uses again.
    { id: 'a0', role: 'assistant', tools: [{ tool: 'bash', callId: 'call_0' }] },
    { id: 'u1', role: 'user' },
    { id: 'a1', role: 'assistant', tools: [{ tool: 'bash', callId: 'call_0', hasResult: true }] },
    // The run's newest message: three calls, taken in order.
    {
      id: 'a2',
      role: 'assistant',
      tools: [
        { tool: 'bash', callId: 'call_0' },
        { tool: 'bash', callId: 'call_1' },
        { tool: 'fs_read', callId: 'call_2' },
      ],
    },
  ];

  it('is waiting for a person, or under the check, by the newest unfinished call with that id', () => {
    const awaiting = liveToolStates(msgs, { runLive: true, awaitingCallId: 'call_0' });
    expect(awaiting.get(cardKey('a2', 'call_0'))).toBe('awaiting');
    expect(awaiting.get(cardKey('a0', 'call_0'))).toBe('notRun');
    const checking = liveToolStates(msgs, { runLive: true, checkingCallId: 'call_0' });
    expect(checking.get(cardKey('a2', 'call_0'))).toBe('checking');
  });

  it('runs one call at a time: the first unfinished one runs, and the calls after it, or after a wait, are queued', () => {
    const running = liveToolStates(msgs, { runLive: true });
    expect(running.get(cardKey('a2', 'call_0'))).toBe('running');
    expect(running.get(cardKey('a2', 'call_1'))).toBe('queued');
    expect(running.get(cardKey('a2', 'call_2'))).toBe('queued');
    const behindWait = liveToolStates(msgs, { runLive: true, awaitingCallId: 'call_0' });
    expect(behindWait.get(cardKey('a2', 'call_1'))).toBe('queued');
    expect(behindWait.get(cardKey('a2', 'call_2'))).toBe('queued');
    const behindCheck = liveToolStates(msgs, { runLive: true, checkingCallId: 'call_0' });
    expect(behindCheck.get(cardKey('a2', 'call_1'))).toBe('queued');
  });

  it('runs a message’s sub-agent calls together', () => {
    const group: CardMessage[] = [
      { id: 'u1', role: 'user' },
      {
        id: 'a1',
        role: 'assistant',
        tools: [
          { tool: 'subagent', callId: 's1' },
          { tool: 'bash', callId: 'b1' },
          { tool: 'subagent', callId: 's2' },
        ],
      },
    ];
    const states = liveToolStates(group, { runLive: true });
    expect(states.get(cardKey('a1', 's1'))).toBe('running');
    expect(states.get(cardKey('a1', 's2'))).toBe('running');
    expect(states.get(cardKey('a1', 'b1'))).toBe('queued');
  });

  it('marks no call while the run is being asked what it waits on', () => {
    for (const runLive of [false, true]) {
      const states = liveToolStates(msgs, { runLive, restoring: true });
      expect(states.has(cardKey('a2', 'call_0'))).toBe(false);
      expect(states.has(cardKey('a2', 'call_1'))).toBe(false);
      // An earlier run's call still never will run.
      expect(states.get(cardKey('a0', 'call_0'))).toBe('notRun');
      expect(toolCardState(false, cardKey('a2', 'call_0'), states)).toBeNull();
    }
  });

  it('never will have one once its run is over, or if it came before the newest message sent', () => {
    const ended = liveToolStates(msgs, { runLive: false, awaitingCallId: 'call_0' });
    expect(ended.get(cardKey('a2', 'call_0'))).toBe('notRun');
    expect(ended.get(cardKey('a2', 'call_1'))).toBe('notRun');
    // A finished call is not in the map at all.
    expect(ended.has(cardKey('a1', 'call_0'))).toBe(false);
  });

  it('reads as done once it has a result, and as before where nothing follows a run', () => {
    const states = liveToolStates(msgs, { runLive: true });
    expect(toolCardState(true, cardKey('a2', 'call_0'), states)).toBe('done');
    expect(toolCardState(false, cardKey('a2', 'call_0'), states)).toBe('running');
    expect(toolCardState(false, cardKey('a2', 'call_0'), null)).toBeNull();
  });
});

describe('threadRunView', () => {
  const msgs: CardMessage[] = [
    { id: 'u1', role: 'user' },
    { id: 'a1', role: 'assistant', tools: [{ tool: 'bash', callId: 'c1' }, { tool: 'bash', callId: 'c2' }] },
  ];

  it('marks the call the run waits on, and the one queued behind it', () => {
    const { cards } = threadRunView({ msgs, live: true, reachable: true, approval: { callId: 'c1' } });
    expect(cards.get(cardKey('a1', 'c1'))).toBe('awaiting');
    // The second call has not been asked about yet: it waits its turn.
    expect(cards.get(cardKey('a1', 'c2'))).toBe('queued');
  });

  it('marks the call under the permission check', () => {
    const { cards } = threadRunView({ msgs, live: true, reachable: true, checking: { callId: 'c2' } });
    expect(cards.get(cardKey('a1', 'c2'))).toBe('checking');
  });

  it('says the run is queued', () => {
    expect(threadRunView({ msgs, live: true, reachable: true, queuePosition: 1 }).statusText).toBe('Queued for the model · #1');
  });

  it('marks no call while it fetches what the run waits on, even before the run is known', () => {
    const { cards } = threadRunView({ msgs, live: false, reachable: true, restoring: true });
    expect(cards.has(cardKey('a1', 'c1'))).toBe(false);
    expect(cards.has(cardKey('a1', 'c2'))).toBe(false);
  });

  it('says nothing, and no call will run, once the run is over', () => {
    const { statusText, cards } = threadRunView({ msgs, live: false, reachable: true });
    expect(statusText).toBeUndefined();
    expect(cards.get(cardKey('a1', 'c1'))).toBe('notRun');
  });
});
