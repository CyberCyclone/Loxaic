import { useEffect, useState } from 'react';
import { ScrollView } from 'react-native';
import { sendTestNotification } from '@loxaic/api-client';
import { Box } from '@/components/ui/box';
import { VStack } from '@/components/ui/vstack';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Button, ButtonText } from '@/components/ui/button';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { usePrefs } from '@/hooks/usePrefs';
import { useServerReachable } from '@/lib/connection';
import { usePushRegistration } from '@/hooks/usePushRegistration';
import {
  testButtonLabel,
  testCooldownUntil,
  testErrorCopy,
  testResultCopy,
  testSecondsLeft,
} from '@/lib/notificationTest';

/**
 * Notifications: what tells you about your runs, and how much of it leaves this
 * server.
 *
 * Two different switches are on this screen and it is worth being clear about
 * which is which:
 *
 * - **Yours** (`user_prefs.notify*`), which decide whether you are told. They
 *   save on the server, so they are disabled while it cannot be reached.
 * - **The operator's**, which decide whether this deployment may send at all:
 *   whether Expo push, Web Push or ntfy is switched on, and by whom the
 *   notification's text may travel. Those are admin settings (`/v1/admin/
 *   settings/notifications`); this screen only reports what they are, because a
 *   person who has switched everything on and hears nothing needs to know why.
 *
 * The OS permission row is the third thing, and the only one that is not a
 * server call: a phone or browser that has not been allowed to post
 * notifications shows nothing however every switch above is set.
 */
export function NotificationsPage() {
  const { prefs, loading, busy, save } = usePrefs();
  const reachable = useServerReachable();
  const locked = busy || !reachable;
  const push = usePushRegistration();

  const body = () => {
    if (loading) {
      return (
        <Box className="flex-1 items-center justify-center p-6">
          <Spinner />
        </Box>
      );
    }
    if (!prefs) {
      return (
        <Text testID="notifications.unavailable" size="sm" className="p-4 text-muted-foreground">
          These settings could not be loaded. Check the connection to the server.
        </Text>
      );
    }
    const enabled = prefs.notifyEnabled ?? true;
    return (
      <VStack space="lg" className="p-4">
        <Text size="xs" className="text-muted-foreground">
          Loxaic tells you when a chat finishes, and when a run stops and is waiting for you. Push
          notifications reach a device that is closed; the dot on a thread in your list does not need
          any of this to work.
        </Text>

        <Toggle
          testID="notifications.enabled"
          label="Notifications"
          value={enabled}
          disabled={locked}
          onChange={(next) => { save({ notifyEnabled: next }); }}
          copy={
            enabled
              ? 'You are told about the three things below, on the devices registered here.'
              : 'Nothing is sent, whatever the switches below say. Threads in your list still show a dot.'
          }
        />

        {enabled && (
          <>
            <Toggle
              testID="notifications.runFinished"
              label="A chat finished"
              value={prefs.notifyRunFinished ?? true}
              disabled={locked}
              onChange={(next) => { save({ notifyRunFinished: next }); }}
              copy="The moment a run answers, on the device that is not already looking at the thread."
            />
            <Toggle
              testID="notifications.needsYou"
              label="A run is waiting on me"
              value={prefs.notifyNeedsYou ?? true}
              disabled={locked}
              onChange={(next) => { save({ notifyNeedsYou: next }); }}
              copy="A tool that needs your approval, a question about your location, or a plan you were asked to accept."
            />
            <Toggle
              testID="notifications.routines"
              label="A routine finished"
              value={prefs.notifyRoutines ?? true}
              disabled={locked}
              onChange={(next) => { save({ notifyRoutines: next }); }}
              copy="A scheduled routine completed or failed. A routine you stopped yourself never notifies."
            />
            <Toggle
              testID="notifications.previews"
              label="Include what was said"
              value={prefs.notifyPreviews ?? false}
              disabled={locked}
              onChange={(next) => { save({ notifyPreviews: next }); }}
              copy={
                prefs.notifyPreviews ?? false
                  ? 'A notification carries the question, or the last line of the reply.'
                  : 'A notification says only which conversation moved. This is the safer choice: a push is relayed by a third party and stored on the device.'
              }
            />
          </>
        )}

        <VStack space="xs">
          <Text size="xs" className="text-muted-foreground">
            This device
          </Text>
          <Text testID="notifications.device.permission" size="sm" className="text-foreground">
            {push.permissionCopy}
          </Text>
          {push.error && (
            <Text testID="notifications.device.error" size="xs" className="text-destructive">
              {push.error}
            </Text>
          )}
          {/* Not a server call, so it stays enabled offline (apps/mobile/AGENTS.md
              lists what does; asking the operating system is not one of them). */}
          {push.canOpenSettings && (
            <Text
              testID="notifications.device.openSettings"
              size="xs"
              className="text-primary"
              onPress={push.openSettings}
            >
              Open your device settings
            </Text>
          )}
        </VStack>

        <TestNotification reachable={reachable} />

        {push.serverCopy && (
          <VStack space="xs">
            <Text size="xs" className="text-muted-foreground">
              This server
            </Text>
            <Text testID="notifications.server" size="sm" className="text-foreground">
              {push.serverCopy}
            </Text>
            <Text size="xs" className="text-muted-foreground">
              An admin decides whether this server may send notifications at all, and through which
              service. Ask them if you expected push and nothing arrives.
            </Text>
          </VStack>
        )}
      </VStack>
    );
  };

  return (
    <>
      <SettingsPageHeader page="notifications" title="Notifications" />
      <ScrollView className="flex-1" contentContainerStyle={{ flexGrow: 1 }}>
        {body()}
      </ScrollView>
    </>
  );
}

