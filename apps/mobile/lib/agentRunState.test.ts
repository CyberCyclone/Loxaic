import { describe, expect, it } from 'vitest';
import type { StreamEventKind, StreamSnapshot } from '@loxaic/api-client';
import {
  IDLE_RUN,
  answeringKeyOf,
  runLevelAfterEnd,
  runLevelAfterEvent,
  runLevelAfterRewind,
  runLevelFromSnapshot,
  runLevelOf,
  withPromotedRunLevel,
  withRunWaits,
  withRunLevel,
  withoutRunLevel,
  type AgentRunLevel,
  type RunLevels,
} from './agentRunState';
import { withAnswering } from './pendingWaits';

const NOW = 1_000_000;

const ask: StreamEventKind = { kind: 'approval.request', call_id: 'call_0', tool: 'github__merge_pull_request', args: { n: 1 }, timeout_ms: 600_000 };

/** Folds events into a conversation's state, the way the hook does. */
function fold(levels: RunLevels, convId: string, events: StreamEventKind[], streamId = 's1'): RunLevels {
  return events.reduce((acc, ev) => withRunLevel(acc, convId, (prev) => runLevelAfterEvent(prev, ev, streamId, NOW)), levels);
}

describe('per-conversation run state', () => {
  it('keeps a background thread’s approval while another thread is on screen', () => {
    // A asks, the person opens B, B runs, then they come back to A.
    let levels = fold({}, 'A', [{ kind: 'iteration', n: 3 }, ask]);
    levels = fold(levels, 'B', [{ kind: 'iteration', n: 1 }], 's2');
    const a = runLevelOf(levels, 'A');
    expect(a.runState).toBe('awaiting_approval');
    expect(a.pendingApproval?.callId).toBe('call_0');
    expect(a.pendingApproval?.streamId).toBe('s1');
    expect(a.iteration).toEqual({ n: 3 });
    expect(runLevelOf(levels, 'B').pendingApproval).toBeNull();
    expect(runLevelOf(levels, 'B').iteration).toEqual({ n: 1 });
  });

  it('records an approval that arrives while its thread is not on screen', () => {
    // There is no "active" input at all: the event is about its conversation.
    const levels = fold({ A: { ...IDLE_RUN, runState: 'running' } }, 'A', [ask]);
    expect(runLevelOf(levels, 'A').runState).toBe('awaiting_approval');
  });

  it('is idle for a conversation nothing has been heard about, and for none', () => {
    expect(runLevelOf({}, 'A')).toBe(IDLE_RUN);
    expect(runLevelOf({ A: { ...IDLE_RUN, runState: 'running' } }, null)).toBe(IDLE_RUN);
  });

  it('closes an approval only on the result for that call', () => {
    let levels = fold({}, 'A', [ask]);
    levels = fold(levels, 'A', [{ kind: 'tool.result', message_id: 'm', call_id: 'call_other', tool: 't', output: '', ok: true }]);
    expect(runLevelOf(levels, 'A').pendingApproval?.callId).toBe('call_0');
    levels = fold(levels, 'A', [{ kind: 'tool.result', message_id: 'm', call_id: 'call_0', tool: 't', output: '', ok: true }]);
    expect(runLevelOf(levels, 'A').pendingApproval).toBeNull();
    expect(runLevelOf(levels, 'A').runState).toBe('running');
  });

  it('leaves the queue on any event but a queue update', () => {
    let levels = fold({}, 'A', [{ kind: 'run.queued', position: 2 }]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runState: 'queued', queuePosition: 2 });
    levels = fold(levels, 'A', [{ kind: 'run.queued', position: 1 }]);
    expect(runLevelOf(levels, 'A').queuePosition).toBe(1);
    levels = fold(levels, 'A', [{ kind: 'text.delta', message_id: 'm', text: 'hi' }]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runState: 'running', queuePosition: null });
  });

  it('does not touch the state for an event that changes nothing', () => {
    const levels = fold({}, 'A', [{ kind: 'iteration', n: 1 }]);
    const after = fold(levels, 'A', [{ kind: 'text.delta', message_id: 'm', text: 'hi' }]);
    expect(after).toBe(levels);
  });

  it('follows a progress review from its start to its end, without changing the run state', () => {
    let levels = fold({}, 'A', [{ kind: 'iteration', n: 4 }, { kind: 'run.review.start', mode: 'alongside' }]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runState: 'running', reviewing: 'alongside' });
    // A repeat of the same start changes nothing.
    const again = fold(levels, 'A', [{ kind: 'run.review.start', mode: 'alongside' }]);
    expect(again).toBe(levels);
    levels = fold(levels, 'A', [{ kind: 'run.review.end', verdict: 'progressing', action: 'none' }]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runState: 'running', reviewing: null });
    // An end with no review going (a resync) changes nothing.
    expect(fold(levels, 'A', [{ kind: 'run.review.end', verdict: null, action: 'none' }])).toBe(levels);
  });

  it('says a paused review as paused', () => {
    const levels = fold({}, 'A', [{ kind: 'run.review.start', mode: 'paused' }]);
    expect(runLevelOf(levels, 'A').reviewing).toBe('paused');
  });

  it('ends a run, clearing what it was waiting on', () => {
    const levels = fold({}, 'A', [ask]);
    const ended = runLevelAfterEnd(runLevelOf(levels, 'A'), 'complete');
    expect(ended).toMatchObject({ runState: 'done', pendingApproval: null, reviewing: null, iteration: null, queuePosition: null });
    const reviewing = runLevelOf(fold({}, 'A', [{ kind: 'run.review.start', mode: 'paused' }]), 'A');
    expect(runLevelAfterEnd(reviewing, 'cancelled').reviewing).toBeNull();
    expect(runLevelAfterEnd(IDLE_RUN, 'error').runState).toBe('error');
  });

  it('reads a parked run off a snapshot, on this device’s clock', () => {
    const snapshot: StreamSnapshot = {
      messages: [],
      iteration: { n: 4, max: 100 },
      reviewing: { mode: 'alongside' },
      queued: { position: 1 },
      pending_approval: { call_id: 'call_0', tool: 't', args: {}, timeout_ms: 600_000, expires_at: 5_000 },
    };
    // The server's clock reads 2,000 when this device's reads NOW.
    const level = runLevelFromSnapshot(snapshot, 'active', 's1', NOW, 2_000);
    // The approval outranks the queue: it is what the person can act on.
    expect(level.runState).toBe('awaiting_approval');
    expect(level.queuePosition).toBe(1);
    expect(level.pendingApproval).toMatchObject({ callId: 'call_0', streamId: 's1' });
    expect(level.pendingApproval?.deadline?.deadlineAt).toBe(NOW + 3_000);
    // An older server's step limit is not carried; the review is.
    expect(level.iteration).toEqual({ n: 4 });
    expect(level.reviewing).toBe('alongside');
  });

  it('reads the other snapshot states', () => {
    const base: StreamSnapshot = { messages: [] };
    expect(runLevelFromSnapshot({ ...base, queued: { position: 3 } }, 'active', 's', NOW).runState).toBe('queued');
    expect(runLevelFromSnapshot(base, 'active', 's', NOW).runState).toBe('running');
    expect(runLevelFromSnapshot(base, 'cancelled', 's', NOW).runState).toBe('done');
    expect(runLevelFromSnapshot(base, 'error', 's', NOW).runState).toBe('error');
  });

  it('drops a removed run’s prompt on a rewind, and the counters only when asked', () => {
    const asking = runLevelOf(fold({}, 'A', [{ kind: 'iteration', n: 2 }, { kind: 'run.review.start', mode: 'alongside' }, ask]), 'A');
    expect(runLevelAfterRewind(asking, new Set(['other']), false)).toBe(asking);
    const removed = runLevelAfterRewind(asking, new Set(['s1']), false);
    expect(removed.pendingApproval).toBeNull();
    expect(removed.iteration).toEqual({ n: 2 });
    expect(removed.reviewing).toBe('alongside');
    expect(runLevelAfterRewind(asking, new Set(), true)).toMatchObject({ iteration: null, reviewing: null });
  });

  it('does not stay parked on a prompt a rewind removed', () => {
    const asking = runLevelOf(fold({}, 'A', [{ kind: 'iteration', n: 2 }, ask]), 'A');
    // The followed run itself was removed: nothing of it is running.
    expect(runLevelAfterRewind(asking, new Set(['s1']), true)).toMatchObject({ runState: 'done', pendingApproval: null });
    // A retry's run is followed; the removed run's question was never its own.
    expect(runLevelAfterRewind(asking, new Set(['s1']), false).runState).toBe('running');
  });

  it('keeps a prompt only from an active run’s snapshot', () => {
    const snapshot: StreamSnapshot = {
      messages: [],
      pending_approval: { call_id: 'call_0', tool: 't', args: {} },
      reviewing: { mode: 'paused' },
    };
    for (const status of ['complete', 'cancelled', 'error'] as const) {
      expect(runLevelFromSnapshot(snapshot, status, 's1', NOW)).toMatchObject({ pendingApproval: null, reviewing: null });
    }
    expect(runLevelFromSnapshot(snapshot, 'active', 's1', NOW).reviewing).toBe('paused');
  });

  it('moves a placeholder’s state to the real id, unless the real id has its own', () => {
    const local: AgentRunLevel = { ...IDLE_RUN, runState: 'queued', queuePosition: 1 };
    expect(withPromotedRunLevel({ 'pending-x': local }, 'pending-x', 'real')).toEqual({ real: local });
    const own: AgentRunLevel = { ...IDLE_RUN, runState: 'running' };
    expect(withPromotedRunLevel({ 'pending-x': local, real: own }, 'pending-x', 'real')).toEqual({ real: own });
    const unchanged = { real: own };
    expect(withPromotedRunLevel(unchanged, 'pending-x', 'real')).toBe(unchanged);
  });

  it('forgets a deleted conversation', () => {
    const levels = fold({}, 'A', [ask]);
    expect(withoutRunLevel(levels, 'A')).toEqual({});
    expect(withoutRunLevel(levels, 'B')).toBe(levels);
  });
});

