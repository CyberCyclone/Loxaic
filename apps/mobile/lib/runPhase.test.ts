import { describe, expect, it } from 'vitest';
import {
  cardKey,
  describeCall,
  formatPhaseElapsed,
  liveToolStates,
  replyOutput,
  runningCall,
  runPhase,
  threadRunView,
  toolCardState,
  type CardMessage,
  type RunPhaseInput,
} from './runPhase';

const live: RunPhaseInput = { live: true, reachable: true };
const curl = { tool: 'bash', args: { command: 'cd /tmp && curl -sL https://example.test/ggml.h | grep -n nvfp4' } };

describe('runPhase', () => {
  it('says nothing with no run going', () => {
    expect(runPhase({ live: false, reachable: true })).toBeNull();
    // Not even what a run would be waiting on.
    expect(runPhase({ live: false, reachable: true, queuePosition: 2, checking: curl })).toBeNull();
  });

  it('reads the conversation before anything has been said, then thinks or writes', () => {
    expect(runPhase(live)).toEqual({ phase: 'reading', text: 'Reading the conversation…', working: true });
    expect(runPhase({ ...live, output: 'thinking' })?.phase).toBe('thinking');
    expect(runPhase({ ...live, output: 'text' })).toMatchObject({ phase: 'writing', text: 'Writing…' });
  });

  it('names the command waiting for permission, and who asks', () => {
    expect(runPhase({ ...live, approval: { ...curl, answering: false } })).toEqual({
      phase: 'awaitingApproval',
      // Cut to 60 characters, the last of them the ellipsis.
      text: `Waiting for your permission to run ${curl.args.command.slice(0, 59)}…`,
      working: false,
    });
    expect(runPhase({ ...live, approval: { ...curl, answering: false, fromSubAgent: true } })?.text).toMatch(
      /^A sub-agent is waiting for your permission to run /,
    );
  });

  it('says an answer is on its way until the server confirms it', () => {
    expect(runPhase({ ...live, approval: { ...curl, answering: true } })).toEqual({
      phase: 'answering',
      text: 'Sending your answer…',
      working: true,
    });
  });

  it('names the command under the permission check', () => {
    expect(runPhase({ ...live, checking: { tool: 'bash', args: { command: 'touch x' } } })).toEqual({
      phase: 'checking',
      text: 'Checking touch x before it runs (auto mode)',
      working: true,
    });
  });

  it('gives the place in the queue, and the model loading', () => {
    expect(runPhase({ ...live, queuePosition: 2 })).toEqual({ phase: 'queued', text: 'Queued for the model · #2', working: false });
    expect(runPhase({ ...live, loadingModel: true })?.phase).toBe('loadingModel');
  });

  it('names the running command, and counts the sub-agents it waits for', () => {
    expect(runPhase({ ...live, runningTool: { tool: 'bash', args: { command: 'npm test' } } })?.text).toBe('Running npm test');
    expect(runPhase({ ...live, subagentsRunning: 1 })?.text).toBe('Waiting for 1 sub-agent');
    expect(runPhase({ ...live, subagentsRunning: 3, runningTool: { tool: 'subagent', args: {} } })?.text).toBe('Waiting for 3 sub-agents');
  });

  it('says a paused review, and the waits only a person ends', () => {
    expect(runPhase({ ...live, reviewPaused: true })?.phase).toBe('reviewing');
    expect(runPhase({ ...live, location: 'ask' })?.text).toBe('Waiting for you to share your location');
    expect(runPhase({ ...live, location: 'other' })?.text).toBe('Waiting for a location answer on another device');
    expect(runPhase({ ...live, questions: true })?.phase).toBe('questions');
    expect(runPhase({ ...live, plan: true })?.phase).toBe('plan');
  });

  it('says it is fetching a request the server has and this device does not, even before the run is known', () => {
    expect(runPhase({ live: false, reachable: true, restoring: true })).toMatchObject({ phase: 'restoring', working: true });
  });

  it('puts what the person can act on before what the run is doing', () => {
    const everything: RunPhaseInput = {
      ...live,
      approval: { ...curl, answering: false },
      checking: curl,
      queuePosition: 1,
      loadingModel: true,
      subagentsRunning: 2,
      runningTool: curl,
      output: 'text',
    };
    expect(runPhase(everything)?.phase).toBe('awaitingApproval');
    expect(runPhase({ ...everything, approval: null })?.phase).toBe('checking');
    expect(runPhase({ ...everything, approval: null, checking: null })?.phase).toBe('queued');
    expect(runPhase({ ...everything, approval: null, checking: null, queuePosition: null })?.phase).toBe('loadingModel');
    expect(runPhase({ ...everything, approval: null, checking: null, queuePosition: null, loadingModel: false })?.phase).toBe('subagents');
  });

  it('puts a stop, then a lost connection, before everything', () => {
    const waiting: RunPhaseInput = { ...live, approval: { ...curl, answering: false } };
    expect(runPhase({ ...waiting, reachable: false })?.phase).toBe('reconnecting');
    expect(runPhase({ ...waiting, reachable: false, stopping: true })?.phase).toBe('stopping');
  });
});

