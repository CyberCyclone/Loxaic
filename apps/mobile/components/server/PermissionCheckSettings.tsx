import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import type { InferenceSettings, ModelInfo } from '@loxaic/api-client';
import type { ThinkingLevel } from '@loxaic/types';
import { ReviewerChoice } from '@/components/settings/ReviewerChoice';

const TIMEOUTS: { ms: number; label: string }[] = [
  { ms: 30_000, label: '30 s' },
  { ms: 60_000, label: '1 min' },
  { ms: 90_000, label: '90 s' },
  { ms: 180_000, label: '3 min' },
];

interface PermissionCheckSettingsProps {
  settings: InferenceSettings;
  models: readonly ModelInfo[];
  onUseRunModel: () => void;
  onPickModel: () => void;
  onEffort: (effort: ThinkingLevel | null) => void;
  onTimeout: (ms: number) => void;
  unavailable?: boolean;
}

/**
 * Admin: what auto mode's permission check runs on (apps/server/src/
 * permissions/check.ts) for someone who chose nothing themselves
 * (CheckinsPage). The run's own model is the default: the check is a prompt of
 * its own whichever model reads it, but on a single-GPU llama.cpp host loading
 * another can unload the model the run is using. Never one on a person's
 * device, which this setting would hand to everybody.
 */
export function PermissionCheckSettings({
  settings,
  models,
  onUseRunModel,
  onPickModel,
  onEffort,
  onTimeout,
  unavailable = false,
}: PermissionCheckSettingsProps) {
  const model = settings.permissionCheckModel ?? null;
  const timeout = settings.permissionCheckTimeoutMs;
  // Set on the server's own command line, so the API refuses a change.
  const timeoutPinned = settings.envOverrides.permissionCheckTimeoutMs === true;
  return (
    <VStack testID="inference.permissionCheck" space="xs" className="border-t border-border pt-4">
      <Text size="xs" className="text-muted-foreground">
        Auto mode permission check
      </Text>
      <Text size="xs" className="text-muted-foreground">
        In auto mode, a command that is not read-only and that no rule covers is checked by a model before it
        runs, wherever the workspace is not sealed off. This is the default for everyone; each person can choose
        their own under Approvals &amp; progress, including a model on their own device.
      </Text>
      <ReviewerChoice
        model={model}
        effort={settings.permissionCheckEffort}
        models={models}
        onUseDefault={onUseRunModel}
        onPickModel={onPickModel}
        onEffort={onEffort}
        disabled={unavailable}
        testIDPrefix="inference.permissionCheck"
      />
      {model !== null && (
        <Text size="xs" className="text-warning">
          On a single-GPU host, loading a different model may unload the one the run is using.
        </Text>
      )}
      {timeout !== undefined && (
        <>
          <Text testID="inference.permissionCheck.timeoutSummary" size="xs" className="text-muted-foreground">
            If the check takes longer than {TIMEOUTS.find((c) => c.ms === timeout)?.label ?? `${String(Math.round(timeout / 1000))} s`}, the
            command asks instead.
          </Text>
          {timeoutPinned && (
            <Text testID="inference.permissionCheck.timeoutPinned" size="xs" className="text-muted-foreground">
              Set to {String(Math.round(timeout / 1000))} s by PERMISSION_CHECK_TIMEOUT_MS on the server.
            </Text>
          )}
          <HStack space="xs" className="flex-wrap">
            {TIMEOUTS.map((choice) => {
              const selected = timeout === choice.ms;
              return (
                <Pressable
                  key={choice.ms}
                  testID={`inference.permissionCheck.timeout.${String(choice.ms)}`}
                  disabled={unavailable || timeoutPinned}
                  onPress={() => { onTimeout(choice.ms); }}
                  className={`rounded-full px-3 py-1.5 ${selected ? 'bg-primary/15' : 'bg-muted'} ${unavailable || timeoutPinned ? 'opacity-40' : ''}`}
                >
                  <Text size="sm" className={selected ? 'text-primary' : 'text-muted-foreground'}>
                    {choice.label}
                  </Text>
                </Pressable>
              );
            })}
          </HStack>
        </>
      )}
    </VStack>
  );
}
