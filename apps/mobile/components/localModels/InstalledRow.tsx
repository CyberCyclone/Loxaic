import { useEffect, useRef, useState } from 'react';
import { Pause, Pin, Play, SlidersHorizontal, Trash2, X, Eye, CircleAlert, Power, PowerOff } from 'lucide-react-native';
import type { LocalModel } from '@loxaic/api-client';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/ui/switch';
import { FitBadge } from './FitBadge';
import { PlacementBar } from './PlacementBar';
import { etaSeconds, formatBytes, formatEta, isEstimate, LOAD_STATE_TEXT, loadAction, modelLoadState, progressPercent } from '@/lib/localModels';
import { mtpBadge } from '@/lib/mtp';
import { useServerReachable } from '@/lib/connection';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import { enableFirstNote, pickerStatusText, type PickerAudience } from '@/lib/localModelsTarget';

interface InstalledRowProps {
  model: LocalModel;
  /** Whose picker an enabled model is in: everyone's on the host or a shared
   * device, its owner's alone on a device they keep to themselves (#371). */
  audience: PickerAudience;
  onToggle: (enabled: boolean) => void;
  onPin: (pinned: boolean) => void;
  onLoad: () => void;
  onUnload: () => void;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onDelete: () => void;
  onSettings: () => void;
}

const STATUS_TEXT: Record<LocalModel['status'], string> = {
  queued: 'Waiting to download',
  downloading: 'Downloading',
  paused: 'Paused',
  failed: 'Download failed',
  ready: 'Downloaded',
};

/**
 * One downloaded or downloading model. In progress: bytes, time left, pause
 * or resume, cancel. Finished: the "enable for everyone" switch, the "keep
 * loaded" (pin) switch, its settings and delete — enabling is what puts it in
 * every user's picker; pinning keeps it loaded so it answers without a wait,
 * and stops it being unloaded to make room for another model.
 */
