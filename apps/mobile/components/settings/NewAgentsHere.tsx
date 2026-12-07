import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Switch } from '@/components/ui/switch';
import { useLocalExecutor } from '@/hooks/useLocalExecutor';
import { TRUNCATE_TEXT } from '@/lib/truncate';

/**
 * This device → "New agents run on this computer": whether a new agent
 * conversation here starts in a new folder in this computer's Loxaic folder,
 * with no sandbox, instead of on the server. Kept by this desktop (its own
 * executor store), so a phone signed in to the same account is not changed.
 */
export function NewAgentsHere() {
  const local = useLocalExecutor();
  if (!local.available) return null;
  const folder = local.defaultFolder;
  return (
    <VStack space="sm" className="rounded-md border border-border bg-card p-3">
      <HStack space="sm" className="items-center">
        <Switch
          testID="settings.device.newAgentsHere"
          value={local.newAgentsHere && folder !== null}
          isDisabled={folder === null}
          onValueChange={(on) => { void local.setNewAgentsHere(on); }}
        />
        <Text size="sm" className="min-w-0 flex-1 shrink text-foreground">
          New agents run on this computer, with no sandbox
        </Text>
      </HStack>
      <Text testID="settings.device.defaultFolder" size="2xs" className="text-muted-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
        {folder
          ? `Each in a new folder in ${folder}.`
          : 'Its Loxaic folder was removed from the folders it may use, so new agents run on the server.'}
      </Text>
      <Text size="2xs" className="text-muted-foreground">
        Commands run as you. In Auto mode, anything not read-only is checked before it runs.
      </Text>
    </VStack>
  );
}
