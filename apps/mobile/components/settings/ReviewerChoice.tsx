import type { ModelInfo } from '@loxaic/api-client';
import type { ThinkingLevel } from '@loxaic/types';
import { HStack } from '@/components/ui/hstack';
import { Pressable } from '@/components/ui/pressable';
import { Text } from '@/components/ui/text';
import { VStack } from '@/components/ui/vstack';
import { defaultModelLabel, effortView, reviewerModelName, type DefaultSource } from '@/lib/reviewerChoice';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import { PresetChips } from './PresetChips';

/**
 * Which model makes a review, and how hard it thinks: the same two rows for
 * the permission check and the progress review, and for a person's own choice
 * and the server's default. The screen owns the model list it opens.
 */
export function ReviewerChoice({
  model,
  effort,
  models,
  serverModel,
  serverEffort,
  source,
  onUseDefault,
  onPickModel,
  onEffort,
  disabled = false,
  testIDPrefix,
}: {
  model: string | null;
  /** Undefined on a server that has no such setting: the row is left out. */
  effort: ThinkingLevel | null | undefined;
  models: readonly ModelInfo[];
  /** What null falls back to, when the server set something. */
  serverModel?: string | null;
  serverEffort?: ThinkingLevel | null;
  /** Whose setting that fallback is; the server's unless said. */
  source?: DefaultSource;
  onUseDefault: () => void;
  onPickModel: () => void;
  onEffort: (effort: ThinkingLevel | null) => void;
  disabled?: boolean;
  testIDPrefix: string;
}) {
  const used = model ?? serverModel ?? null;
  const listed = used === null ? undefined : models.find((m) => m.id === used);
  const view =
    effort === undefined
      ? null
      : effortView({ effort, thinking: listed?.thinking, serverEffort: model === null ? serverEffort : null, source });
  const chip = (selected: boolean) =>
    `min-w-0 max-w-full rounded-full px-3 py-1.5 ${selected ? 'bg-primary/15' : 'bg-muted'} ${disabled ? 'opacity-40' : ''}`;
  const text = (selected: boolean) => (selected ? 'text-primary' : 'text-muted-foreground');
  return (
    <VStack space="sm">
      <VStack space="xs">
        <Text size="xs" className="text-muted-foreground">
          Model
        </Text>
        <HStack space="xs" className="flex-wrap items-center">
          <Pressable testID={`${testIDPrefix}.runModel`} disabled={disabled} onPress={onUseDefault} className={chip(model === null)}>
            <Text testID={`${testIDPrefix}.defaultModel`} size="sm" className={text(model === null)} numberOfLines={1} style={TRUNCATE_TEXT}>
              {defaultModelLabel(serverModel, models, source)}
            </Text>
          </Pressable>
          <Pressable testID={`${testIDPrefix}.pick`} disabled={disabled} onPress={onPickModel} className={chip(model !== null)}>
            <Text testID={`${testIDPrefix}.model`} size="sm" className={text(model !== null)} numberOfLines={1} style={TRUNCATE_TEXT}>
              {model === null ? 'Another model…' : reviewerModelName(model, models)}
            </Text>
          </Pressable>
        </HStack>
      </VStack>
      {view && (
        <VStack space="xs">
          <Text size="xs" className="text-muted-foreground">
            Effort
          </Text>
          {view.chips.length > 0 && (
            <PresetChips chips={view.chips} value={view.value} onChoose={onEffort} disabled={disabled} testIDPrefix={`${testIDPrefix}.effort`} />
          )}
          <Text testID={`${testIDPrefix}.effortHelp`} size="2xs" className="text-muted-foreground">
            {view.help}
          </Text>
        </VStack>
      )}
    </VStack>
  );
}