export function InstalledRow({ model, audience, onToggle, onPin, onLoad, onUnload, onPause, onResume, onCancel, onDelete, onSettings }: InstalledRowProps) {
  const inProgress = model.status !== 'ready';
  const pct = progressPercent(model);
  // Two samples of the byte count, a poll apart, are what the ETA is made of.
  const sample = useRef<{ at: number; bytes: number } | null>(null);
  const [eta, setEta] = useState<number | null>(null);
  useEffect(() => {
    if (model.status !== 'downloading') {
      sample.current = null;
      setEta(null);
      return;
    }
    const now = { at: Date.now(), bytes: model.bytesDone };
    setEta(etaSeconds(sample.current, now, model.sizeBytes));
    sample.current = now;
  }, [model.bytesDone, model.status, model.sizeBytes]);

  const loadState = modelLoadState(model);
  const action = loadAction(model);
  const pinned = model.pinned === true;
  const reachable = useServerReachable();
  const badge = mtpBadge(model);

  return (
    <Box testID={`localModels.row.${model.id}`} className="rounded-md border border-border bg-card p-3">
      <HStack className="items-start justify-between">
        <VStack className="min-w-0 flex-1 shrink pr-2">
          <Text className="font-medium text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
            {model.displayName}
          </Text>
          <Text size="xs" className="text-muted-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
            {model.publisher} · {model.quant} · {formatBytes(model.sizeBytes)}
          </Text>
        </VStack>
        {!inProgress && (
          <Switch
            testID={`localModels.toggle.${model.id}`}
            value={model.enabled}
            disabled={!reachable}
            onValueChange={onToggle}
            accessibilityLabel="Enable for everyone"
          />
        )}
      </HStack>

      <HStack space="xs" className="mt-2 flex-wrap items-center">
        <FitBadge label={model.fit.label} estimate={isEstimate(model.fit)} pending={model.fit.pending} testID={`localModels.fit.${model.id}`} />
        {model.hasVision && (
          <HStack space="xs" className="items-center rounded-full bg-muted px-2 py-0.5">
            <Icon as={Eye} size="2xs" className="text-muted-foreground" />
            <Text size="2xs" className="text-muted-foreground">
              vision
            </Text>
          </HStack>
        )}
        {!inProgress && (
          <Text testID={`localModels.status.${model.id}`} size="2xs" className="rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
            {pickerStatusText(audience, model.enabled)}
          </Text>
        )}
        {!inProgress && model.enabled && (
          <Text
            testID={`localModels.state.${model.id}`}
            size="2xs"
            className={`rounded-full px-2 py-0.5 ${loadState === 'loaded' ? 'bg-success/15 text-success' : loadState === 'loading' ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground'}`}
          >
            {model.reloadPending ? 'Loaded · reload pending' : LOAD_STATE_TEXT[loadState]}
          </Text>
        )}
        {!inProgress && badge && (
          <Text
            testID={`localModels.mtpBadge.${model.id}`}
            size="2xs"
            className={`rounded-full px-2 py-0.5 ${badge.problem ? 'bg-destructive/15 text-destructive' : 'bg-primary/15 text-primary'}`}
          >
            {badge.text}
          </Text>
        )}
        {!inProgress && pinned && (
          <HStack testID={`localModels.pinned.${model.id}`} space="xs" className="items-center rounded-full bg-primary/15 px-2 py-0.5">
            <Icon as={Pin} size="2xs" className="text-primary" />
            <Text size="2xs" className="text-primary">
              Pinned
            </Text>
          </HStack>
        )}
      </HStack>

      {/* Only a model everyone can use may be pinned — one nobody can pick
          would only hold the GPU — so the switch waits for the one above. The
          server refuses it too, and disabling a model unpins it. */}
      {!inProgress && model.pinned !== undefined && (
        <HStack space="sm" className="mt-2 items-center">
          <Switch
            testID={`localModels.pin.${model.id}`}
            value={pinned}
            isDisabled={!reachable || !model.enabled}
            onValueChange={onPin}
            accessibilityLabel="Keep loaded"
          />
          <VStack className="min-w-0 flex-1">
            <Text size="sm" className="text-foreground">
              Keep loaded
            </Text>
            <Text size="2xs" className="text-muted-foreground">
              {model.enabled
                ? 'Answers without waiting for a load, and is never unloaded to make room for another model.'
                : enableFirstNote(audience)}
            </Text>
          </VStack>
        </HStack>
      )}

      {!inProgress && loadState === 'loaded' && model.placement && (
        <Box className="mt-2">
          <PlacementBar placement={model.placement} testID={`localModels.placement.${model.id}`} />
        </Box>
      )}
      {!inProgress && action && action.kind !== 'load' && action.blocked && (
        <Text testID={`localModels.unloadBlocked.${model.id}`} size="2xs" className="mt-2 text-muted-foreground">
          {action.blocked}
        </Text>
      )}

      {inProgress && (
        <VStack space="xs" className="mt-2">
          <HStack className="items-center justify-between">
            <Text testID={`localModels.status.${model.id}`} size="xs" className="text-muted-foreground">
              {STATUS_TEXT[model.status]}
              {model.status !== 'failed' ? ` · ${String(pct)}%` : ''}
            </Text>
            <Text size="xs" className="text-muted-foreground">
              {formatBytes(model.bytesDone)} of {formatBytes(model.sizeBytes)}
              {formatEta(eta) ? ` · ${formatEta(eta) ?? ''}` : ''}
            </Text>
          </HStack>
          <Box className="h-1.5 overflow-hidden rounded-full bg-muted">
            <Box testID={`localModels.progress.${model.id}`} className="h-full rounded-full bg-primary" style={{ width: (String(pct) + "%") as `${number}%` }} />
          </Box>
        </VStack>
      )}

      {model.error && (
        <HStack space="xs" className="mt-2 items-start">
          <Icon as={CircleAlert} size="xs" className="mt-0.5 text-destructive" />
          <Text testID={`localModels.error.${model.id}`} size="xs" className="min-w-0 flex-1 text-destructive">
            {model.error}
          </Text>
        </HStack>
      )}
      {model.pinError && (
        <Text testID={`localModels.pinError.${model.id}`} size="xs" className="mt-2 text-destructive">
          {model.pinError}
        </Text>
      )}
      {model.reloadPending && (
        <Text testID={`localModels.reloadPending.${model.id}`} size="xs" className="mt-2 text-muted-foreground">
          New settings are saved. It is answering someone right now, and reloads with them as soon as that reply ends.
        </Text>
      )}
      {model.loadError && (
        <Text testID={`localModels.loadError.${model.id}`} size="xs" className="mt-2 text-destructive">
          {model.loadError}
        </Text>
      )}
      {model.loadFailed && !model.loadError && (
        <Text size="xs" className="mt-2 text-destructive">
          llama.cpp could not load this model with its current settings. Try a shorter context or fewer GPU layers.
        </Text>
      )}

      {/* Every action here is a request; Settings opens a sheet that says for
          itself why it cannot save. */}
      <HStack space="md" className="mt-3 items-center justify-end border-t border-border pt-2">
        {model.status === 'downloading' || model.status === 'queued' ? (
          <Pressable testID={`localModels.pause.${model.id}`} disabled={!reachable} onPress={onPause} className="flex-row items-center gap-1 p-1">
            <Icon as={Pause} size="xs" className="text-muted-foreground" />
            <Text size="xs" className="text-muted-foreground">
              Pause
            </Text>
          </Pressable>
        ) : null}
        {model.status === 'paused' || model.status === 'failed' ? (
          <Pressable testID={`localModels.resume.${model.id}`} disabled={!reachable} onPress={onResume} className="flex-row items-center gap-1 p-1">
            <Icon as={Play} size="xs" className="text-muted-foreground" />
            <Text size="xs" className="text-muted-foreground">
              {model.status === 'failed' ? 'Retry' : 'Resume'}
            </Text>
          </Pressable>
        ) : null}
        {inProgress ? (
          <Pressable testID={`localModels.cancel.${model.id}`} disabled={!reachable} onPress={onCancel} className="flex-row items-center gap-1 p-1">
            <Icon as={X} size="xs" className="text-destructive" />
            <Text size="xs" className="text-destructive">
              Cancel
            </Text>
          </Pressable>
        ) : (
          <>
            {action?.kind === 'unload' || action?.kind === 'cancel' ? (
              <Pressable
                testID={`localModels.${action.kind === 'cancel' ? 'cancelLoad' : 'unload'}.${model.id}`}
                disabled={!reachable || action.blocked !== null}
                onPress={onUnload}
                accessibilityHint={action.blocked ?? undefined}
                className="flex-row items-center gap-1 p-1"
              >
                <Icon as={action.kind === 'cancel' ? X : PowerOff} size="xs" className={action.blocked ? 'text-muted-foreground/50' : 'text-muted-foreground'} />
                <Text
                  testID={`localModels.${action.kind === 'cancel' ? 'cancelLoad' : 'unload'}.${model.id}.label`}
                  size="xs"
                  className={action.blocked ? 'text-muted-foreground/50' : 'text-muted-foreground'}
                >
                  {action.kind === 'cancel' ? 'Cancel load' : 'Unload'}
                </Text>
              </Pressable>
            ) : action?.kind === 'load' ? (
              <Pressable testID={`localModels.load.${model.id}`} disabled={!reachable} onPress={onLoad} className="flex-row items-center gap-1 p-1">
                <Icon as={Power} size="xs" className="text-muted-foreground" />
                <Text size="xs" className="text-muted-foreground">
                  Load
                </Text>
              </Pressable>
            ) : null}
            <Pressable testID={`localModels.settings.${model.id}`} onPress={onSettings} className="flex-row items-center gap-1 p-1">
              <Icon as={SlidersHorizontal} size="xs" className="text-muted-foreground" />
              <Text size="xs" className="text-muted-foreground">
                Settings
              </Text>
            </Pressable>
            <Pressable testID={`localModels.delete.${model.id}`} disabled={!reachable} onPress={onDelete} className="p-1">
              <Icon as={Trash2} size="xs" className="text-destructive" />
            </Pressable>
          </>
        )}
      </HStack>
    </Box>
  );
}