describe('an older server’s step limit', () => {
  it('is dropped: only the step number is kept', () => {
    const levels = fold({}, 'A', [{ kind: 'iteration', n: 7, max: 57, unlimited: true }]);
    expect(runLevelOf(levels, 'A').iteration).toEqual({ n: 7 });
  });
});

describe('the run’s mode (#311)', () => {
  const modeEvent = (mode: 'manual' | 'auto' | 'planning'): StreamEventKind => ({ kind: 'run.mode', mode });

  it('is the snapshot’s while the run is active, and nothing once it ended', () => {
    const snapshot: StreamSnapshot = { messages: [], mode: 'auto' };
    expect(runLevelFromSnapshot(snapshot, 'active', 's1', NOW).runMode).toBe('auto');
    expect(runLevelFromSnapshot(snapshot, 'complete', 's1', NOW).runMode).toBeNull();
    expect(runLevelFromSnapshot({ messages: [] }, 'active', 's1', NOW).runMode).toBeNull();
  });

  it('takes the mode a run starts in without touching anything else', () => {
    const levels = fold({}, 'A', [{ kind: 'run.queued', position: 2 }, modeEvent('manual')]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runMode: 'manual', runState: 'queued', queuePosition: 2 });
  });

  it('withdraws a waiting question on a switch, which the server decides again', () => {
    let levels = fold({}, 'A', [modeEvent('manual'), ask]);
    levels = fold(levels, 'A', [modeEvent('auto')]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runMode: 'auto', pendingApproval: null, runState: 'running' });
    // And the question asked again in the new mode comes back.
    levels = fold(levels, 'A', [{ ...ask, mode: 'auto' }]);
    expect(runLevelOf(levels, 'A').pendingApproval?.mode).toBe('auto');
  });

  it('keeps the queue position across a switch while queued', () => {
    const levels = fold({}, 'A', [modeEvent('manual'), { kind: 'run.queued', position: 1 }, modeEvent('auto')]);
    expect(runLevelOf(levels, 'A')).toMatchObject({ runState: 'queued', queuePosition: 1, runMode: 'auto' });
  });

  it('changes nothing when the mode is the one already known', () => {
    const levels = fold({}, 'A', [modeEvent('manual'), ask]);
    const before = runLevelOf(levels, 'A');
    expect(runLevelAfterEvent(before, modeEvent('manual'), 's1', NOW)).toBe(before);
  });

  it('is forgotten when the run ends', () => {
    const levels = fold({}, 'A', [modeEvent('auto')]);
    expect(runLevelAfterEnd(runLevelOf(levels, 'A'), 'complete').runMode).toBeNull();
  });
});