describe('describeCall', () => {
  it('quotes what a person recognises, on one line, cut when long', () => {
    expect(describeCall({ tool: 'fs_write', args: { path: 'src/a.ts' } })).toBe('src/a.ts');
    expect(describeCall({ tool: 'bash', args: { command: 'ls\n  -la' } })).toBe('ls -la');
    expect(describeCall({ tool: 'bash', args: { command: 'x'.repeat(100) } })).toHaveLength(60);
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
        { tool: 'bash', callId: 'call_0', args: { command: 'npm test' } },
        { tool: 'bash', callId: 'call_1', args: { command: 'npm run lint' } },
        { tool: 'fs_read', callId: 'call_2', args: { path: 'notes.md' } },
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

  it('names the running call for the status line, and none behind a wait', () => {
    expect(runningCall(msgs, liveToolStates(msgs, { runLive: true }))).toEqual({ tool: 'bash', args: { command: 'npm test' } });
    expect(runningCall(msgs, liveToolStates(msgs, { runLive: true, awaitingCallId: 'call_0' }))).toBeNull();
    expect(runningCall(msgs, liveToolStates(msgs, { runLive: false }))).toBeNull();
  });
});

describe('replyOutput', () => {
  it('is the reply’s newest output until it makes a call', () => {
    expect(replyOutput([{ role: 'assistant', text: '', thinking: 'hmm' }])).toBe('thinking');
    expect(replyOutput([{ role: 'assistant', text: 'Here', thinking: 'hmm' }])).toBe('text');
    expect(replyOutput([{ role: 'assistant', text: 'Let me check', tools: [{ tool: 'bash' }] }])).toBeNull();
    expect(replyOutput([{ role: 'user', text: 'hi' }])).toBeNull();
    expect(replyOutput([])).toBeNull();
  });
});

describe('formatPhaseElapsed', () => {
  it('says seconds, then minutes, then hours', () => {
    expect(formatPhaseElapsed(0)).toBe('0s');
    expect(formatPhaseElapsed(59_999)).toBe('59s');
    expect(formatPhaseElapsed(192_000)).toBe('3m 12s');
    expect(formatPhaseElapsed(3_840_000)).toBe('1h 4m');
    expect(formatPhaseElapsed(-5)).toBe('0s');
  });
});

describe('threadRunView', () => {
  const msgs: CardMessage[] = [
    { id: 'u1', role: 'user', text: 'what is nvfp4' },
    { id: 'a1', role: 'assistant', text: 'Let me check', tools: [{ tool: 'bash', callId: 'c1', args: { command: 'curl -sL x' } }, { tool: 'bash', callId: 'c2', args: { command: 'curl -sL y' } }] },
  ];

  it('says what the run waits on, and marks the call it waits on and the one queued behind it', () => {
    const { phase, cards } = threadRunView({ msgs, live: true, reachable: true, approval: { callId: 'c1', tool: 'bash', args: { command: 'curl -sL x' } } });
    expect(phase).toMatchObject({ phase: 'awaitingApproval', text: 'Waiting for your permission to run curl -sL x' });
    expect(cards.get(cardKey('a1', 'c1'))).toBe('awaiting');
    // The second call has not been asked about yet: it waits its turn.
    expect(cards.get(cardKey('a1', 'c2'))).toBe('queued');
  });

  it('names the checked command from the thread', () => {
    const { phase, cards } = threadRunView({ msgs, live: true, reachable: true, checking: { callId: 'c2', tool: 'bash' } });
    expect(phase?.text).toBe('Checking curl -sL y before it runs (auto mode)');
    expect(cards.get(cardKey('a1', 'c2'))).toBe('checking');
  });

  it('leaves a sub-agent’s approval off this thread’s cards', () => {
    const { phase, cards } = threadRunView({
      msgs,
      live: true,
      reachable: true,
      approval: { callId: 'c1', tool: 'fs_write', args: { path: 'notes.md' } },
      approvalFromSubAgent: true,
    });
    expect(phase?.text).toBe('A sub-agent is waiting for your permission to run notes.md');
    expect(cards.get(cardKey('a1', 'c1'))).toBe('running');
  });

  it('marks no call while it fetches what the run waits on, even before the run is known', () => {
    const { phase, cards } = threadRunView({ msgs, live: false, reachable: true, restoring: true });
    expect(phase?.phase).toBe('restoring');
    expect(cards.has(cardKey('a1', 'c1'))).toBe(false);
    expect(cards.has(cardKey('a1', 'c2'))).toBe(false);
  });

  it('says nothing, and no call will run, once the run is over', () => {
    const { phase, cards } = threadRunView({ msgs, live: false, reachable: true });
    expect(phase).toBeNull();
    expect(cards.get(cardKey('a1', 'c1'))).toBe('notRun');
  });
});
