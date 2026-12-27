import { useEffect } from 'react';
import { Keyboard, Platform } from 'react-native';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { Button, ButtonText } from '@/components/ui/button';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { VStack } from '@/components/ui/vstack';
import type { WaitActions } from '@/hooks/usePermissionChecks';
import { useServerReachable } from '@/lib/connection';
import type { CheckingCall } from '@/lib/pendingWaits';
import { checkingWith } from '@/lib/permissionChecks';
import { toolSummary } from '@/lib/streamMessages';
import { revealHidden } from '@/lib/toolDetails';
import { clampLines } from '@/lib/truncate';

/**
 * A call under auto mode's permission check: which model is judging it, and
 * everything a person can do instead of waiting. The check has no time limit,
 * so this is always here while one runs. How long it has taken is on the run
 * status line above.
 */
export function CheckBar({
  call,
  actions,
  source,
  testIDBase = 'permissionCheck',
}: {
  call: CheckingCall;
  actions: WaitActions;
  /** The sub-agent whose call it is, when it is not the run's own. */
  source?: string;
  testIDBase?: string;
}) {
  const reachable = useServerReachable();
  const answering = call.answeringAt !== undefined;
  const held = !reachable || answering;
  const summary = revealHidden(toolSummary(call.tool, call.args ?? {}));
  // As `PermissionBar`: a phone's keyboard would cover the buttons.
  useEffect(() => {
    if (Platform.OS !== 'web') Keyboard.dismiss();
  }, []);
  return (
    <VStack testID={`${testIDBase}.bar`} space="xs" className="border-t border-border bg-muted px-4 py-3">
      {source ? (
        <Text testID={`${testIDBase}.source`} size="xs" className="font-medium text-foreground">
          Sub-agent · {source}
        </Text>
      ) : null}
      <Text testID={`${testIDBase}.summary`} size="sm" className="text-foreground" numberOfLines={2} style={clampLines(2)}>
        Auto mode is checking <Text size="sm" className="font-mono text-foreground">{call.tool}</Text>
        {summary === '{}' ? null : (
          <>
            {' — '}
            <Text size="sm" className="font-mono text-muted-foreground">{summary}</Text>
          </>
        )}
      </Text>
      <Text testID={`${testIDBase}.model`} size="2xs" className="text-muted-foreground">
        {checkingWith(call)}
      </Text>
      {answering ? (
        <Text testID={`${testIDBase}.answering`} size="xs" className="text-muted-foreground">
          Sending your answer…
        </Text>
      ) : null}
      <DisconnectedNote testID={`${testIDBase}.reconnecting`} />
      <HStack space="sm" className="flex-wrap items-center">
        {actions.onOpen ? (
          // Reading, not answering: stays enabled offline.
          <Button testID={`${testIDBase}.open`} variant="link" size="sm" onPress={actions.onOpen}>
            <ButtonText>Open</ButtonText>
          </Button>
        ) : null}
        {actions.onStop ? (
          <Button testID={`${testIDBase}.stop`} variant="link" size="sm" onPress={actions.onStop} isDisabled={held || actions.stopping}>
            <ButtonText>{actions.stopping ? 'Stopping…' : 'Stop check'}</ButtonText>
          </Button>
        ) : null}
        {actions.onChange ? (
          <Button testID={`${testIDBase}.change`} variant="link" size="sm" onPress={actions.onChange} isDisabled={held}>
            <ButtonText>Change model</ButtonText>
          </Button>
        ) : null}
        <HStack space="sm" className="ml-auto items-center">
          <Button testID={`${testIDBase}.deny`} variant="outline" size="sm" onPress={actions.onDeny} isDisabled={held}>
            <ButtonText>Deny</ButtonText>
          </Button>
          <Button testID={`${testIDBase}.allow`} variant="outline" size="sm" onPress={actions.onAllow} isDisabled={held}>
            <ButtonText>Allow once</ButtonText>
          </Button>
        </HStack>
      </HStack>
    </VStack>
  );
}