describe('a check under way, and an approval answered elsewhere', () => {
  const asked = runLevelAfterEvent(IDLE_RUN, { kind: 'approval.request', call_id: 'c1', tool: 'bash', args: { command: 'curl x' } }, 's1', 1);

  it('follows the permission check from its start to its end or its call’s result', () => {
    const started = runLevelAfterEvent(IDLE_RUN, { kind: 'check.start', call_id: 'c1', tool: 'bash' }, 's1', 1);
    expect(started.checking).toEqual({ callId: 'c1', tool: 'bash', streamId: 's1' });
    // Another call's end leaves it.
    expect(runLevelAfterEvent(started, { kind: 'check.end', call_id: 'c0', outcome: 'allow' }, 's1', 2).checking).toEqual(started.checking);
    expect(runLevelAfterEvent(started, { kind: 'check.end', call_id: 'c1', outcome: 'ask' }, 's1', 2).checking).toBeNull();
    expect(
      runLevelAfterEvent(started, { kind: 'tool.result', message_id: 'm', call_id: 'c1', tool: 'bash', output: '', ok: false }, 's1', 2).checking,
    ).toBeNull();
  });

  it('reads a check under way from an active run’s snapshot only', () => {
    const snapshot = { messages: [], checking: { call_id: 'c1', tool: 'bash' } };
    expect(runLevelFromSnapshot(snapshot, 'active', 's1', 1).checking).toEqual({ callId: 'c1', tool: 'bash', streamId: 's1' });
    expect(runLevelFromSnapshot(snapshot, 'cancelled', 's1', 1).checking).toBeNull();
    expect(runLevelFromSnapshot({ messages: [] }, 'active', 's1', 1).checking).toBeNull();
  });

  it('drops the prompt as soon as anyone answers it, and is running again', () => {
    const answered = runLevelAfterEvent(asked, { kind: 'approval.resolved', call_id: 'c1', answer: 'allowed' }, 's1', 2);
    expect(answered.pendingApproval).toBeNull();
    expect(answered.runState).toBe('running');
    // Another call's answer is not this prompt's.
    expect(runLevelAfterEvent(asked, { kind: 'approval.resolved', call_id: 'c0', answer: 'denied' }, 's1', 2)).toBe(asked);
  });

  it('forgets the check with the run', () => {
    const started = runLevelAfterEvent(IDLE_RUN, { kind: 'check.start', call_id: 'c1', tool: 'bash' }, 's1', 1);
    expect(runLevelAfterEnd(started, 'cancelled').checking).toBeNull();
    expect(runLevelAfterRewind(started, new Set(['s1']), true).checking).toBeNull();
  });
});

