import { useState } from 'react';
import { ScrollView } from 'react-native';
import { THINKING_LEVELS, type ThinkingLevel } from '@loxaic/types';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Pressable } from '@/components/ui/pressable';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { saveAccountDefaults, useAccountDefaults } from '@/hooks/useAccountDefaults';
import { retryAccountDefaults } from '@/lib/accountDefaults';
import { describeRequestError, useServerReachable } from '@/lib/connection';

const ACCEPT_MODES = [
  { value: 'manual', label: 'Manual', hint: 'Asks before it changes anything' },
  { value: 'auto', label: 'Auto', hint: 'Goes ahead; risky commands are still checked' },
] as const;

/**
 * Your account → New conversations: what a conversation starts with, the
 * same on every device you sign in on. Each choice saves on tap. Against a
 * server too old to keep them, says this device's own are used instead.
 */
export function DefaultsPage() {
  const defaults = useAccountDefaults();
  const reachable = useServerReachable();
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: Parameters<typeof saveAccountDefaults>[0]) => {
    setError(null);
    try {
      await saveAccountDefaults(patch);
    } catch (err) {
      setError(describeRequestError(err, "Couldn't save that"));
    }
  };

  return (
    <VStack className="h-full flex-1">
      <SettingsPageHeader page="defaults" />
      <ScrollView testID="defaults.scroll" style={{ flex: 1, minHeight: 0 }}>
        <VStack space="xl" className="w-full max-w-[560px] p-4">
          {defaults.source === 'loading' ? (
            <Text testID="defaults.loading" size="sm" className="text-muted-foreground">
              Loading your defaults…
            </Text>
          ) : defaults.source === 'failed' ? (
            <VStack space="sm" className="items-start">
              <Text testID="defaults.failed" size="sm" className="text-muted-foreground">
                Couldn&apos;t load your defaults.
              </Text>
              <Pressable
                testID="defaults.retry"
                disabled={!reachable}
                onPress={retryAccountDefaults}
                className={`rounded-md bg-muted px-3 py-1.5 ${reachable ? '' : 'opacity-50'}`}
              >
                <Text size="sm" className="text-foreground">Try again</Text>
              </Pressable>
            </VStack>
          ) : defaults.source === 'device' ? (
            <Text testID="defaults.unsupported" size="sm" className="text-muted-foreground">
              This server can&apos;t keep defaults on your account yet, so new conversations here start with this
              device&apos;s own.
            </Text>
          ) : (
            <>
              <VStack space="sm">
                <Heading size="sm" className="text-foreground">
                  When you accept a plan, run it in
                </Heading>
                <HStack space="xs" className="flex-wrap">
                  {ACCEPT_MODES.map((m) => (
                    <Choice
                      key={m.value}
                      testID={`defaults.planAccept.${m.value}`}
                      label={m.label}
                      selected={defaults.planAcceptMode === m.value}
                      disabled={!reachable}
                      onPress={() => { void save({ planAcceptMode: m.value }); }}
                    />
                  ))}
                </HStack>
                <Text size="xs" className="text-muted-foreground">
                  {ACCEPT_MODES.find((m) => m.value === defaults.planAcceptMode)?.hint}
                </Text>
              </VStack>

              <VStack space="sm">
                <Heading size="sm" className="text-foreground">
                  Thinking level
                </Heading>
                <Text size="xs" className="text-muted-foreground">
                  For any chat you haven&apos;t set one for, on models that take one. Set it per chat in the
                  composer&apos;s + menu.
                </Text>
                <HStack space="xs" className="flex-wrap">
                  {/* Off is not offered as a default: a default of None would
                      switch thinking off on every model that takes a level; Off
                      belongs to a chat's own + menu, where the model's own words
                      label it. A stored None (from before this filter) still shows,
                      so the setting is visible and can be moved off it. */}
                  {THINKING_LEVELS
                    .filter((level) => level !== 'None' || defaults.defaultThinkingLevel === 'None')
                    .map((level: ThinkingLevel) => (
                      <Choice
                        key={level}
                        testID={`defaults.thinking.${level}`}
                        label={level === 'None' ? 'Off' : level}
                        selected={defaults.defaultThinkingLevel === level}
                        disabled={!reachable}
                        onPress={() => { void save({ defaultThinkingLevel: level }); }}
                      />
                    ))}
                </HStack>
              </VStack>
            </>
          )}
          {error && (
            <Text testID="defaults.error" size="xs" className="text-destructive">
              {error}
            </Text>
          )}
        </VStack>
      </ScrollView>
    </VStack>
  );
}

function Choice({
  testID,
  label,
  selected,
  disabled,
  onPress,
}: {
  testID: string;
  label: string;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      aria-selected={selected}
      disabled={disabled}
      onPress={onPress}
      className={`rounded-full px-3 py-1.5 ${selected ? 'bg-primary/15' : 'bg-muted'} ${disabled ? 'opacity-50' : ''}`}
    >
      <Text size="sm" className={selected ? 'text-primary' : 'text-muted-foreground'}>
        {label}
      </Text>
    </Pressable>
  );
}
