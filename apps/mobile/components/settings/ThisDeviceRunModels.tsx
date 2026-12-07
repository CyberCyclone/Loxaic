import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Switch } from '@/components/ui/switch';
import { useDeviceNode } from '@/hooks/useDeviceNode';
import { nodeStatusLine } from '@/lib/devices';

/**
 * "Run models on this device" (#371): a switch on this desktop, kept in its
 * own config, so it lives under This device rather than with your account's
 * devices. Null where this machine cannot run models for its server (off the
 * desktop, or a desktop that is itself the server).
 *
 * It answers from the main process, so it stays usable while the server is
 * down: switching this machine's own node off is a local action.
 */
export function ThisDeviceRunModels() {
  const { node, setEnabled } = useDeviceNode();
  if (!node?.available) return null;
  return (
    <VStack space="sm" className="rounded-md border border-border bg-card p-3">
      <HStack space="sm" className="items-center">
        <Switch
          testID="devices.thisDevice.runModels"
          value={node.enabled}
          onValueChange={(on) => { void setEnabled(on); }}
        />
        <Text size="sm" className="min-w-0 flex-1 shrink text-foreground">
          Run models on this device
        </Text>
      </HStack>
      <Text testID="devices.thisDevice.status" size="2xs" className="text-muted-foreground">
        {nodeStatusLine(node)}
      </Text>
      <Text size="2xs" className="text-muted-foreground">
        Its models are yours to use. Offer them to everyone under Your account → Your devices once it has connected.
      </Text>
    </VStack>
  );
}

/** Whether `ThisDeviceRunModels` has anything to show, for the menu's rows. */
export function useRunModelsAvailable(): boolean {
  return useDeviceNode().node?.available === true;
}
