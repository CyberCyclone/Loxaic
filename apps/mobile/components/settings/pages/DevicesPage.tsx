import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView } from 'react-native';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Button, ButtonText } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { SettingsPageHeader } from '@/components/settings/SettingsPageHeader';
import { useSettingsPanel } from '@/components/settings/SettingsPanelContext';
import { WarningConfirmModal } from '@/components/sandbox/WarningConfirmModal';
import { useDevices } from '@/hooks/useDevices';
import { useLocalExecutor } from '@/hooks/useLocalExecutor';
import { useSession } from '@/lib/session';
import { useServerReachable } from '@/lib/connection';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import {
  desktopRunModelsLine,
  deviceStatus,
  noDevicesLine,
  orderDevices,
  otherDesktops,
  ownDesktopId,
  SHARE_WARNING,
  sharingLine,
} from '@/lib/devices';
import { getExecutors, type DeviceView, type ExecutorView } from '@loxaic/api-client';
import { storageMachine } from '@/lib/deviceStorage';
import { asksAgainOnReconnect } from '@/lib/deviceRepo';
import { describeRequestError } from '@/lib/connection';

/**
 * Devices (#371): the desktops of yours that run models of their own and
 * offer them to this server. Their models are always yours to use; "Offer to
 * everyone" lets everyone on this server use them too. Your desktops signed
 * in here can be told to start or stop running models from any of your
 * devices. An admin also sees every device, and can switch one off or stop it
 * being shared — never share someone's machine, or start it running, for them.
 *
 * Two pages, because they belong to two different scopes: `account` is your
 * own devices (Your account), `host` is everyone's, an admin's (Host server).
 * This machine's own switch is neither: it is under This device
 * (ThisDeviceRunModels).
 */