describe('answeringKeyOf', () => {
  const asked = { callId: 'c1', tool: 'bash', args: {}, streamId: 's1' };
  it('changes only when an answer is sent or settled, not with the rest of a run', () => {
    const idle = withRunLevel({}, 'a', (prev) => ({ ...prev, pendingApproval: asked }));
    expect(answeringKeyOf(idle)).toBe('');
    const sent = withRunLevel(idle, 'a', (prev) => ({ ...prev, pendingApproval: { ...asked, answeringAt: 5 } }));
    const key = answeringKeyOf(sent);
    expect(key).toBe('a:s1:c1:5');
    // A streamed event moves the run on; the answer is still on its way.
    expect(answeringKeyOf(withRunLevel(sent, 'a', (prev) => ({ ...prev, iteration: { n: 3 } })))).toBe(key);
    // Another thread's answer joins it, in a fixed order.
    const both = withRunLevel(sent, 'b', (prev) => ({ ...prev, pendingApproval: { ...asked, answeringAt: 7 } }));
    expect(answeringKeyOf(both)).toBe('a:s1:c1:5|b:s1:c1:7');
  });
});

describe('a check a person can answer', () => {
  const facts = { call_id: 'c1', tool: 'bash', args: { command: 'curl x' }, mode: 'auto' as const, granter_user_id: 'u1' };
  const begun = runLevelAfterEvent(IDLE_RUN, { kind: 'check.start', ...facts }, 's1', 1);

  it('takes what it needs from the first word, and where to watch it from the second', () => {
    expect(begun.checking).toEqual({ callId: 'c1', tool: 'bash', streamId: 's1', args: { command: 'curl x' }, mode: 'auto', granterUserId: 'u1' });
    const opened = runLevelAfterEvent(begun, { kind: 'check.start', ...facts, conversation_id: 'k1', model: 'm', effort: 'Low' }, 's1', 2);
    expect(opened.checking).toMatchObject({ callId: 'c1', conversationId: 'k1', model: 'm', effort: 'Low' });
  });

  it('keeps an answer on its way when the same check is said again, and not for another run’s call', () => {
    const answered = withRunWaits(begun, (wait) => withAnswering(wait, 'c1', 9));
    expect(answered.checking?.answeringAt).toBe(9);
    const again = { kind: 'check.start' as const, ...facts, conversation_id: 'k1' };
    expect(runLevelAfterEvent(answered, again, 's1', 10).checking).toMatchObject({ answeringAt: 9, conversationId: 'k1' });
    expect(runLevelAfterEvent(answered, again, 's2', 10).checking?.answeringAt).toBeUndefined();
    expect(answeringKeyOf({ a: answered })).toBe('a:s1:c1:9');
  });

  it('withdraws the question a failed check left, when the call is checked again', () => {
    const asked = runLevelAfterEvent(IDLE_RUN, { kind: 'approval.request', call_id: 'c1', tool: 'bash', args: {} }, 's1', 1);
    const again = runLevelAfterEvent(asked, { kind: 'check.start', ...facts }, 's1', 2);
    expect(again).toMatchObject({ runState: 'running', pendingApproval: null, checking: { callId: 'c1' } });
    // Another call's check says nothing about this question.
    expect(runLevelAfterEvent(asked, { kind: 'check.start', ...facts, call_id: 'c2' }, 's1', 2).pendingApproval).toEqual(asked.pendingApproval);
  });

  it('is the same run when nothing it waits on changes', () => {
    expect(withRunWaits(begun, (wait) => wait)).toBe(begun);
    expect(withRunWaits(IDLE_RUN, () => null)).toBe(IDLE_RUN);
  });
});
