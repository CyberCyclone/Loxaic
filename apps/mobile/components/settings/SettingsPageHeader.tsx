import { ArrowLeft, X } from 'lucide-react-native';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import type { SettingsPage } from '@/lib/settingsNav';
import { PAGE_SCOPE, PAGE_TITLE, scopeLabel, type SettingsScope } from '@/lib/settingsScopes';
import { useSettingsPanel } from './SettingsPanelContext';

/**
 * The header of a page inside the settings panel: Back to where it was
 * opened from, the page's title, whose setting it is (your account, the host,
 * or this device), the page's own actions, and Close.
 *
 * The scope chip is the point of the panel: a setting that changes the server
 * for everyone never looks like one that only changes yours.
 */
export function SettingsPageHeader({
  page,
  title,
  scope: scopeOverride,
  right,
}: {
  page: SettingsPage;
  /** Defaults to the page's own title. */
  title?: string;
  /** For a page that can be aimed at something else's: Host Models aimed at
   * one of your own devices is yours, not the host's. */
  scope?: SettingsScope;
  right?: React.ReactNode;
}) {
  const panel = useSettingsPanel();
  const scope = scopeOverride ?? PAGE_SCOPE[page];
  return (
    <HStack testID="settings.header" className="h-14 shrink-0 items-center justify-between border-b border-border px-3">
      <HStack space="sm" className="min-w-0 flex-1 items-center">
        <Pressable
          testID="settings.back"
          accessibilityLabel="Back"
          onPress={panel.back}
          className="shrink-0 rounded-sm p-1.5 web:hover:bg-muted/50"
        >
          <Icon as={ArrowLeft} size="md" className="text-foreground" />
        </Pressable>
        <VStack className="min-w-0 flex-1">
          <Text
            testID="settings.header.title"
            className="font-semibold text-foreground"
            numberOfLines={1}
            style={TRUNCATE_TEXT}
          >
            {title ?? PAGE_TITLE[page]}
          </Text>
          <ScopeChip scope={scope} hostName={panel.hostName} />
        </VStack>
      </HStack>
      <HStack space="sm" className="shrink-0 items-center">
        {right}
        {/* Not `settings.close`: the menu stays mounted (hidden) under a
            page, and its Close carries that id. */}
        <Pressable
          testID="settings.page.close"
          accessibilityLabel="Close settings"
          onPress={panel.close}
          className="rounded-sm p-1.5 web:hover:bg-muted/50"
        >
          <Icon as={X} size="md" className="text-foreground" />
        </Pressable>
      </HStack>
    </HStack>
  );
}

export function ScopeChip({ scope, hostName }: { scope: SettingsScope; hostName: string | null }) {
  return (
    <Text
      testID="settings.header.scope"
      size="2xs"
      className={scope === 'host' ? 'text-warning' : 'text-muted-foreground'}
      numberOfLines={1}
      style={TRUNCATE_TEXT}
    >
      {scopeLabel(scope, hostName)}
    </Text>
  );
}
