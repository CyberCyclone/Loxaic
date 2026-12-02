import { useState } from 'react';
import { useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Button, ButtonText } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { MainHeader } from '@/components/shell/MainHeader';
import { useShell } from '@/components/shell/AppShell';
import { WarningConfirmModal } from '@/components/sandbox/WarningConfirmModal';
import { useDevices } from '@/hooks/useDevices';
import { useDeviceNode } from '@/hooks/useDeviceNode';
import { useLocalExecutor } from '@/hooks/useLocalExecutor';
import { useSession } from '@/lib/session';
import { useServerReachable } from '@/lib/connection';
import { TRUNCATE_TEXT } from '@/lib/truncate';
import {
  desktopRunModelsLine,
  deviceStatus,
  noDevicesLine,
  nodeStatusLine,
  orderDevices,
  otherDesktops,
  SHARE_WARNING,
  sharingLine,
} from '@/lib/devices';
import type { DeviceView } from '@loxaic/api-client';

/**
 * Devices (#371): the desktops of yours that run models of their own and
 * offer them to this server. Their models are always yours to use; "Offer to
 * everyone" lets everyone on this server use them too. Your desktops signed
 * in here can be told to start or stop running models from any of your
 * devices. An admin also sees every device, and can switch one off or stop it
 * being shared — never share someone's machine, or start it running, for them.
 */
export default function DevicesScreen() {
  const shell = useShell();
  const router = useRouter();
  const { token, isAdmin } = useSession();
  const reachable = useServerReachable();
  const { mine, all, desktops, loading, loadError, adminLoadError, busy, refresh, share, forget, adminSet, setRunModels } =
    useDevices(token, isAdmin);
  const [confirmShare, setConfirmShare] = useState<DeviceView | null>(null);
  // On the desktop, connected to a server as a client: this machine can run
  // models of its own and offer them here.
  const { node, setEnabled } = useDeviceNode();
  const executor = useLocalExecutor();
  const remoteDesktops = otherDesktops(
    desktops ?? [],
    executor.available && executor.executorId === null ? undefined : executor.executorId,
  );
  const now = Date.now();

  // Above the list and whatever happened to it: switching this machine's own
  // node off is a local action, which a server that is down must not hide.
  const thisDevice = node?.available ? (
    <Box className="px-4 pt-4">
      <VStack space="sm" className="rounded-lg border border-border bg-card p-3">
        <Text size="sm" className="font-medium text-foreground">
          This device
        </Text>
        <HStack space="sm" className="items-center">
          <Switch
            testID="devices.thisDevice.runModels"
            value={node.enabled}
            onValueChange={(on) => { void setEnabled(on); }}
          />
          <Text size="sm" className="min-w-0 flex-1 shrink text-foreground">
            Run models on this device
          </Text>
        </HStack>
        <Text testID="devices.thisDevice.status" size="2xs" className="text-muted-foreground">
          {nodeStatusLine(node)}
        </Text>
        <Text size="2xs" className="text-muted-foreground">
          Its models are yours to use. Offer them to everyone below once it has connected.
        </Text>
      </VStack>
    </Box>
  ) : null;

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
        <Text size="xs" className="text-muted-foreground">
          A desktop signed in to this server can download and run models of its own. They appear in the model picker
          under the machine’s name, beside this server’s.
        </Text>

        {remoteDesktops.length > 0 && (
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
                      router.push({ pathname: '/host-models', params: { device: d.id } });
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

        {isAdmin && all === null && adminLoadError !== null && (
          <Text testID="devices.admin.loadError" size="sm" className="border-t border-border pt-4 text-muted-foreground">
            {adminLoadError}
          </Text>
        )}
        {isAdmin && all !== null && (
          <VStack space="sm" className="border-t border-border pt-4">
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
      <MainHeader title="Devices" onOpenMenu={shell.overlaySidebar ? shell.openSidebar : undefined} />
      <ScrollView testID="devices.scroll" className="flex-1">
        {thisDevice}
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