/**
 * "Send a test notification": a push to every device of this person's that the
 * server can reach, to check one arrives without waiting for a run.
 *
 * The server limits how often (`notifications/testLimit.ts`); after a test is
 * sent the button counts down to the next one it would accept, and a refusal
 * shows the server's own sentence. A server call, so disabled offline.
 */
function TestNotification({ reachable }: { reachable: boolean }) {
  const [sending, setSending] = useState(false);
  const [answer, setAnswer] = useState<{ text: string; failed: boolean } | null>(null);
  const [until, setUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (until === null) return;
    const tick = setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= until) setUntil(null);
    }, 1000);
    return () => { clearInterval(tick); };
  }, [until]);

  const left = testSecondsLeft(until, now);
  const send = async () => {
    setSending(true);
    try {
      const result = await sendTestNotification();
      const at = Date.now();
      setNow(at);
      setUntil(testCooldownUntil(result, at));
      setAnswer({ text: testResultCopy(result), failed: false });
    } catch (err) {
      setAnswer({ text: testErrorCopy(err), failed: true });
    } finally {
      setSending(false);
    }
  };

  return (
    <VStack space="xs">
      <Text size="xs" className="text-muted-foreground">
        Test
      </Text>
      <Box className="flex-row">
        <Button
          testID="notifications.test"
          size="sm"
          variant="outline"
          isDisabled={sending || !reachable || left > 0}
          onPress={() => { void send(); }}
        >
          <ButtonText>{testButtonLabel(sending, left)}</ButtonText>
        </Button>
      </Box>
      <Text size="xs" className="text-muted-foreground">
        Sends a notification to every device of yours this server can reach, so you can check one arrives.
      </Text>
      {answer && (
        <Text
          testID="notifications.test.result"
          size="xs"
          className={answer.failed ? 'text-destructive' : 'text-foreground'}
        >
          {answer.text}
        </Text>
      )}
    </VStack>
  );
}

function Toggle({
  testID,
  label,
  value,
  onChange,
  disabled,
  copy,
}: {
  testID: string;
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  copy: string;
}) {
  return (
    <VStack space="xs">
      <HStack space="sm" className="items-center">
        <Switch testID={testID} value={value} onValueChange={onChange} isDisabled={disabled} />
        {/* `min-w-0 shrink`: RN views default to not shrinking, so a long label
            would push the switch off the row (apps/mobile/AGENTS.md). */}
        <Text size="sm" className="min-w-0 shrink text-foreground">
          {label}
        </Text>
      </HStack>
      <Text size="xs" className="text-muted-foreground">
        {copy}
      </Text>
    </VStack>
  );
}
