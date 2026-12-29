import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import type { InferenceSettings, ModelInfo } from '@loxaic/api-client';
import type { ThinkingLevel } from '@loxaic/types';
import { ReviewerChoice } from '@/components/settings/ReviewerChoice';

interface PermissionCheckSettingsProps {
  settings: InferenceSettings;
  models: readonly ModelInfo[];
  onUseRunModel: () => void;
  onPickModel: () => void;
  onEffort: (effort: ThinkingLevel | null) => void;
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
  unavailable = false,
}: PermissionCheckSettingsProps) {
  const model = settings.permissionCheckModel ?? null;
  return (
    <VStack testID="inference.permissionCheck" space="xs" className="border-t border-border pt-4">
      <Text size="xs" className="text-muted-foreground">
        Auto mode permission check
      </Text>
      <Text size="xs" className="text-muted-foreground">
        In auto mode, a command that is not read-only is checked by a model before it runs, even when a rule
        allows it, wherever the workspace is not sealed off. This is the default for everyone; each person can
        choose their own under Approvals &amp; progress, including a model on their own device.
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
    </VStack>
  );
}
