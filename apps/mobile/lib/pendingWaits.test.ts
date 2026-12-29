import { describe, expect, it } from 'vitest';
import {
  ANSWER_CONFIRM_MS,
  answerOverdue,
  approvalMissing,
  approvalKey,
  approvalStreamId,
  localDeadline,
  pendingAfterSnapshot,
  restoringApproval,
  settlesApproval,
  staleFor,
  toPendingApproval,
  withAnswering,
  withoutAnswering,
} from './pendingWaits';

describe('localDeadline', () => {
  it('counts a live event from now', () => {
    expect(localDeadline({ timeout_ms: 600_000, expires_at: 9e12 }, 1_000)).toEqual({ deadlineAt: 601_000, timeoutMs: 600_000 });
  });

  it('corrects a snapshot for clock skew', () => {
    // Server says 5 minutes remain; this device is an hour ahead.
    const serverNow = 1_000_000;
    const d = localDeadline({ timeout_ms: 600_000, expires_at: serverNow + 300_000 }, serverNow + 3_600_000, serverNow);
    expect(d?.deadlineAt).toBe(serverNow + 3_600_000 + 300_000);
  });

  it('is absent when the server sent no deadline', () => {
    expect(localDeadline({}, 1)).toBeUndefined();
  });
});

describe('toPending*', () => {
  it('keeps an older server\'s approval exactly as it was', () => {
    expect(toPendingApproval({ call_id: 'c', tool: 'bash', args: {} }, 0)).toEqual({ callId: 'c', tool: 'bash', args: {} });
  });

  it('carries why the command rules ask', () => {
    expect(toPendingApproval({ call_id: 'c', tool: 'bash', args: {}, ask_reason: 'Pushing always asks.' }, 0)).toEqual({
      callId: 'c',
      tool: 'bash',
      args: {},
      askReason: 'Pushing always asks.',
    });
  });

  it('carries the asking run\'s mode and whose grant it would be', () => {
    expect(
      toPendingApproval({ call_id: 'c', tool: 'bash', args: {}, mode: 'auto', granter_user_id: 'u1' }, 0),
    ).toEqual({ callId: 'c', tool: 'bash', args: {}, mode: 'auto', granterUserId: 'u1' });
  });
});

describe('which run an approval answer names', () => {
  it('records the stream a prompt arrived on', () => {
    expect(toPendingApproval({ call_id: 'c', tool: 'bash', args: {} }, 0, undefined, 'stream-1')).toEqual({
      callId: 'c',
      tool: 'bash',
      args: {},
      streamId: 'stream-1',
    });
  });

  it('names the run that asked, so another thread\'s run holding the same call id is not answered', () => {
    const pending = toPendingApproval({ call_id: 'call_0', tool: 'fs_write', args: {} }, 0, undefined, 'stream-b');
    expect(approvalStreamId(pending, 'call_0', 'stream-tracked')).toBe('stream-b');
  });

  it('falls back to the conversation\'s tracked run, and names none only when neither is known', () => {
    const noStream = toPendingApproval({ call_id: 'call_0', tool: 'fs_write', args: {} }, 0);
    expect(approvalStreamId(noStream, 'call_0', 'stream-tracked')).toBe('stream-tracked');
    // A prompt for a different call is not this answer's.
    const other = toPendingApproval({ call_id: 'call_9', tool: 'bash', args: {} }, 0, undefined, 'stream-x');
    expect(approvalStreamId(other, 'call_0', 'stream-tracked')).toBe('stream-tracked');
    expect(approvalStreamId(null, 'call_0', undefined)).toBeUndefined();
  });
});

describe('prompt keys', () => {
  it('differ per question and hold across a resync of the same one', () => {
    const a = toPendingApproval({ call_id: 'call_0', tool: 't', args: {}, timeout_ms: 1000 }, 0, undefined, 's1');
    const resynced = toPendingApproval({ call_id: 'call_0', tool: 't', args: {}, timeout_ms: 1000, expires_at: 900 }, 50, 100, 's1');
    expect(approvalKey(resynced)).toBe(approvalKey(a));
    // A model's call ids repeat across runs; the run tells them apart.
    expect(approvalKey({ ...a, streamId: 's2' })).not.toBe(approvalKey(a));
  });
});

