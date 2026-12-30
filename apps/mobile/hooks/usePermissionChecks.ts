import { useCallback, useMemo, useState } from 'react';
import type { PendingApproval, CheckingCall } from '@/lib/pendingWaits';
import { canChangeReviewer, canRecheck, panelWait, sameWait, shownWait, type ShownWait } from '@/lib/permissionChecks';
import { useSession } from '@/lib/session';
import { SHEET_EXIT_MS } from '@/lib/sheetExit';
import { subAgentCounterSince } from '@/lib/subAgents';
import type { useSubAgents } from './useSubAgents';

/** What can be done about one wait: the props a bar takes. Those left out are
 * not on offer. */
export interface WaitActions {
  onAllow: () => void;
  onAllowAlways: () => void;
  onDeny: () => void;
  /** Check the call again, on the same model. */
  onRetry?: () => void;
  /** Choose another model or effort, then check again. */
  onChange?: () => void;
  /** Open the check itself. */
  onOpen?: () => void;
  /** Stop the check and be asked instead. */
  onStop?: () => void;
  stopping: boolean;
}

/** One wait and what can be done about it. */
export interface WaitView {
  shown: ShownWait;
  actions: WaitActions;
  /** When the check began, once its own conversation is known. */
  checkSince?: number;
}

/**
 * Auto mode's permission check on one thread's screen: which call to show
 * above the composer, what can be done about it, and the sheet that changes
 * the model. The same for chat, the agent and a routine's chats.
 */
export function usePermissionChecks(input: {
  conversationId: string | null;
  subAgents: ReturnType<typeof useSubAgents>;
  approval: PendingApproval | null;
  checking: CheckingCall | null;
  canAct: boolean;
  approve: (callId: string) => void;
  allowAlways: (callId: string) => void;
  deny: (callId: string) => void;
  retry: (callId: string) => void;
}) {
  const { conversationId, subAgents, approval, checking, canAct, approve, allowAlways, deny, retry } = input;
  const { user } = useSession();
  const viewer = user?.id;
  /** The call the change sheet is open for, and the thread it is on. Held as
   * it was when opened: the check may end while the person is choosing. */
  const [changing, setChanging] = useState<{ conversationId: string; callId: string; childId: string | null } | null>(null);

  const shown = shownWait({
    approval,
    checking,
    approvalChild: subAgents.approvalChild,
    checkingChild: subAgents.checkingChild,
    canAct,
  });

  const { answer, recheck, stop, isStopping, open, panel } = subAgents;
  const closePanel = panel.close;
  const recheckCall = useCallback(
    (callId: string, childId: string | null) => {
      if (childId) recheck(childId);
      else retry(callId);
    },
    [recheck, retry],
  );

  const viewOf = (target: ShownWait | null, inPanel: boolean): WaitView | null => {
    if (!target) return null;
    const { wait } = target;
    const childId = target.child?.conversation_id ?? null;
    const checkId = target.kind === 'checking' ? target.wait.conversationId : undefined;
    const again = target.kind === 'checking' || canRecheck(target.wait.check);
    const change = () => {
      if (!conversationId) return;
      const next = { conversationId, callId: wait.callId, childId };
      if (!inPanel) {
        setChanging(next);
        return;
      }
      // One sheet at a time: the panel goes first.
      closePanel();
      setTimeout(() => { setChanging(next); }, SHEET_EXIT_MS);
    };
    const actions: WaitActions = {
      onAllow: () => { if (childId) answer(childId, true); else approve(wait.callId); },
      onAllowAlways: () => { if (childId) answer(childId, true, true); else allowAlways(wait.callId); },
      onDeny: () => { if (childId) answer(childId, false); else deny(wait.callId); },
      ...(canAct && target.kind === 'approval' && again ? { onRetry: () => { recheckCall(wait.callId, childId); } } : {}),
      ...(canAct && again && canChangeReviewer(wait, viewer) ? { onChange: change } : {}),
      // Neither in the check's own panel: it is open, and its header has Stop.
      ...(checkId && checkId !== panel.view?.conversation_id
        ? { onStop: () => { stop(checkId); }, onOpen: () => { open(checkId); } }
        : {}),
      stopping: checkId !== undefined && isStopping(checkId),
    };
    const check = checkId ? subAgents.all?.find((s) => s.conversation_id === checkId) : undefined;
    return { shown: target, actions, ...(check ? { checkSince: subAgentCounterSince(check) } : {}) };
  };

  const closeChange = useCallback(() => { setChanging(null); }, []);
  const checkAgain = useCallback(() => {
    if (changing) recheckCall(changing.callId, changing.childId);
    setChanging(null);
  }, [changing, recheckCall]);
  const change = useMemo(
    // Another thread's sheet has no business over this one.
    () => ({
      conversationId: changing?.conversationId === conversationId ? conversationId : null,
      onClose: closeChange,
      onSaved: checkAgain,
    }),
    [changing, conversationId, closeChange, checkAgain],
  );

  const inPanel = canAct && panel.view ? panelWait(panel.view, { approval, checking }, subAgents.all ?? []) : null;
  return {
    /** The one wait to show above the composer, or null. Not one the open
     * panel already asks about: a check's panel is about the thread's call. */
    bar: viewOf(sameWait(shown, inPanel) ? null : shown, false),
    /** The same for the open panel, whichever sub-agent or check it shows. */
    panel: viewOf(inPanel, true),
    /** For `ChangeCheckSheet`. */
    change,
  };
}
