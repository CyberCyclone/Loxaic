import type { PermissionCheckNote } from '@loxaic/api-client';
import { checkModelName } from './permissionBar';
import type { CheckingCall, PendingApproval } from './pendingWaits';
import type { SubAgentView } from './subAgents';
import type { Message } from './types';

/**
 * Auto mode's permission check as a person can act on it: watch it, stop it,
 * answer the call themselves, or have it checked again on another model.
 */

/** What a thread's one bar above the composer is about: a question, or a call
 * still being checked; the run's own, or a sub-agent's (`child`). */
export type ShownWait =
  | { kind: 'approval'; wait: PendingApproval; child: SubAgentView | null }
  | { kind: 'checking'; wait: CheckingCall; child: SubAgentView | null };

/**
 * One bar at a time, the run's own first: it is the one the composer's Stop is
 * already about. Of the sub-agents', a question comes before a check, which
 * may yet decide without anyone.
 */
export function shownWait(input: {
  approval: PendingApproval | null;
  checking: CheckingCall | null;
  approvalChild: SubAgentView | null;
  checkingChild: SubAgentView | null;
  /** Whether this person may answer: a viewer is shown no bar for a check. */
  canAct: boolean;
}): ShownWait | null {
  const { approval, checking, approvalChild, checkingChild, canAct } = input;
  if (approval) return { kind: 'approval', wait: approval, child: null };
  if (checking) return canAct && takesAnswer(checking) ? { kind: 'checking', wait: checking, child: null } : null;
  if (approvalChild?.approval) return { kind: 'approval', wait: approvalChild.approval, child: approvalChild };
  if (checkingChild?.checkingCall && canAct && takesAnswer(checkingChild.checkingCall)) {
    return { kind: 'checking', wait: checkingChild.checkingCall, child: checkingChild };
  }
  return null;
}

/** Whether two bars would be about the same call of the same run. The thread's
 * is left out while an open panel over it already asks. */
export function sameWait(a: ShownWait | null, b: ShownWait | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.wait.callId === b.wait.callId &&
    (a.child?.conversation_id ?? null) === (b.child?.conversation_id ?? null)
  );
}

/** An older server says only that a check is under way, and takes no answer
 * until it has ended. */
export function takesAnswer(call: CheckingCall): boolean {
  return call.args !== undefined;
}

/** Whether a check gave no verdict, so that checking again may help. One that
 * asked on purpose has said what it thinks, and the question stands. */
export function canRecheck(check: PermissionCheckNote | undefined): boolean {
  return check !== undefined && check.outcome !== 'ask';
}

/** A check's transcript, its questions said to be what they are: the server
 * wrote them, and the second only because the first reply could not be read. */
export function checkMessages(msgs: readonly Message[]): Message[] {
  const first = msgs.find((m) => m.role === 'user');
  return msgs.map((m) =>
    m.role === 'user'
      ? { ...m, fromAgent: true, fromAgentNote: m === first ? 'What auto mode asked the check' : "Asked again, because the reply couldn't be read" }
      : m,
  );
}

/** Who may change the model: the run's sender alone, whose access it runs
 * under and whose choice it is. */
export function canChangeReviewer(wait: { granterUserId?: string }, viewerUserId: string | null | undefined): boolean {
  return wait.granterUserId !== undefined && wait.granterUserId === viewerUserId;
}

/** "Checking with Qwen4 35B · Low effort", or that it is only starting. */
export function checkingWith(call: Pick<CheckingCall, 'model' | 'effort'>): string {
  const who = checkModelName(call);
  return who ? `Checking with ${who}` : 'Starting the check…';
}

/**
 * The wait a panel is about. A sub-agent's: its own question, or its call
 * being checked. A permission check's: the call it is judging, or the question
 * it left, while either is still open; none once the call has been settled, or
 * for an older check of a call since checked again.
 */
export function panelWait(
  view: SubAgentView,
  own: { approval: PendingApproval | null; checking: CheckingCall | null },
  all: readonly SubAgentView[],
): ShownWait | null {
  if (view.role !== 'check') {
    if (view.approval) return { kind: 'approval', wait: view.approval, child: view };
    if (view.checkingCall && takesAnswer(view.checkingCall)) return { kind: 'checking', wait: view.checkingCall, child: view };
    return null;
  }
  const holders = [
    { approval: own.approval, checking: own.checking, child: null },
    ...all
      .filter((s) => s.status === 'running')
      .map((s) => ({ approval: s.approval ?? null, checking: s.checkingCall ?? null, child: s })),
  ];
  for (const { checking, child } of holders) {
    if (checking?.conversationId === view.conversation_id) return { kind: 'checking', wait: checking, child };
  }
  // The newest check of the call is the one the question came from.
  const newest = all
    .filter((s) => s.role === 'check' && s.call_id === view.call_id)
    .sort((a, b) => b.started_at - a.started_at)
    .at(0);
  if (newest?.conversation_id !== view.conversation_id) return null;
  for (const { approval, child } of holders) {
    if (approval?.check && approval.callId === view.call_id) return { kind: 'approval', wait: approval, child };
  }
  return null;
}