describe('an answer, until the server confirms it', () => {
  const asked = toPendingApproval({ call_id: 'c1', tool: 'bash', args: { command: 'curl x' } }, 1_000, undefined, 's1');

  it('keeps the prompt, marked answering, rather than clearing it when sent', () => {
    expect(withAnswering(asked, 'c1', 5_000)).toEqual({ ...asked, answeringAt: 5_000 });
    // Another call's prompt is left alone, and there is nothing to mark without one.
    expect(withAnswering(asked, 'c2', 5_000)).toBe(asked);
    expect(withAnswering(null, 'c1', 5_000)).toBeNull();
  });

  it('is settled only by the server saying it was answered, or the call ending', () => {
    expect(settlesApproval(asked, { kind: 'approval.resolved', call_id: 'c1', answer: 'allowed' })).toBe(true);
    expect(settlesApproval(asked, { kind: 'tool.result', message_id: 'm', call_id: 'c1', tool: 'bash', output: '', ok: true })).toBe(true);
    expect(settlesApproval(asked, { kind: 'approval.resolved', call_id: 'c2', answer: 'denied' })).toBe(false);
    // Checked again: the question is withdrawn.
    expect(settlesApproval(asked, { kind: 'check.start', call_id: 'c1', tool: 'bash' })).toBe(true);
    expect(settlesApproval(asked, { kind: 'check.start', call_id: 'c2', tool: 'bash' })).toBe(false);
    expect(settlesApproval(asked, { kind: 'check.end', call_id: 'c1', outcome: 'ask' })).toBe(false);
    expect(settlesApproval(null, { kind: 'approval.resolved', call_id: 'c1', answer: 'allowed' })).toBe(false);
  });

  it('stays answering through a resync of the same question, and takes a new question as it comes', () => {
    const answering = withAnswering(asked, 'c1', 5_000);
    const again = toPendingApproval({ call_id: 'c1', tool: 'bash', args: { command: 'curl x' } }, 9_000, undefined, 's1');
    expect(pendingAfterSnapshot(answering, again)?.answeringAt).toBe(5_000);
    // The same call id from another run is another question.
    const otherRun = toPendingApproval({ call_id: 'c1', tool: 'bash', args: { command: 'ls' } }, 9_000, undefined, 's2');
    expect(pendingAfterSnapshot(answering, otherRun)).toEqual(otherRun);
    // A snapshot with no question ends it, answered or not.
    expect(pendingAfterSnapshot(answering, null)).toBeNull();
    expect(pendingAfterSnapshot(asked, again)).toEqual(again);
  });

  it('is overdue once unconfirmed for long enough, and offers the buttons again', () => {
    const answering = withAnswering(asked, 'c1', 5_000);
    expect(answerOverdue(answering, 5_000 + ANSWER_CONFIRM_MS - 1)).toBe(false);
    expect(answerOverdue(answering, 5_000 + ANSWER_CONFIRM_MS)).toBe(true);
    expect(answerOverdue(asked, 1e12)).toBe(false);
    expect(withoutAnswering(answering)).toEqual(asked);
    expect(withoutAnswering(asked)).toBe(asked);
  });

  it('knows which prompt a stale reply is about', () => {
    expect(staleFor(asked, 'c1', 's1')).toBe(true);
    expect(staleFor(asked, 'c1', 's2')).toBe(false);
    expect(staleFor(asked, 'c2', 's1')).toBe(false);
    expect(staleFor(null, 'c1', 's1')).toBe(false);
  });
});

describe('approvalMissing', () => {
  const asked = toPendingApproval({ call_id: 'c1', tool: 'bash', args: {} }, 1, undefined, 's1');
  it('is when the server says the run waits on a person and nothing here shows what for', () => {
    expect(approvalMissing('awaiting_approval', null, null)).toBe(true);
    expect(approvalMissing('awaiting_approval', asked, null)).toBe(false);
    expect(approvalMissing('awaiting_approval', null, { callId: 'c1' })).toBe(false);
    expect(approvalMissing('running', null, null)).toBe(false);
    expect(approvalMissing(undefined, null, null)).toBe(false);
  });
});

describe('restoringApproval', () => {
  const awaiting = { activity: 'awaiting_approval' };
  const prompt = { callId: 'c1', tool: 'bash', args: {} };

  it('fetches while the notice says a person is wanted and nothing is here to show', () => {
    expect(restoringApproval(awaiting, undefined, null, null)).toBe(true);
    expect(restoringApproval(awaiting, undefined, prompt, null)).toBe(false);
    expect(restoringApproval(awaiting, undefined, null, { callId: 'loc' })).toBe(false);
    expect(restoringApproval({ activity: 'running' }, undefined, null, null)).toBe(false);
    expect(restoringApproval(undefined, undefined, null, null)).toBe(false);
  });

  it('stops once that notice has had its fresh look, and looks again for the next notice', () => {
    expect(restoringApproval(awaiting, awaiting, null, null)).toBe(false);
    // The server says it again: a new notice, its own look.
    expect(restoringApproval({ activity: 'awaiting_approval' }, awaiting, null, null)).toBe(true);
  });
});
