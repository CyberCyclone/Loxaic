import { VStack } from '@/components/ui/vstack';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { Switch } from '@/components/ui/switch';
import { Button, ButtonText } from '@/components/ui/button';
import type { NotificationTransportSettings } from '@loxaic/api-client';
import { TRANSPORT_COPY, canToggleTransport, webPushBlockedReason } from '@/lib/notificationTransports';

interface NotificationTransportSettingsProps {
  settings: NotificationTransportSettings;
  busy: boolean;
  onEnabledChange: (field: 'expoPush' | 'webPush' | 'ntfy', enabled: boolean) => void;
  onGenerateKeys: (regenerate: boolean) => void;
}

/**
 * Which transports this deployment may send notifications through, admin only.
 *
 * Separate from **Settings → Notifications**, which is a person's own switches:
 * those decide whether *you* are told, and these decide whether *this server* may
 * send at all — each transport is a third party the notification travels through,
 * so the choice is the operator's. The person's screen reports what these are,
 * which is why a device can be perfectly registered and still hear nothing.
 */
export function NotificationTransportSettings({
  settings,
  busy,
  onEnabledChange,
  onGenerateKeys,
}: NotificationTransportSettingsProps) {
  const blocked = webPushBlockedReason(settings);
  return (
    <VStack space="md">
      <Text size="xs" className="text-muted-foreground">
        Notifications
      </Text>
      <Text size="2xs" className="text-muted-foreground">
        Each transport is a way for a notification to leave this server and reach a closed device. Turn on only what you
        want; a person’s own switches in Settings → Notifications decide whether they are told.
      </Text>

      {(['expoPush', 'webPush', 'ntfy'] as const).map((field) => (
        <VStack key={field} space="xs">
          <HStack space="sm" className="items-center">
            <Switch
              testID={`server.notifications.${field}.toggle`}
              value={settings[field]}
              onValueChange={(next) => { onEnabledChange(field, next); }}
              isDisabled={busy || !canToggleTransport(settings, field)}
            />
            <Text size="sm" className="min-w-0 shrink text-foreground">
              {TRANSPORT_COPY[field].label}
            </Text>
          </HStack>
          <Text size="2xs" className="text-muted-foreground">
            {TRANSPORT_COPY[field].copy}
          </Text>
          {settings.envOverrides[field] && (
            <Text size="2xs" className="text-muted-foreground">
              Set by an environment variable on this server; it cannot be changed here.
            </Text>
          )}
          {field === 'webPush' && blocked && (
            <Text testID="server.notifications.webPushBlocked" size="2xs" className="text-warning">
              {blocked}
            </Text>
          )}
        </VStack>
      ))}

      <VStack space="xs">
        <Text size="2xs" className="text-muted-foreground">
          Web Push keys
        </Text>
        <Text testID="server.notifications.vapidState" size="2xs" className="text-muted-foreground">
          {settings.hasVapidKeys
            ? `This server has keys${settings.vapidSubject ? ` and signs as ${settings.vapidSubject}` : ''}.`
            : 'No keys yet. They are generated the first time Web Push is turned on.'}
        </Text>
        {/* Replacing keys invalidates every subscription browsers already hold,
            so it is a separate button and not something a switch does. */}
        <Button
          testID="server.notifications.vapid.generate"
          size="sm"
          variant="outline"
          isDisabled={busy}
          onPress={() => { onGenerateKeys(settings.hasVapidKeys); }}
        >
          <ButtonText>{settings.hasVapidKeys ? 'Replace keys' : 'Generate keys'}</ButtonText>
        </Button>
      </VStack>
    </VStack>
  );
}
