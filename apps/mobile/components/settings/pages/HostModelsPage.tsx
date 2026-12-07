import { useMemo, useState } from 'react';
import { FlatList } from 'react-native';
import { HardDrive, ShieldAlert } from 'lucide-react-native';
import { HOST_LOCAL_MODELS, type LocalModel, type LocalModelsTarget } from '@loxaic/api-client';
import { LocalModelsTargetProvider } from '@/components/localModels/LocalModelsTarget';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { useSettingsPanel } from '@/components/settings/SettingsPanelContext';
import { WarningConfirmModal } from '@/components/sandbox/WarningConfirmModal';
import { RuntimeCard } from '@/components/localModels/RuntimeCard';
import { InstalledRow } from '@/components/localModels/InstalledRow';
import { DiscoverPanel } from '@/components/localModels/DiscoverPanel';
import { RepoDetailsModal } from '@/components/localModels/RepoDetailsModal';
import { RuntimeVersionModal } from '@/components/localModels/RuntimeVersionModal';
import { ModelSettingsModal } from '@/components/localModels/ModelSettingsModal';
import { useLocalModels } from '@/hooks/useLocalModels';
import { useDevices } from '@/hooks/useDevices';
import { deletePickerNote, pickerAudience, targetTitle, type TargetDevice } from '@/lib/localModelsTarget';
import { formatBytes, loadedFirst } from '@/lib/localModels';
import { useSession } from '@/lib/session';

type Tab = 'installed' | 'discover';

/**
 * Host models: the llama.cpp runtime this server runs, the models an admin
 * downloaded from HuggingFace, and which of them every user may pick.
 *
 * Admin-only on the server; a non-admin who reaches the route is told what the
 * screen is for instead of being shown a 403.
 *
 * With `?device=<id>` it is one of the signed-in person's devices instead
 * (#371): the same screen, its requests forwarded by the host to that device,
 * which only its owner may do. Its name and whether it is shared come from the
 * owner's own device list, never from the link.
 */
export function HostModelsPage() {
  // A device's own models when opened from Your devices; the host's otherwise.
  const device = useSettingsPanel().params.device as string | undefined;
  const target = useMemo<LocalModelsTarget>(() => (device ? { kind: 'device', id: device } : HOST_LOCAL_MODELS), [device]);
  return (
    <LocalModelsTargetProvider target={target}>
      {/* Keyed by machine: nothing one machine's screen holds (its list, an
          open sheet) may survive onto another's if the route is reused. */}
      <LocalModelsBody key={device ?? 'host'} deviceId={device ?? null} />
    </LocalModelsTargetProvider>
  );
}

