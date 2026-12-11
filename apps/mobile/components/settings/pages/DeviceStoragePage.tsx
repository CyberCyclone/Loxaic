import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView } from 'react-native';
import {
  cleanUpExecutorStorage,
  getExecutorStorage,
  isUnreachableError,
  removeExecutorFolder,
  type ExecutorStorage,
  type StorageRemoval,
} from '@loxaic/api-client';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Button, ButtonText } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Icon } from '@/components/ui/icon';
import { MessageSquare } from 'lucide-react-native';
import { Modal, ModalBackdrop, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@/components/ui/modal';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { useSettingsPanel } from '@/components/settings/SettingsPanelContext';
import { WarningConfirmModal } from '@/components/sandbox/WarningConfirmModal';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { describeRequestError, useServerReachable } from '@/lib/connection';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import { asksAgainOnReconnect } from '@/lib/deviceRepo';
import {
  cleanupChoice,
  cleanupLabel,
  cleanupNote,
  removalLine,
  staleListingNote,
  sizeLabel,
  storageRows,
  storageTotal,
  type CleanupMode,
  type StorageRow,
} from '@/lib/deviceStorage';

/**
 * Storage on one of your desktops: every folder in its Loxaic folder, the
 * worktrees Loxaic made in each, which chats still use them, and which are
 * abandoned; a clean-up of what Loxaic made, abandoned only or all of it; and
 * "Remove anyway" for a folder a clean-up keeps for its work. Opened from
 * Devices with the machine's id. Every decision is the server's, from a fresh
 * listing (agent/workspace-storage.ts), and the machine's own check.
 */
export function DeviceStoragePage() {
  const { params } = useSettingsPanel();
  const executorId = (params.executor as string | undefined) ?? '';
  const machine = (params.name as string | undefined) ?? 'this desktop';
  const reachable = useServerReachable();
  const [storage, setStorage] = useState<ExecutorStorage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Said above a listing from before, when a reload failed. */
  const [staleNote, setStaleNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [askingCleanup, setAskingCleanup] = useState(false);
  const [removing, setRemoving] = useState<StorageRow | null>(null);

  /** True when the machine answered. */
  const load = useCallback(async (): Promise<boolean> => {
    setLoading(true);
    try {
      setStorage(await getExecutorStorage(executorId));
      setLoadError(null);
      setStaleNote(null);
      return true;
    } catch (err) {
      setLoadError(describeRequestError(err, `Couldn't ask ${machine} what is in its Loxaic folder.`));
      setStaleNote(staleListingNote(machine, err instanceof Error && err.message ? err.message : null, isUnreachableError(err)));
      return false;
    } finally {
      setLoading(false);
    }
  }, [executorId, machine]);

  useEffect(() => { void load(); }, [load]);

  // What could not be asked is asked again when the server is back.
  const wasReachable = useRef(reachable);
  useEffect(() => {
    if (asksAgainOnReconnect(wasReachable.current, reachable, loadError !== null)) void load();
    wasReachable.current = reachable;
  }, [reachable, loadError, load]);

  const act = async (run: () => Promise<StorageRemoval>) => {
    const rowsBefore = storage ? storageRows(storage) : [];
    setBusy(true);
    try {
      setResult(removalLine(await run(), rowsBefore));
    } catch (err) {
      setResult(describeRequestError(err, `Couldn't remove anything on ${machine}.`));
    } finally {
      setBusy(false);
    }
    await load();
  };

  // Asked again first: the question's counts are what the machine holds now,
  // which is what the server will act on.
  // A failed reload asks nothing: the old counts are not what the server
  // would act on, and the error says why.
  const askCleanup = async () => {
    setResult(null);
    if (await load()) setAskingCleanup(true);
  };

  const cleanUp = (mode: CleanupMode) => {
    setAskingCleanup(false);
    void act(() => cleanUpExecutorStorage(executorId, mode));
  };

  const rows = storage ? storageRows(storage) : [];
  const abandoned = storage ? cleanupChoice(storage, 'abandoned') : null;
  const all = storage ? cleanupChoice(storage, 'all') : null;

  const body = () => {
    if (!storage) {
      if (loading) {
        return (
          <VStack space="sm" className="items-center p-6">
            <Spinner />
            <Text testID="storage.loading" size="sm" className="text-center text-muted-foreground">
              Asking {machine} what is in its Loxaic folder. Counting sizes can take a few seconds.
            </Text>
          </VStack>
        );
      }
      return (
        <VStack space="sm" className="p-4">
          <Text testID="storage.loadError" size="sm" className="text-muted-foreground">
            {loadError ?? `Couldn't ask ${machine} what is in its Loxaic folder.`}
          </Text>
          <Button testID="storage.retry" size="sm" variant="outline" className="self-start" isDisabled={!reachable} onPress={() => { void load(); }}>
            <ButtonText>Try again</ButtonText>
          </Button>
        </VStack>
      );
    }
    const total = storageTotal(storage);
    return (
      <VStack space="md" className="p-4">
        {staleNote !== null && (
          <Text testID="storage.loadError" size="sm" className="text-warning">
            {staleNote}
          </Text>
        )}
        <VStack space="xs">
          <Text testID="storage.root" size="sm" className="text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
            {storage.root}
          </Text>
          <Text testID="storage.total" size="xs" className="text-muted-foreground">
            {rows.length === 0 ? 'Nothing in it yet.' : `${total.partial ? 'At least ' : ''}${sizeLabel(total.bytes)} in ${String(storage.entries.length)} ${storage.entries.length === 1 ? 'folder' : 'folders'}.`}
          </Text>
        </VStack>
        <HStack space="sm" className="items-center">
          <Button testID="storage.cleanup" size="sm" isDisabled={!reachable || busy || loading} onPress={() => { void askCleanup(); }}>
            <ButtonText>Clean up…</ButtonText>
          </Button>
          {(busy || loading) && <Spinner testID="storage.busy" size="small" />}
        </HStack>
        {result !== null && (
          <Text testID="storage.result" size="sm" className="text-foreground">
            {result}
          </Text>
        )}
        <VStack space="sm">
          {rows.map((r) => {
            const id = encodeURIComponent(r.path);
            return (
              <VStack
                key={r.path}
                testID={`storage.entry.${id}`}
                space="xs"
                className={`rounded-lg border border-border bg-card p-3 ${r.kind === 'worktree' ? 'ml-6' : ''}`}
              >
                <HStack space="sm" className="items-center">
                  <Text testID={`storage.entry.${id}.title`} size="sm" className="min-w-0 flex-1 font-medium text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                    {r.title}
                  </Text>
                  <Text testID={`storage.entry.${id}.size`} size="xs" className="shrink-0 text-muted-foreground">
                    {r.size}
                  </Text>
                </HStack>
                <Text testID={`storage.entry.${id}.detail`} size="xs" className="text-muted-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                  {r.detail}
                </Text>
                {r.chats.length > 0 && (
                  <VStack space="xs" className="mt-1">
                    <Text size="xs" className="text-muted-foreground">
                      {r.chats.length === 1 ? 'Used by this chat:' : `Used by these ${String(r.chats.length)} chats:`}
                    </Text>
                    {r.chats.map((c) => (
                      <HStack key={c.conversationId} space="xs" className="items-center">
                        <Icon as={MessageSquare} size="2xs" className="text-muted-foreground" />
                        <Text
                          testID={`storage.entry.${id}.chat.${c.conversationId}`}
                          size="xs"
                          className="min-w-0 flex-1 text-foreground"
                          numberOfLines={1}
                          style={TRUNCATE_TEXT}
                        >
                          {c.title}
                        </Text>
                      </HStack>
                    ))}
                  </VStack>
                )}
                {r.lines.length > 0 && (
                  <Text testID={`storage.entry.${id}.status`} size="xs" className="text-muted-foreground">
                    {r.lines.join('\n')}
                  </Text>
                )}
                {r.removeAnyway && (
                  <Button
                    testID={`storage.entry.${id}.remove`}
                    size="sm"
                    variant="outline"
                    className="self-start"
                    isDisabled={!reachable || busy}
                    onPress={() => { setResult(null); setRemoving(r); }}
                  >
                    <ButtonText>Remove anyway…</ButtonText>
                  </Button>
                )}
              </VStack>
            );
          })}
        </VStack>
      </VStack>
    );
  };

  return (
    <VStack className="h-full flex-1">
      <SettingsPageHeader page="deviceStorage" title={`Storage on ${machine}`} />
      <ScrollView testID="storage.scroll" className="flex-1">
        {body()}
      </ScrollView>

      <Modal isOpen={askingCleanup} onClose={() => { setAskingCleanup(false); }} size="sm">
        <ModalBackdrop />
        <ModalContent testID="storage.cleanupConfirm.dialog" className="max-h-[85%]">
          <ModalHeader>
            <Heading size="sm">Clean up {machine}’s Loxaic folder?</Heading>
          </ModalHeader>
          <ModalBody scrollEnabled>
            <VStack space="sm">
              {abandoned && all && (
                <Text testID="storage.cleanupConfirm.note" size="sm" className="text-foreground">
                  {cleanupNote(abandoned, all)}
                </Text>
              )}
              <DisconnectedNote testID="storage.cleanupConfirm.disconnected" what="do this" />
            </VStack>
          </ModalBody>
          <ModalFooter>
            <VStack space="sm" className="w-full">
              {abandoned && (
                <Button
                  testID="storage.cleanupConfirm.abandoned"
                  size="sm"
                  className="bg-destructive"
                  isDisabled={!reachable || abandoned.count === 0}
                  onPress={() => { cleanUp('abandoned'); }}
                >
                  <ButtonText testID="storage.cleanupConfirm.abandoned.label" className="text-destructive-foreground">{cleanupLabel('abandoned', abandoned)}</ButtonText>
                </Button>
              )}
              {all && (
                <Button
                  testID="storage.cleanupConfirm.all"
                  size="sm"
                  variant="outline"
                  isDisabled={!reachable || all.count === 0}
                  onPress={() => { cleanUp('all'); }}
                >
                  <ButtonText testID="storage.cleanupConfirm.all.label" className="text-destructive">{cleanupLabel('all', all)}</ButtonText>
                </Button>
              )}
              <Button testID="storage.cleanupConfirm.cancel" size="sm" variant="outline" onPress={() => { setAskingCleanup(false); }}>
                <ButtonText>Cancel</ButtonText>
              </Button>
            </VStack>
          </ModalFooter>
        </ModalContent>
      </Modal>

      <WarningConfirmModal
        open={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        message={`${removing?.lines.at(-1) ?? ''} Removing it anyway deletes it from ${machine}, with that work. This cannot be undone.`}
        confirmLabel="Remove anyway"
        testIDPrefix="storage.removeConfirm"
        onCancel={() => { setRemoving(null); }}
        onConfirm={() => {
          const r = removing;
          setRemoving(null);
          if (r) void act(() => removeExecutorFolder(executorId, r.path));
        }}
      />
    </VStack>
  );
}
