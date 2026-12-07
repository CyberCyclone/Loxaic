import { useEffect, useState } from 'react';
import { ScrollView } from 'react-native';
import { VStack } from '@/components/ui/vstack';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Badge, BadgeText } from '@/components/ui/badge';
import { Input, InputField } from '@/components/ui/input';
import { Button, ButtonText, ButtonSpinner } from '@/components/ui/button';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { ChangePasswordForm } from '@/components/account/ChangePasswordForm';
import { ShareTimeZoneToggle } from '@/components/settings/ShareTimeZoneToggle';
import { usePrefs } from '@/hooks/usePrefs';
import { describeRequestError, useServerReachable } from '@/lib/connection';
import { useSession } from '@/lib/session';
import { TRUNCATE_TEXT } from '@/lib/truncate';

/**
 * Who you are signed in as, your password, and what your messages say about
 * you (the time zone).
 *
 * The account's name is the one everyone on the server sees, and the same on
 * every device: it used to be a separate per-device display name. The email
 * answers "which account am I in?" on a shared server.
 */
export function AccountPage() {
  const { user, isAdmin, renameAccount } = useSession();
  const { prefs, busy, save } = usePrefs();
  const reachable = useServerReachable();
  const [name, setName] = useState(user?.name ?? '');
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  // Follows the session's user when it changes (a save here, a sign-in), unless
  // something is being typed. A rename on another device shows after the next
  // sign-in or app start: nothing refreshes the session for it.
  const stored = user?.name ?? '';
  const [baseline, setBaseline] = useState(stored);
  useEffect(() => {
    if (name === baseline) setName(stored);
    setBaseline(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);
  const changed = name.trim() !== stored && name.trim().length > 0;

  const saveName = async () => {
    setSaving(true);
    setNameError(null);
    try {
      await renameAccount(name);
    } catch (err) {
      setNameError(describeRequestError(err, "Couldn't save your name"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <VStack className="h-full flex-1">
      <SettingsPageHeader page="account" />
      <ScrollView testID="account.scroll" className="flex-1">
        <VStack space="xl" className="w-full max-w-[560px] p-4">
          <VStack space="xs" className="rounded-md border border-border bg-card p-4">
            <HStack space="sm" className="min-w-0 items-center">
              <Text testID="account.name" className="min-w-0 shrink font-medium text-foreground" style={TRUNCATE_TEXT}>
                {stored}
              </Text>
              {isAdmin && (
                <Badge testID="account.role" variant="outline" className="shrink-0">
                  <BadgeText>Admin</BadgeText>
                </Badge>
              )}
            </HStack>
            <Text testID="account.email" size="sm" className="min-w-0 text-muted-foreground" style={TRUNCATE_TEXT}>
              {user?.email ?? ''}
            </Text>
          </VStack>

          <VStack space="sm">
            <Heading size="sm" className="text-foreground">
              Name
            </Heading>
            <Text size="xs" className="text-muted-foreground">
              What everyone on this server sees you as, on every device.
            </Text>
            <HStack space="sm" className="items-center">
              <Input className="min-w-0 flex-1 border-border bg-card">
                <InputField
                  testID="account.name.input"
                  value={name}
                  maxLength={80}
                  onChangeText={(v) => {
                    setName(v);
                    setNameError(null);
                  }}
                />
              </Input>
              <Button
                testID="account.name.save"
                size="sm"
                className="shrink-0 bg-primary"
                isDisabled={!changed || saving || !reachable}
                onPress={() => { void saveName(); }}
              >
                {saving ? <ButtonSpinner /> : <ButtonText className="text-primary-foreground">Save</ButtonText>}
              </Button>
            </HStack>
            {nameError && (
              <Text testID="account.name.error" size="xs" className="text-destructive">
                {nameError}
              </Text>
            )}
          </VStack>

          <VStack space="md">
            <Heading size="sm" className="text-foreground">
              Password
            </Heading>
            <ChangePasswordForm />
          </VStack>

          {prefs?.shareTimeZone !== undefined && (
            <VStack space="md">
              <Heading size="sm" className="text-foreground">
                Privacy
              </Heading>
              <ShareTimeZoneToggle
                value={prefs.shareTimeZone}
                onChange={(v) => { save({ shareTimeZone: v }); }}
                disabled={busy || !reachable}
              />
            </VStack>
          )}
        </VStack>
      </ScrollView>
    </VStack>
  );
}
