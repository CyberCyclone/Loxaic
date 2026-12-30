import type { ComponentProps } from 'react';
import { CheckBar } from '@/components/agent/CheckBar';
import { PermissionBar } from '@/components/agent/PermissionBar';
import type { WaitView } from '@/hooks/usePermissionChecks';
import { approvalKey } from '@/lib/pendingWaits';

type BarProps = ComponentProps<typeof PermissionBar>;

/**
 * What the run on screen is waiting for a person about, or could be answered
 * about: its question (`PermissionBar`), or the call auto mode is checking
 * (`CheckBar`). One of the two, on every surface and in a sub-agent's panel.
 */
export function WaitBar({
  view,
  testIDBase,
  checkTestIDBase,
  selectorMode,
  inPanel = false,
  ids,
  denyLabel,
  reason,
}: {
  view: WaitView | null;
  testIDBase?: string;
  checkTestIDBase?: string;
  /** A panel already names the sub-agent, and is itself the sheet that the
   * Details would open. */
  inPanel?: boolean;
} & Pick<BarProps, 'selectorMode' | 'ids' | 'denyLabel' | 'reason'>) {
  if (!view) return null;
  const { shown, actions } = view;
  const source = inPanel ? undefined : shown.child?.description;
  if (shown.kind === 'checking') {
    return <CheckBar key={`check:${approvalKey(shown.wait)}`} call={shown.wait} actions={actions} startedAt={view.checkSince} source={source} testIDBase={checkTestIDBase} />;
  }
  const { wait } = shown;
  return (
    <PermissionBar
      // A new question is a new bar: re-rendering one in place could carry a
      // tap meant for the last request onto the next.
      key={approvalKey(wait)}
      testIDBase={testIDBase}
      ids={ids}
      denyLabel={denyLabel}
      detailsSheet={!inPanel}
      tool={wait.tool}
      args={wait.args}
      deadline={wait.deadline}
      source={source}
      reason={reason}
      mode={wait.mode}
      selectorMode={selectorMode}
      granterUserId={wait.granterUserId}
      rules={wait.rules}
      check={wait.check}
      askReason={wait.askReason}
      answering={wait.answeringAt !== undefined}
      onAllow={actions.onAllow}
      onAllowAlways={actions.onAllowAlways}
      onDeny={actions.onDeny}
      onRetry={actions.onRetry}
      onChange={actions.onChange}
    />
  );
}
