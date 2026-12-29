import { useEffect, useState } from 'react';
import { Keyboard, Platform, ScrollView, useWindowDimensions } from 'react-native';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Button, ButtonText } from '@/components/ui/button';
import { ApprovalActions, offersAllowAlways } from '@/components/agent/ApprovalActions';
import { ApprovalNotes, ApprovalRequestLine } from '@/components/agent/ApprovalNotes';
import { CheckAgainActions } from '@/components/agent/CheckAgainActions';
import { ToolApprovalSheet } from '@/components/agent/ToolApprovalSheet';
import type { WaitDeadline } from '@/lib/pendingWaits';
import { permissionBarView } from '@/lib/permissionBar';
import { useSession } from '@/lib/session';
import { toolSummary } from '@/lib/streamMessages';
import { revealHidden } from '@/lib/toolDetails';
import type { PermissionCheckNote, PermissionMode } from '@loxaic/api-client';

interface PermissionBarProps {
  tool: string;
  args: Record<string, unknown>;
  deadline?: WaitDeadline;
  /** The asking run's mode and the user whose "Allow always" the server
   * records, both from the approval itself — see `permissionBarView`. */
  mode?: PermissionMode;
  granterUserId?: string;
  /** The selector, so the bar can say when the run is in another mode. */
  selectorMode?: PermissionMode;
  /** For `bash`: the command rules "Allow always" records, and why auto
   * mode's permission check asked — both from the approval itself. */
  rules?: string[];
  check?: PermissionCheckNote;
  /** Why the command rules ask, from the approval itself. */
  askReason?: string;
  onAllow: () => void;
  /** Approves this call and stops the tool asking (#266). Offered only when
   * given, and only to the person it would be recorded for. */
  onAllowAlways?: () => void;
  onDeny: () => void;
  /**
   * Who is asking, when it is not the run on screen: a sub-agent's
   * description. Shown above the request, so a prompt that appears under the
   * parent's thread says which agent wants to run the tool.
   */
  source?: string;
  /** `agent.permission` unless a second bar can be on screen with it — the
   * one inside a sub-agent's panel. */
  testIDBase?: string;
  /** Offer the Details sheet (#267). Not where the bar is itself a sheet's
   * footer — sheets never stack; the call's card above it expands instead. */
  detailsSheet?: boolean;
  /** The answers' ids where they predate the bar (chat's, from its sheet);
   * `<testIDBase>.deny` and so on otherwise. */
  ids?: { deny: string; allow: string; allowAlways: string; rule: string };
  denyLabel?: string;
  /** What the model said alongside the call, for the Details sheet. */
  reason?: string;
  /** An answer was sent and the server has not confirmed it yet. */
  answering?: boolean;
  /** For a check that gave no verdict: check the call again, or choose the
   * model and effort first (`usePermissionChecks`). */
  onRetry?: () => void;
  onChange?: () => void;
}

/** How much of the window the notes may take before they scroll. The check can
 * write several long lines, and the answers under them have to stay on screen. */
const NOTES_MAX_SHARE = 0.3;

export function PermissionBar({
  tool,
  args,
  deadline,
  mode,
  granterUserId,
  selectorMode,
  rules,
  check,
  askReason,
  onAllow,
  onAllowAlways,
  onDeny,
  source,
  testIDBase = 'agent.permission',
  detailsSheet = true,
  ids,
  denyLabel,
  reason,
  answering = false,
  onRetry,
  onChange,
}: PermissionBarProps) {
  const { user } = useSession();
  const { height } = useWindowDimensions();
  const view = permissionBarView({ tool, mode, granterUserId, rules, check, askReason }, user?.id, selectorMode);
  const offerAlways = offersAllowAlways(view, onAllowAlways);
  // The bar is keyed by the question, so this starts closed for each new one.
  const [detailsOpen, setDetailsOpen] = useState(false);
  // One line of what the call does, two at most; the whole of it is a tap
  // away in the Details sheet (#267). Hidden characters shown, as there.
  const summary = revealHidden(toolSummary(tool, args));
  // On a phone the keyboard leaves about a hundred points between the header
  // and the composer, and the bar's buttons were cut off below it: a run
  // parked on a question nobody could reach the answer to. The prompt is what
  // needs attention, so the keyboard goes; whatever was typed stays. Not on the
  // web, where this would take focus from someone typing ahead at a desk.
  useEffect(() => {
    if (Platform.OS !== 'web') Keyboard.dismiss();
  }, []);
  const answer = (fn: () => void) => () => {
    setDetailsOpen(false);
    fn();
  };
  return (
    <VStack
      testID={`${testIDBase}.bar`}
      space="xs"
      className={
        view.risk?.level === 'high'
          ? 'border-t border-destructive/40 bg-destructive-soft px-4 py-3'
          : 'border-t border-warning/30 bg-warning/10 px-4 py-3'
      }
    >
      {source ? (
        <Text testID={`${testIDBase}.source`} size="xs" className="font-medium text-warning">
          Sub-agent · {source}
        </Text>
      ) : null}
      <ApprovalRequestLine
        testID={`${testIDBase}.summary`}
        tool={tool}
        view={view}
        source={source}
        summary={summary === '{}' ? undefined : summary}
      />
      <ScrollView
        testID={`${testIDBase}.notes`}
        style={{ maxHeight: Math.round(height * NOTES_MAX_SHARE), flexGrow: 0 }}
        nestedScrollEnabled
      >
        <VStack space="xs">
          <ApprovalNotes view={view} offerAlways={offerAlways} deadline={deadline} testIDBase={testIDBase} />
        </VStack>
      </ScrollView>
      <CheckAgainActions onRetry={onRetry} onChange={onChange} disabled={answering} testIDBase={testIDBase} />
      {answering ? (
        <Text testID={`${testIDBase}.answering`} size="xs" className="text-muted-foreground">
          Sending your answer…
        </Text>
      ) : null}
      <ApprovalActions
        view={view}
        onAllow={onAllow}
        onAllowAlways={onAllowAlways}
        onDeny={onDeny}
        disabled={answering}
        denyLabel={denyLabel}
        ids={
          ids ?? {
            deny: `${testIDBase}.deny`,
            allow: `${testIDBase}.allow`,
            allowAlways: `${testIDBase}.allowAlways`,
            rule: `${testIDBase}.rule`,
          }
        }
        leading={
          detailsSheet ? (
            // Reading, not answering: stays enabled offline.
            <Button
              testID={`${testIDBase}.details`}
              variant="link"
              size="sm"
              className="mr-auto"
              onPress={() => { setDetailsOpen(true); }}
            >
              <ButtonText>Details</ButtonText>
            </Button>
          ) : null
        }
      />
      {detailsSheet ? (
        <ToolApprovalSheet
          open={detailsOpen}
          onClose={() => { setDetailsOpen(false); }}
          testIDBase={`${testIDBase}.sheet`}
          tool={tool}
          args={args}
          source={source}
          reason={reason}
          denyLabel={denyLabel}
          deadline={deadline}
          mode={mode}
          selectorMode={selectorMode}
          granterUserId={granterUserId}
          rules={rules}
          check={check}
          askReason={askReason}
          onAllow={answer(onAllow)}
          onAllowAlways={onAllowAlways ? answer(onAllowAlways) : undefined}
          onDeny={answer(onDeny)}
          answering={answering}
        />
      ) : null}
    </VStack>
  );
}
