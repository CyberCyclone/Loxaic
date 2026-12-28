import { describe, expect, it } from 'vitest';
import type { PermissionCheckNote } from '@loxaic/api-client';
import type { CheckingCall, PendingApproval } from './pendingWaits';
import { canChangeReviewer, canRecheck, checkingWith, checkMessages, panelWait, sameWait, shownWait, takesAnswer } from './permissionChecks';
import type { SubAgentView } from './subAgents';
import type { Message } from './types';

const note = (outcome: PermissionCheckNote['outcome']): PermissionCheckNote => ({ by: 'classifier', outcome });
const approval = (over: Partial<PendingApproval> = {}): PendingApproval => ({ callId: 'c1', tool: 'bash', args: {}, streamId: 's1', ...over });
const checking = (over: Partial<CheckingCall> = {}): CheckingCall => ({ callId: 'c1', tool: 'bash', args: {}, streamId: 's1', ...over });
const child = (id: string, over: Partial<SubAgentView> = {}): SubAgentView => ({
  conversation_id: id,
  stream_id: `stream-${id}`,
  message_id: 'm1',
  call_id: 'c1',
  description: id,
  model: 'm',
  started_at: 1,
  startedLocal: 1,
  status: 'running',
  ...over,
});
const none = { approval: null, checking: null, approvalChild: null, checkingChild: null, canAct: true };

describe('the one bar above the composer', () => {
  const asking = child('a', { approval: { ...approval(), streamId: 'stream-a' } });
  const checked = child('b', { checkingCall: checking({ streamId: 'stream-b' }) });

  it('is the run’s own before a sub-agent’s, and a question before a check', () => {
    expect(shownWait(none)).toBeNull();
    expect(shownWait({ ...none, checking: checking(), approvalChild: asking })).toMatchObject({ kind: 'checking', child: null });
    expect(shownWait({ ...none, approval: approval(), checking: checking() })).toMatchObject({ kind: 'approval', child: null });
    expect(shownWait({ ...none, approvalChild: asking, checkingChild: checked })).toMatchObject({ kind: 'approval', child: { conversation_id: 'a' } });
    expect(shownWait({ ...none, checkingChild: checked })).toMatchObject({ kind: 'checking', child: { conversation_id: 'b' } });
  });

  it('is about the same thing as a panel\'s only for the same call of the same run', () => {
    const own = shownWait({ ...none, checking: checking() });
    const check = child('k', { role: 'check' });
    expect(sameWait(own, panelWait(check, { approval: null, checking: checking({ conversationId: 'k' }) }, [check]))).toBe(true);
    expect(sameWait(own, shownWait({ ...none, checking: checking({ callId: 'c2' }) }))).toBe(false);
    // Runs may use one call id each.
    expect(sameWait(own, shownWait({ ...none, checkingChild: checked }))).toBe(false);
    expect(sameWait(own, null)).toBe(false);
    expect(sameWait(null, null)).toBe(false);
  });

  it('is not shown for a check to someone who may not answer, or by a server that takes none', () => {
    expect(shownWait({ ...none, checking: checking(), canAct: false })).toBeNull();
    expect(shownWait({ ...none, checkingChild: checked, canAct: false })).toBeNull();
    const older = checking({ args: undefined });
    expect(takesAnswer(older)).toBe(false);
    expect(shownWait({ ...none, checking: older })).toBeNull();
  });
});

describe('what may be done about a check', () => {
  it('is checked again only when it gave no verdict', () => {
    expect((['error', 'unparseable', 'cancelled', 'timeout'] as const).map((o) => canRecheck(note(o)))).toEqual([true, true, true, true]);
    expect(canRecheck(note('ask'))).toBe(false);
    expect(canRecheck(undefined)).toBe(false);
  });

  it('changes model only for the run’s sender', () => {
    expect(canChangeReviewer({ granterUserId: 'me' }, 'me')).toBe(true);
    expect(canChangeReviewer({ granterUserId: 'other' }, 'me')).toBe(false);
    expect(canChangeReviewer({}, undefined)).toBe(false);
  });

  it('names its model once it has one', () => {
    expect(checkingWith({ model: 'pc::qwen4', effort: 'Low' })).toBe('Checking with qwen4 · Low effort');
    expect(checkingWith({})).toBe('Starting the check…');
  });
});

describe('the panel a check is opened in', () => {
  const nothing = { approval: null, checking: null };
  const check = (id: string, over: Partial<SubAgentView> = {}) => child(id, { role: 'check', ...over });

  it('answers the call it is judging, the run’s or a sub-agent’s', () => {
    const k = check('k');
    expect(panelWait(k, { ...nothing, checking: checking({ conversationId: 'k' }) }, [k])).toMatchObject({ kind: 'checking', child: null });
    const judged = child('b', { checkingCall: checking({ streamId: 'stream-b', conversationId: 'k' }) });
    expect(panelWait(k, nothing, [judged, k])).toMatchObject({ kind: 'checking', child: { conversation_id: 'b' } });
  });

  it('keeps the question it left, on the newest check of that call only', () => {
    const old = check('old', { status: 'cancelled', started_at: 1 });
    const newest = check('new', { status: 'error', started_at: 2 });
    const own = { ...nothing, approval: approval({ check: note('error') }) };
    expect(panelWait(newest, own, [old, newest])).toMatchObject({ kind: 'approval', child: null });
    expect(panelWait(old, own, [old, newest])).toBeNull();
    // A question no check left, about a call with the same id.
    expect(panelWait(newest, { ...nothing, approval: approval() }, [old, newest])).toBeNull();
  });

  it('has nothing to answer once the call is settled', () => {
    const k = check('k', { status: 'complete' });
    expect(panelWait(k, nothing, [k])).toBeNull();
    expect(panelWait(k, { ...nothing, checking: checking({ callId: 'c2', conversationId: 'k2' }) }, [k])).toBeNull();
  });

  it('shows a sub-agent its own question, or its call under a check', () => {
    expect(panelWait(child('a', { approval: { ...approval(), streamId: 'stream-a' } }), nothing, [])).toMatchObject({ kind: 'approval' });
    expect(panelWait(child('a', { checkingCall: checking() }), nothing, [])).toMatchObject({ kind: 'checking' });
    expect(panelWait(child('a'), nothing, [])).toBeNull();
  });
});

describe('checkMessages', () => {
  it('says which question is the first and which was asked again, and leaves the replies alone', () => {
    const user = (text: string): Message => ({ role: 'user', text });
    const reply = (text: string): Message => ({ role: 'assistant', text });
    const answer = reply('ALLOW');
    const said = checkMessages([user('Judge this'), answer, user('Again'), reply('VERDICT: ALLOW')]);
    expect(said.map((m) => m.fromAgentNote)).toEqual([
      'What auto mode asked the check',
      undefined,
      "Asked again, because the reply couldn't be read",
      undefined,
    ]);
    expect(said.map((m) => m.fromAgent)).toEqual([true, undefined, true, undefined]);
    expect(said[1]).toBe(answer);
    expect(checkMessages([])).toEqual([]);
  });
});