function LocalModelsBody({ deviceId }: { deviceId: string | null }) {
  const { token, isAdmin } = useSession();
  const isDevice = deviceId !== null;
  const { mine } = useDevices(isDevice ? token : null, false);
  const known = isDevice ? (mine?.find((d) => d.id === deviceId) ?? null) : null;
  const device: TargetDevice | null = known ? { name: known.name, shared: known.shared } : null;
  const audience = pickerAudience(isDevice ? 'device' : 'host', device);
  // A device's owner manages it whatever their role; the host checks.
  const lm = useLocalModels(isAdmin || isDevice ? token : null);
  const [tab, setTab] = useState<Tab>('installed');
  const [detailsRepo, setDetailsRepo] = useState<string | null>(null);
  // A snapshot taken when the sheet opens, not the polled row: the poll hands
  // back a new object every second while something downloads, and the sheet
  // resets its draft whenever its model changes.
  const [editing, setEditing] = useState<LocalModel | null>(null);
  const [cancelling, setCancelling] = useState<LocalModel | null>(null);
  const [deleting, setDeleting] = useState<LocalModel | null>(null);
  const [choosingVersion, setChoosingVersion] = useState(false);

  const body = () => {
    if (!isAdmin && !isDevice) {
      return (
        <VStack space="md" className="flex-1 items-center justify-center p-6">
          <Icon as={ShieldAlert} className="text-muted-foreground" />
          <Text testID="localModels.denied" size="sm" className="text-center text-muted-foreground">
            Host models are downloaded and set up by an administrator. The ones they enable appear in your model
            picker under this server’s name.
          </Text>
        </VStack>
      );
    }
    const view = lm.view;
    if (!view) {
      return (
        <Box className="flex-1 items-center justify-center">
          {lm.error ? (
            <Text size="sm" className="text-destructive">
              {lm.error}
            </Text>
          ) : (
            <Spinner />
          )}
        </Box>
      );
    }

    const header = (
      <VStack space="sm" className="mb-2">
        <RuntimeCard
          runtime={view.runtime}
          settings={view.settings}
          models={view.models}
          onRestart={() => { void lm.restart(); }}
          onSettings={lm.updateSettings}
          onChangeVersion={() => { setChoosingVersion(true); }}
          onRevertVersion={() => { void lm.revertVersion(); }}
        />
        <HStack space="xs" className="items-center">
          {(['installed', 'discover'] as const).map((t) => (
            <Pressable
              key={t}
              testID={`localModels.tab.${t}`}
              onPress={() => { setTab(t); }}
              className={`rounded-full px-3 py-1.5 ${tab === t ? 'bg-primary/15' : 'bg-muted'}`}
            >
              <Text size="sm" className={tab === t ? 'text-primary' : 'text-muted-foreground'}>
                {t === 'installed' ? `Downloaded (${String(view.models.length)})` : 'Discover'}
              </Text>
            </Pressable>
          ))}
          {view.freeDiskBytes !== null && (
            <HStack space="xs" className="ml-auto items-center">
              <Icon as={HardDrive} size="2xs" className="text-muted-foreground" />
              <Text testID="localModels.disk" size="2xs" className="text-muted-foreground">
                {formatBytes(view.freeDiskBytes)} free
              </Text>
            </HStack>
          )}
        </HStack>
      </VStack>
    );

    if (tab === 'discover') {
      return (
        <VStack className="flex-1">
          <Box className="px-3 pt-3">{header}</Box>
          <Box className="min-h-0 flex-1">
            <DiscoverPanel onOpen={setDetailsRepo} />
          </Box>
        </VStack>
      );
    }

    return (
      <FlatList
        testID="localModels.list"
        // The runtime card's text fields (extra options, the HuggingFace
        // token) sit low on a phone screen; without this the keyboard covers
        // the one being typed into (iOS).
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        data={loadedFirst(view.models)}
        keyExtractor={(m) => m.id}
        contentContainerStyle={{ padding: 12, gap: 8 }}
        ListHeaderComponent={
          <VStack>
            {header}
            {view.models.length === 0 && (
              <VStack space="xs" className="px-1 pt-2">
                <Text size="sm" className="text-foreground">
                  No models yet
                </Text>
                <Text size="xs" className="text-muted-foreground">
                  {isDevice
                    ? 'Find one on HuggingFace and download it to this device. Once it finishes, switch it on to use it.'
                    : 'Find one on HuggingFace and download it. Once it finishes, switch it on to offer it to everyone.'}
                </Text>
                <Pressable
                  testID="localModels.discoverFirst"
                  onPress={() => { setTab('discover'); }}
                  className="mt-1 self-start rounded-full bg-primary px-4 py-2"
                >
                  <Text className="text-primary-foreground">Find a model</Text>
                </Pressable>
              </VStack>
            )}
          </VStack>
        }
        renderItem={({ item }) => (
          <InstalledRow
            model={item}
            audience={audience}
            onToggle={(enabled) => { void lm.update(item.id, { enabled }); }}
            onPin={(pinned) => { void lm.update(item.id, { pinned }); }}
            onLoad={() => { void lm.load(item.id); }}
            onUnload={() => { void lm.unload(item.id); }}
            onPause={() => { void lm.pause(item.id); }}
            onResume={() => { void lm.resume(item.id); }}
            onCancel={() => { setCancelling(item); }}
            onDelete={() => { setDeleting(item); }}
            onSettings={() => { setEditing(item); }}
          />
        )}
      />
    );
  };

  return (
    <VStack className="h-full flex-1">
      <SettingsPageHeader page="hostModels"
        title={targetTitle(isDevice ? 'device' : 'host', device)}
        scope={isDevice ? 'account' : 'host'}
      />
      {body()}

      {lm.view && (
        <RuntimeVersionModal
          open={choosingVersion}
          runtime={lm.view.runtime}
          onClose={() => { setChoosingVersion(false); }}
          actions={lm}
        />
      )}
      <RepoDetailsModal
        repo={detailsRepo}
        onClose={() => { setDetailsRepo(null); }}
        onDownload={async (input) => {
          const row = await lm.download(input);
          if (row) {
            setDetailsRepo(null);
            setTab('installed');
          }
        }}
      />
      <ModelSettingsModal
        model={editing}
        live={editing ? (lm.view?.models.find((m) => m.id === editing.id) ?? null) : null}
        onDownloadHead={(id, path) => { void lm.downloadHead(id, path); }}
        onRemoveHead={(id) => { void lm.removeHead(id); }}
        specs={lm.view?.settingSpecs ?? []}
        hostMemory={lm.view?.runtime.hostMemory}
        runtimeVersion={lm.view ? `${lm.view.runtime.tag}:${lm.view.runtime.version?.reported ?? ''}:${String(lm.view.runtime.state === 'running')}` : null}
        onClose={() => { setEditing(null); }}
        onSave={(id, patch, onRefused) => lm.update(id, patch, onRefused)}
      />
      <WarningConfirmModal
        open={cancelling !== null}
        testIDPrefix="localModels.cancelConfirm"
        title={`Cancel ${cancelling?.displayName ?? ''}?`}
        message="The download stops and what has been downloaded so far is deleted. Pause it instead to finish later."
        confirmLabel="Cancel download"
        onCancel={() => { setCancelling(null); }}
        onConfirm={() => {
          const target = cancelling;
          setCancelling(null);
          if (target) void lm.cancel(target.id);
        }}
      />
      <WarningConfirmModal
        open={deleting !== null}
        testIDPrefix="localModels.deleteConfirm"
        title={`Delete ${deleting?.displayName ?? ''}?`}
        message={
          `This frees ${formatBytes(deleting?.sizeBytes)}. ` +
          (deleting?.enabled
            ? `It disappears from ${deletePickerNote(audience)}, and conversations that used it will ask for another model. `
            : '') +
          'Downloading it again later starts from scratch.'
        }
        confirmLabel="Delete"
        onCancel={() => { setDeleting(null); }}
        onConfirm={() => {
          const target = deleting;
          setDeleting(null);
          if (target) void lm.remove(target.id);
        }}
      />
    </VStack>
  );
}