export function DevicesPage({ view }: { view: 'account' | 'host' }) {
  const panel = useSettingsPanel();
  const { token, isAdmin } = useSession();
  const showAll = view === 'host' && isAdmin;
  const reachable = useServerReachable();
  const { mine, all, desktops, loading, loadError, adminLoadError, busy, refresh, share, forget, adminSet, setRunModels } =
    useDevices(token, showAll);
  const [confirmShare, setConfirmShare] = useState<DeviceView | null>(null);
  const executor = useLocalExecutor();
  const remoteDesktops = otherDesktops(desktops ?? [], ownDesktopId(executor));
  const machines = useConnectedMachines(view === 'account');
  const now = Date.now();

  const body = () => {
    if (loading && !mine) {
      return (
        <Box className="flex-1 items-center justify-center p-6">
          <Spinner />
        </Box>
      );
    }
    if (!mine) {
      return (
        <VStack space="sm" className="p-4">
          <Text testID="devices.loadError" size="sm" className="text-muted-foreground">
            {loadError ?? "Couldn't load your devices."}
          </Text>
          <Button testID="devices.retry" size="sm" variant="outline" className="self-start" isDisabled={!reachable} onPress={() => { void refresh(); }}>
            <ButtonText>Try again</ButtonText>
          </Button>
        </VStack>
      );
    }
    const others = (all ?? []).filter((d) => !d.mine);
    return (
      <VStack space="lg" className="p-4">
        {view === 'account' && (
          <Text size="xs" className="text-muted-foreground">
            A desktop signed in to this server can download and run models of its own. They appear in the model picker
            under the machine’s name, beside this server’s.
          </Text>
        )}

        {view === 'account' && (
          // Storage: what Loxaic made in each connected desktop's Loxaic
          // folder, this one included, and cleaning it up (DeviceStoragePage).
          <VStack space="sm">
            <Text size="xs" className="text-muted-foreground">
              Storage
            </Text>
            {machines.error !== null ? (
              <HStack space="sm" className="items-center">
                <Text testID="devices.storage.loadError" size="sm" className="min-w-0 flex-1 text-muted-foreground">
                  {machines.error}
                </Text>
                <Button testID="devices.storage.retry" size="sm" variant="outline" isDisabled={!reachable} onPress={() => { void machines.refresh(); }}>
                  <ButtonText>Try again</ButtonText>
                </Button>
              </HStack>
            ) : machines.list === null ? (
              <Spinner testID="devices.storage.loading" size="small" className="self-start" />
            ) : machines.list.length === 0 ? (
              <Text testID="devices.storage.none" size="sm" className="text-muted-foreground">
                None of your desktops is connected. Open Loxaic on one to see what is in its Loxaic folder.
              </Text>
            ) : (
              machines.list.map((m) => {
                const s = storageMachine(m);
                return (
                  <HStack key={m.id} testID={`devices.storage.${m.id}`} space="sm" className="items-center rounded-lg border border-border bg-card p-3">
                    <VStack className="min-w-0 flex-1">
                      <Text size="sm" className="font-medium text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                        {m.name}
                      </Text>
                      <Text testID={`devices.storage.${m.id}.line`} size="2xs" className="text-muted-foreground" numberOfLines={2}>
                        {s.line}
                      </Text>
                    </VStack>
                    <Button
                      testID={`devices.storage.${m.id}.open`}
                      size="sm"
                      variant="outline"
                      isDisabled={!s.opens || !reachable}
                      onPress={() => { panel.push({ page: 'deviceStorage', params: { executor: m.id, name: m.name } }); }}
                    >
                      <ButtonText>Storage</ButtonText>
                    </Button>
                  </HStack>
                );
              })
            )}
          </VStack>
        )}

        {view === 'account' && remoteDesktops.length > 0 && (
          // Your other desktops signed in here: their "Run models" switch,
          // from wherever you are. The desktop applies it and says so.
          <VStack space="sm">
            <Text size="xs" className="text-muted-foreground">
              Your desktops signed in here
            </Text>
            {remoteDesktops.map((d) => (
              <VStack key={d.id} testID={`devices.desktop.${d.id}`} space="sm" className="rounded-lg border border-border bg-card p-3">
                <VStack className="min-w-0">
                  <Text testID={`devices.desktop.${d.id}.name`} size="sm" className="font-medium text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                    {d.name}
                  </Text>
                </VStack>
                <HStack space="sm" className="items-center">
                  <Switch
                    testID={`devices.desktop.${d.id}.runModels`}
                    value={d.run_models}
                    isDisabled={!reachable || busy !== null}
                    onValueChange={(on) => { void setRunModels(d.id, on); }}
                  />
                  <Text size="sm" className="min-w-0 flex-1 shrink text-foreground">
                    Run models on this desktop
                  </Text>
                </HStack>
                <Text testID={`devices.desktop.${d.id}.status`} size="2xs" className="text-muted-foreground">
                  {desktopRunModelsLine(d)}
                </Text>
              </VStack>
            ))}
          </VStack>
        )}

        {view === 'account' && (
        <VStack space="sm">
          <Text size="xs" className="text-muted-foreground">
            Your devices
          </Text>
          {mine.length === 0 ? (
            <Text testID="devices.empty" size="sm" className="text-muted-foreground">
              {noDevicesLine(remoteDesktops.length > 0)}
            </Text>
          ) : (
            orderDevices(mine).map((d) => (
              <VStack key={d.id} testID={`devices.row.${d.id}`} space="sm" className="rounded-lg border border-border bg-card p-3">
                <VStack className="min-w-0">
                  <Text testID={`devices.row.${d.id}.name`} size="sm" className="font-medium text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                    {d.name}
                  </Text>
                  <Text testID={`devices.row.${d.id}.status`} size="2xs" className="text-muted-foreground">
                    {deviceStatus(d, now)}
                  </Text>
                </VStack>
                <HStack space="sm" className="items-center">
                  <Switch
                    testID={`devices.row.${d.id}.share`}
                    value={d.shared}
                    isDisabled={!reachable || busy !== null}
                    onValueChange={(next) => {
                      if (next) setConfirmShare(d);
                      else void share(d.id, false);
                    }}
                  />
                  <Text size="sm" className="min-w-0 flex-1 shrink text-foreground">
                    Offer to everyone on this server
                  </Text>
                </HStack>
                <Text testID={`devices.row.${d.id}.sharing`} size="2xs" className="text-muted-foreground">
                  {sharingLine(d)}
                </Text>
                {d.online && !d.admin_disabled && (
                  // Its downloads, runtime and which models are on: the Host
                  // Models screen, aimed at this device (#371).
                  <Button
                    testID={`devices.row.${d.id}.manage`}
                    size="sm"
                    variant="outline"
                    className="self-start"
                    isDisabled={!reachable}
                    onPress={() => {
                      panel.push({ page: 'hostModels', params: { device: d.id } });
                    }}
                  >
                    <ButtonText>Manage models</ButtonText>
                  </Button>
                )}
                {!d.online && (
                  <Button
                    testID={`devices.row.${d.id}.forget`}
                    size="sm"
                    variant="outline"
                    className="self-start"
                    isDisabled={!reachable || busy !== null}
                    onPress={() => { void forget(d.id); }}
                  >
                    <ButtonText>Forget this device</ButtonText>
                  </Button>
                )}
              </VStack>
            ))
          )}
        </VStack>
        )}

        {showAll && all === null && adminLoadError !== null && (
          <Text testID="devices.admin.loadError" size="sm" className="text-muted-foreground">
            {adminLoadError}
          </Text>
        )}
        {showAll && all !== null && (
          <VStack space="sm">
            <Text size="xs" className="text-muted-foreground">
              Everyone’s devices
            </Text>
            {others.length === 0 ? (
              <Text testID="devices.admin.empty" size="sm" className="text-muted-foreground">
                Nobody else has connected a device.
              </Text>
            ) : (
              orderDevices(others).map((d) => (
                <VStack key={d.id} testID={`devices.admin.${d.id}`} space="sm" className="rounded-lg border border-border bg-card p-3">
                  <VStack className="min-w-0">
                    <Text size="sm" className="font-medium text-foreground" numberOfLines={1} style={TRUNCATE_TEXT}>
                      {`${d.name} · ${d.owner_name}`}
                    </Text>
                    <Text testID={`devices.admin.${d.id}.status`} size="2xs" className="text-muted-foreground">
                      {`${deviceStatus(d, now)}${d.shared && !d.admin_disabled ? ' · Shared with everyone' : ''}`}
                    </Text>
                  </VStack>
                  <HStack space="sm" className="items-center">
                    <Switch
                      testID={`devices.admin.${d.id}.enabled`}
                      value={!d.admin_disabled}
                      isDisabled={!reachable || busy !== null}
                      onValueChange={(on) => { void adminSet(d.id, { adminDisabled: !on }); }}
                    />
                    <Text size="sm" className="min-w-0 flex-1 shrink text-foreground">
                      Allowed on this server
                    </Text>
                    {d.shared && (
                      <Button
                        testID={`devices.admin.${d.id}.unshare`}
                        size="sm"
                        variant="outline"
                        className="shrink-0"
                        isDisabled={!reachable || busy !== null}
                        onPress={() => { void adminSet(d.id, { shared: false }); }}
                      >
                        <ButtonText>Stop sharing</ButtonText>
                      </Button>
                    )}
                  </HStack>
                </VStack>
              ))
            )}
          </VStack>
        )}
      </VStack>
    );
  };

  return (
    <VStack className="h-full flex-1">
      <SettingsPageHeader page={view === 'host' ? 'allDevices' : 'devices'} />
      <ScrollView testID="devices.scroll" className="flex-1">
        {body()}
      </ScrollView>
      <WarningConfirmModal
        open={confirmShare !== null}
        title="Offer this device’s models to everyone?"
        message={SHARE_WARNING}
        confirmLabel="Offer to everyone"
        testIDPrefix="devices.shareConfirm"
        onConfirm={() => {
          const d = confirmShare;
          setConfirmShare(null);
          if (d) void share(d.id, true);
        }}
        onCancel={() => { setConfirmShare(null); }}
      />
    </VStack>
  );
}

/** Your desktops connected to this server now, for the Storage section;
 * "could not ask" kept apart from "none". */
function useConnectedMachines(enabled: boolean) {
  const [list, setList] = useState<ExecutorView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reachable = useServerReachable();
  const refresh = useCallback(async () => {
    try {
      setList(await getExecutors());
      setError(null);
    } catch (err) {
      setError(describeRequestError(err, "Couldn't ask which of your desktops are connected."));
    }
  }, []);
  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);
  // What could not be asked is asked again when the server is back.
  const wasReachable = useRef(reachable);
  useEffect(() => {
    if (enabled && asksAgainOnReconnect(wasReachable.current, reachable, error !== null)) void refresh();
    wasReachable.current = reachable;
  }, [enabled, reachable, error, refresh]);
  return { list, error, refresh };
}
