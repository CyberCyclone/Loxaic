import { useEffect, useRef, useState } from 'react';
import { ScrollView } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import {
  BookOpen,
  Boxes,
  Container,
  Gauge,
  GitBranch,
  HardDrive,
  Hourglass,
  Layers,
  MapPin,
  MonitorSmartphone,
  Plug,
  ScrollText,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  UserRound,
  Users,
  X,
} from 'lucide-react-native';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Heading } from '@/components/ui/heading';
import { Input, InputField } from '@/components/ui/input';
import { Button, ButtonText, ButtonSpinner } from '@/components/ui/button';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { WarningConfirmModal } from '@/components/sandbox/WarningConfirmModal';
import { ServerSection } from './ServerSection';
import { UpdatesRow } from './UpdatesRow';
import { SettingsNavRow } from './SettingsNavRow';
import { ThisDeviceRunModels, useRunModelsAvailable } from './ThisDeviceRunModels';
import { useSettings } from '@/hooks/useSettings';
import { useThemePreference, type ThemePreference } from '@/hooks/useTheme';
import { getItem, removeItem, setItem } from '@/lib/storage';
import { clearCacheForEndpoint } from '@/lib/message-cache';
import { clearToken, loadToken } from '@/lib/auth';
import { useSession } from '@/lib/session';
import { normalizeUrl } from '@/lib/server-address';
import { setAuthToken } from '@loxaic/api-client';
import { currentServerKey, electronBridge, refreshEndpoint, setEndpoint } from '@/lib/endpoint';
import { endpointFieldValue, endpointInUse, withoutStaleEndpoint } from '@/lib/endpointField';
import { unreachableServerName } from '@/lib/instanceAddress';
import { useEndpoint } from '@/hooks/useEndpoint';
import { useInstanceState } from '@/hooks/useInstanceState';
import { useToastHelper } from '@/hooks/useToastHelper';
import type { AgentMode, Settings, ThinkingLevel } from '@/lib/types';
import { useServerConfig } from '@/hooks/useServerConfig';
import { imageScreens } from '@/lib/customImages';
import type { SettingsPage } from '@/lib/settingsNav';
import { PAGE_TITLE, SCOPE_TITLE, SETTINGS_SCOPES, settingsRows, type SettingsRow, type SettingsScope } from '@/lib/settingsScopes';

const MODES: AgentMode[] = ['planning', 'manual', 'auto'];
const THINKING: ThinkingLevel[] = ['None', 'Low', 'Medium', 'High'];
const THEMES: ThemePreference[] = ['light', 'dark', 'system'];

/** How each page's row reads in the menu. `nav` keeps the testIDs the rows
 * have always had (`settings.nav.localModels` for Host Models). */
const PAGE_ROW: Record<SettingsPage, { icon: LucideIcon; subtitle: string; nav?: string }> = {
  account: { icon: UserRound, subtitle: 'Who you are signed in as, and your password' },
  checkins: { icon: Hourglass, subtitle: 'How long an approval waits for you, and how long runs are reviewed' },
  location: { icon: MapPin, subtitle: 'Whether the assistant may ask where you are' },
  permissions: { icon: ShieldCheck, subtitle: 'Which commands the agent may run without asking' },
  mcp: { icon: Plug, subtitle: 'Connect external tools for the agent' },
  skills: { icon: BookOpen, subtitle: 'Instructions you run with / and the agent can load' },
  github: { icon: GitBranch, subtitle: 'Connect a repo for the agent to work in' },
  devices: { icon: MonitorSmartphone, subtitle: 'Your desktops that run models, and who can use them' },
  sandboxes: { icon: Gauge, subtitle: 'Your running sandboxes and allocation' },
  myImages: { icon: Container, subtitle: 'Your own images and registry logins' },
  providers: { icon: Server, subtitle: 'OpenRouter, OpenAI, or another server' },
  hostModels: { icon: HardDrive, subtitle: 'Download models from HuggingFace', nav: 'localModels' },
  server: { icon: SlidersHorizontal, subtitle: 'Runs, web browsing, permission checks and deleted chats' },
  sandbox: { icon: Boxes, subtitle: 'Where agents run on this server, and what they may reach' },
  containerImages: { icon: Layers, subtitle: 'Images everyone can run agents in' },
  allDevices: { icon: Users, subtitle: 'Switch off, or stop sharing, anyone’s device' },
};

const SCOPE_SUBTITLE: Record<SettingsScope, (input: { email: string | null; isAdmin: boolean }) => string> = {
  account: ({ email }) => `${email ? `Signed in as ${email}. ` : ''}The same on every device you sign in on.`,
  host: ({ isAdmin }) =>
    isAdmin ? 'Applies to everyone using this server.' : 'Set by an administrator. What it allows, read only.',
  device: () => 'Saved on this device only: this copy of Loxaic.',
};

/**
 * The settings panel's first page: every setting, under the scope it belongs
 * to (lib/settingsScopes.ts). Rows that open a page push it into the panel;
 * the device's own preferences are edited in place, with Save.
 */
export function SettingsMenu({
  opening,
  hidden,
  hostName,
  onClose,
  onOpenPage,
  onOpenChangelog,
}: {
  /** Bumped each time the panel opens, so every opening starts clean. */
  opening: number;
  /** A page is on top: kept mounted, so its draft and scroll survive Back. */
  hidden: boolean;
  hostName: string | null;
  onClose: () => void;
  onOpenPage: (page: SettingsPage) => void;
  onOpenChangelog: () => void;
}) {
  const [settings, setSettings] = useSettings();
  const [themePref, setThemePref] = useThemePreference();
  const { showToast } = useToastHelper();
  const { signOut, isAdmin, user } = useSession();
  const [draft, setDraft] = useState<Settings>(settings);
  // The address field is not part of `Settings`: it edits `loxaic-endpoint`,
  // the override resolveEndpoint honours and the sign-in screen's picker
  // writes too (see lib/endpointField.ts). `endpointBaseline` is what it
  // showed on opening, so Save can tell a move from leaving it alone.
  const [endpointDraft, setEndpointDraft] = useState('');
  const [endpointBaseline, setEndpointBaseline] = useState('');
  const [dirty, setDirty] = useState(false);
  const [confirmDetach, setConfirmDetach] = useState(false);
  const [endpointTest, setEndpointTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [testingEndpoint, setTestingEndpoint] = useState(false);
  const [confirmEndpoint, setConfirmEndpoint] = useState(false);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  // Which image screens to offer follows the deployment's policy, asked
  // again on every opening: an admin may have just changed it.
  const { config, refresh: refreshConfig } = useServerConfig();
  const instance = useInstanceState();
  const desktopMode = electronBridge() ? (instance?.mode ?? instance?.storedMode ?? null) : null;
  const rows = settingsRows({
    isAdmin,
    isDesktop: electronBridge() !== null,
    desktopMode,
    runModelsAvailable: useRunModelsAvailable(),
    images: imageScreens(config?.sandbox.customImages, isAdmin),
  });
  // The server in use, named as the person would: a desktop Tailscale client
  // talks to its sidecar's loopback, which nobody typed.
  const active = unreachableServerName(instance, useEndpoint());
  const inUse = endpointInUse({
    saved: endpointBaseline,
    draft: endpointDraft,
    active,
    desktop: electronBridge() !== null,
  });
  const lastOpening = useRef(-1);

  useEffect(() => {
    // Every opening starts clean. There is one instance for the life of the
    // shell, so nothing else resets what a previous opening left behind — a
    // failed Test would otherwise stay red under a working address. Only on
    // opening: keyed on `settings` too, this would run whenever another
    // screen wrote loxaic-settings, throwing away whatever was being typed.
    if (opening === lastOpening.current) return;
    lastOpening.current = opening;
    void refreshConfig();
    setDraft(settings);
    const value = endpointFieldValue(getItem('loxaic-endpoint'));
    setEndpointDraft(value);
    setEndpointBaseline(value);
    setDirty(false);
    setConfirmEndpoint(false);
    setConfirmDetach(false);
    setEndpointTest(null);
    setEndpointError(null);
  }, [opening, settings, refreshConfig]);

  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setDirty(true);
  };

  /**
   * Saving, once the endpoint change has been agreed to.
   *
   * Split from `save` so the confirm step cannot be bypassed by a second
   * caller: everything that actually writes goes through here.
   */
  const commit = (moved: boolean) => {
    setSettings(withoutStaleEndpoint(draft));
    setDirty(false);
    showToast('Settings saved');
    // An address left as it was is left alone. Re-applying it re-ran
    // detection on every save with nothing pinned, which could move the app
    // to another server (a phone that has left its LAN, a desktop whose
    // launch URL is stale) while keeping the old server's bearer, since
    // nothing had "moved".
    if (!moved) return;
    const endpoint = endpointDraft.trim();
    setEndpointBaseline(endpoint);
    // The old host's session must not follow the endpoint to the new one.
    // BASE_URL moving is only half of a move: the api-client also holds the
    // live bearer in memory, and REST, both stream sockets and every
    // fileUrl() image src would have presented host A's token to host B —
    // which could replay it against A for the life of the session row.
    // Per-endpoint scoping only governs what is *read from storage*, so it
    // has to be dropped here, before the URL moves, and the new endpoint's
    // own token loaded after. detach() does the same for the same reason.
    setAuthToken(null);
    if (endpoint) {
      setItem('loxaic-endpoint', endpoint);
      // setEndpoint, not setApiBaseUrl: the api-client's base URL is only half
      // of it. endpoint.ts caches the resolution and the chat/agent sockets
      // hold a URL captured when their effect last ran, so both have to be
      // told or the change appears to work and then silently doesn't.
      setEndpoint(endpoint);
      void adoptSessionAt();
    } else {
      // Clearing the field has to actually clear the override, or an
      // endpoint could be set from the UI but never unset from it.
      removeItem('loxaic-endpoint');
      setEndpoint(null);
      // refreshEndpoint, not resolveEndpoint: the latter assigns directly and
      // never fires the listeners the chat/agent sockets subscribe to, so REST
      // moved to the new server while both sockets stayed on the old one. It
      // also carries the resolved storage key, so a desktop client's session
      // is still found by adoptSessionAt.
      void refreshEndpoint().then(async () => {
        await adoptSessionAt();
      });
    }
  };

  /** Loads whatever session the endpoint now in effect has — and signs out,
   * honestly, when it has none, rather than leaving the shell up on a token
   * the new server has never seen. */
  const adoptSessionAt = async () => {
    const token = await loadToken();
    if (!token) await signOut();
  };

  /**
   * Changing the endpoint is the one setting here that can cut this device off
   * from the server entirely — an address that is merely mistyped, or a domain
   * whose DNS has not propagated, looks identical to a server that is down.
   * Nothing else on this page can do that, so nothing else is confirmed.
   *
   * The device's other preferences ride along with it: refusing to save the
   * rest would mean correcting a display name and a hostname in one visit
   * gets neither until the risky half is agreed to separately.
   */
  const save = () => {
    if (endpointDraft.trim() === endpointBaseline.trim()) {
      commit(false);
      return;
    }
    // Validated *before* the dialog, so it only ever quotes an address that
    // could work: a scheme-less "typo.example.com" used to commit and leave a
    // half-connected device with no indication why.
    const next = normalizeUrl(endpointDraft);
    if (next instanceof Error) {
      setEndpointError(next.message);
      return;
    }
    setEndpointError(null);
    if (next !== null && next !== endpointDraft) setEndpointDraft(next);
    setConfirmEndpoint(true);
  };

  /**
   * Leave the current host.
   *
   * Order matters: the cache and token are cleared *before* the main process
   * tears the stack down, because both are keyed by the endpoint and reading
   * it back afterwards would give the next one's. Only this endpoint's data
   * goes — another host the user has joined keeps its own session and cache.
   */
  const detach = async () => {
    const endpoint = currentServerKey();
    if (endpoint) {
      clearCacheForEndpoint(endpoint);
      await clearToken(endpoint);
    }
    removeItem('loxaic-endpoint');
    setConfirmDetach(false);
    onClose();
    await electronBridge()?.instance.detach();
  };

  const discard = () => {
    setDraft(settings);
    setEndpointDraft(endpointBaseline);
    setEndpointTest(null);
    setEndpointError(null);
    setDirty(false);
  };

  /** Same 1500ms /health probe endpoint.ts uses for its own candidates —
   * only ever a manual sanity check, so a stale (pre-Save) address is fine to
   * test: whatever's currently typed is what the user wants to know about. */
  const testEndpoint = async () => {
    const url = endpointDraft.trim();
    if (!url) return;
    setTestingEndpoint(true);
    setEndpointTest(null);
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); }, 1500);
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/health`, { signal: controller.signal });
      setEndpointTest(res.ok ? { ok: true, message: 'Reachable' } : { ok: false, message: `Server answered ${String(res.status)}` });
    } catch (err) {
      setEndpointTest({
        ok: false,
        message: err instanceof Error && err.name === 'AbortError' ? 'Timed out' : 'Not reachable',
      });
    } finally {
      clearTimeout(timer);
      setTestingEndpoint(false);
    }
  };

  const renderRow = (row: SettingsRow) => {
    if (row.kind === 'page') {
      const meta = PAGE_ROW[row.page];
      return (
        <SettingsNavRow
          key={row.page}
          testID={`settings.nav.${meta.nav ?? row.page}`}
          icon={meta.icon}
          title={PAGE_TITLE[row.page]}
          subtitle={meta.subtitle}
          onPress={() => { onOpenPage(row.page); }}
        />
      );
    }
    switch (row.kind) {
      case 'deviceDefaults':
        return (
          <VStack key={row.kind} space="lg">
            <VStack space="xs">
              <Text size="xs" className="text-muted-foreground">
                Display name
              </Text>
              <Input className="border-border bg-card">
                <InputField testID="settings.name" value={draft.name} onChangeText={(v) => { update('name', v); }} />
              </Input>
            </VStack>
            <ChipRow
              label="Default mode"
              values={MODES}
              selected={draft.defaultMode}
              onSelect={(m) => { update('defaultMode', m); }}
            />
            <ChipRow
              label="Default thinking level"
              hint="For any chat you haven't set one for, on models that take one. Set it per chat in the composer's + menu."
              values={THINKING}
              selected={draft.defaultThinkingLevel}
              testIDPrefix="settings.thinking"
              onSelect={(level) => { update('defaultThinkingLevel', level); }}
            />
          </VStack>
        );
      case 'appearance':
        return (
          <ChipRow
            key={row.kind}
            label="Appearance"
            values={THEMES}
            selected={themePref}
            testIDPrefix="settings.theme"
            onSelect={setThemePref}
          />
        );
      case 'serverAddress':
        return (
          <VStack key={row.kind} space="xs">
            <Text size="xs" className="text-muted-foreground">
              Server address
            </Text>
            <Input className="border-border bg-card">
              <InputField
                testID="settings.endpoint"
                placeholder="https://your-server.tailnet.ts.net"
                autoCapitalize="none"
                value={endpointDraft}
                onChangeText={(v) => {
                  setEndpointDraft(v);
                  setDirty(true);
                  setEndpointTest(null);
                  setEndpointError(null);
                }}
              />
            </Input>
            <HStack space="sm" className="items-center">
              <Button
                testID="settings.endpoint.test"
                variant="outline"
                size="sm"
                isDisabled={!endpointDraft.trim() || testingEndpoint}
                onPress={() => { void testEndpoint(); }}
              >
                {testingEndpoint ? <ButtonSpinner /> : <ButtonText>Test</ButtonText>}
              </Button>
              {endpointTest && (
                <Text
                  testID="settings.endpoint.result"
                  size="2xs"
                  className={endpointTest.ok ? 'text-success' : 'text-destructive'}
                >
                  {endpointTest.message}
                </Text>
              )}
            </HStack>
            {inUse && (
              <Text testID="settings.endpoint.detected" size="2xs" className="text-muted-foreground">
                Using {inUse.url} {inUse.source === 'setup' ? "(from this computer's setup)" : '(auto-detected)'}
              </Text>
            )}
            {endpointError && (
              <Text testID="settings.endpoint.error" size="2xs" className="text-destructive">
                {endpointError}
              </Text>
            )}
            <Text size="2xs" className="text-muted-foreground">
              Which server this device talks to. Overrides auto-detection (LAN then tailnet); leave blank to
              auto-detect. For a Tailscale host, install the Tailscale app on this device and enter the host&apos;s
              https://….ts.net address — or its Funnel address, if it published one, which needs no Tailscale app
              here.
            </Text>
          </VStack>
        );
      case 'connection':
      case 'thisServer':
        // The same card, filed by what it changes: a desktop's choice of host
        // is this device's; the server a desktop runs is the host's.
        return <ServerSection key={row.kind} />;
      case 'runModels':
        return <ThisDeviceRunModels key={row.kind} />;
      case 'updates':
        return <UpdatesRow key={row.kind} />;
      case 'changelog':
        // Bundled with the app, so it reads the same offline.
        return (
          <SettingsNavRow
            key={row.kind}
            testID="settings.nav.changelog"
            icon={ScrollText}
            title="Changelog"
            subtitle="What changed in each release"
            onPress={onOpenChangelog}
          />
        );
      case 'detach':
        // Desktop only: leaving a host is a main-process action (it stops the
        // stack and returns to onboarding), which no other platform can do.
        return (
          <VStack key={row.kind} space="xs">
            <Button testID="settings.detach" variant="outline" onPress={() => { setConfirmDetach(true); }}>
              <ButtonText className="text-destructive">Disconnect from this server</ButtonText>
            </Button>
            <Text size="2xs" className="text-muted-foreground">
              Your conversations stay on the server. The copy saved on this device is removed, and you&apos;ll be
              asked how to set this machine up again.
            </Text>
          </VStack>
        );
      case 'hostSummary':
        return <HostSummary key={row.kind} config={config} />;
    }
  };

  return (
    <VStack testID="settings.menu" className="flex-1" style={hidden ? { display: 'none' } : undefined}>
      <HStack className="h-14 shrink-0 items-center justify-between border-b border-border px-4">
        <Heading size="sm">Settings</Heading>
        <Pressable
          testID="settings.close"
          accessibilityLabel="Close settings"
          onPress={onClose}
          className="rounded-sm p-1.5 web:hover:bg-muted/50"
        >
          <Icon as={X} size="md" className="text-foreground" />
        </Pressable>
      </HStack>
      <ScrollView testID="settings.menu.scroll" style={{ flex: 1, minHeight: 0 }} keyboardDismissMode="on-drag">
        <VStack space="xl" className="w-full max-w-[760px] self-center p-4">
          {SETTINGS_SCOPES.map((scope) => (
            <Section
              key={scope}
              scope={scope}
              title={SCOPE_TITLE[scope]}
              name={scope === 'host' ? hostName : null}
              subtitle={SCOPE_SUBTITLE[scope]({ email: user?.email ?? null, isAdmin })}
            >
              {rows[scope].map(renderRow)}
            </Section>
          ))}
        </VStack>
      </ScrollView>
      {dirty && (
        <HStack className="shrink-0 items-center justify-between border-t border-border px-4 py-3">
          <Text size="xs" className="text-muted-foreground">
            Unsaved changes on this device
          </Text>
          <HStack space="sm">
            <Button testID="settings.discard" variant="outline" size="sm" onPress={discard}>
              <ButtonText>Discard</ButtonText>
            </Button>
            <Button testID="settings.save" size="sm" className="bg-primary" onPress={save}>
              <ButtonText className="text-primary-foreground">Save changes</ButtonText>
            </Button>
          </HStack>
        </HStack>
      )}
      <WarningConfirmModal
        open={confirmEndpoint}
        title="Change the server address?"
        message={endpointWarning(active ?? endpointBaseline, endpointDraft)}
        confirmLabel="Change it"
        testIDPrefix="settings.endpoint.confirm"
        local
        onConfirm={() => { setConfirmEndpoint(false); commit(true); }}
        onCancel={() => { setConfirmEndpoint(false); }}
      />
      <WarningConfirmModal
        open={confirmDetach}
        title="Disconnect from this server?"
        message="Your conversations stay on the server — nothing there is deleted. The copy saved on this device is removed, along with your sign-in for it, and this machine will ask how you want to set it up again."
        confirmLabel="Disconnect"
        testIDPrefix="settings.detach"
        onConfirm={() => { void detach(); }}
        local
        onCancel={() => { setConfirmDetach(false); }}
      />
    </VStack>
  );
}

/** One scope's heading, what it means, and its rows. */
function Section({
  scope,
  title,
  name,
  subtitle,
  children,
}: {
  scope: SettingsScope;
  title: string;
  name: string | null;
  subtitle: string;
  children: React.ReactNode;
}) {
  return (
    <VStack testID={`settings.section.${scope}`} space="sm">
      <VStack>
        <HStack space="xs" className="min-w-0 items-baseline">
          <Heading size="sm" className="text-foreground">
            {title}
          </Heading>
          {name ? (
            <Text testID="settings.section.host.name" size="sm" className="min-w-0 shrink text-muted-foreground" numberOfLines={1}>
              {`· ${name}`}
            </Text>
          ) : null}
        </HStack>
        <Text testID={`settings.section.${scope}.subtitle`} size="xs" className="text-muted-foreground">
          {subtitle}
        </Text>
      </VStack>
      <VStack space="sm" className={`rounded-lg border p-3 ${scope === 'host' ? 'border-warning/40' : 'border-border'}`}>
        {children}
      </VStack>
    </VStack>
  );
}

/** A labelled row of choices, saved by whoever owns `onSelect`. */
function ChipRow<T extends string>({
  label,
  hint,
  values,
  selected,
  testIDPrefix,
  onSelect,
}: {
  label: string;
  hint?: string;
  values: readonly T[];
  selected: T;
  testIDPrefix?: string;
  onSelect: (value: T) => void;
}) {
  return (
    <VStack space="xs">
      <Text size="xs" className="text-muted-foreground">
        {label}
      </Text>
      {hint ? (
        <Text size="2xs" className="text-muted-foreground">
          {hint}
        </Text>
      ) : null}
      <HStack space="xs" className="flex-wrap">
        {values.map((v) => (
          <Pressable
            key={v}
            testID={testIDPrefix ? `${testIDPrefix}.${v}` : undefined}
            aria-selected={selected === v}
            onPress={() => { onSelect(v); }}
            className={`rounded-full px-3 py-1.5 ${selected === v ? 'bg-primary/15' : 'bg-muted'}`}
          >
            <Text size="sm" className={selected === v ? 'text-primary' : 'text-muted-foreground'}>
              {v}
            </Text>
          </Pressable>
        ))}
      </HStack>
    </VStack>
  );
}

/**
 * What the host allows, for someone who cannot change it: where agents run
 * and what they may reach, and how long a deleted chat is kept. Read from the
 * public config, so it needs no admin route.
 */
function HostSummary({ config }: { config: ReturnType<typeof useServerConfig>['config'] }) {
  if (!config) return null;
  const { sandbox } = config;
  const where =
    sandbox.mode === 'container'
      ? `Agents on this server run in isolated containers, ${sandbox.allowNetwork ? 'with' : 'without'} network access.`
      : sandbox.mode === 'host'
        ? 'Agents on this server run directly on the server, with no isolation.'
        : 'Agents cannot run tools on this server.';
  const kept =
    config.deletedChatRetentionDays === null
      ? 'Deleting a chat erases it.'
      : `A deleted chat is kept for ${String(config.deletedChatRetentionDays)} days for an administrator to review.`;
  return (
    <Box testID="settings.host.summary">
      <Text size="sm" className="text-foreground">
        {where}
      </Text>
      <Text testID="settings.host.retention.summary" size="xs" className="mt-1 text-muted-foreground">
        {kept}
      </Text>
    </Box>
  );
}

/**
 * What changing the endpoint will do, in the terms the person changing it is
 * actually working in.
 *
 * Deliberately names both addresses rather than saying "the server address":
 * the case this exists for is an admin moving a deployment from a bare IP to a
 * domain, and a transposed digit or a DNS record that has not propagated yet
 * is indistinguishable from a server that is down. Saying which way it is
 * moving is what makes a typo visible before it is committed.
 *
 * It also says how to get back, because the honest answer is reassuring: the
 * app keeps working from cache while signed in, so this page stays reachable
 * and the change is reversible right here. The point of no return is signing
 * out, not saving.
 */
function endpointWarning(current: string, next: string): string {
  // `current` is the server in use, named as the hint under the field names
  // it (a desktop Tailscale client's host, not its sidecar's loopback), not
  // the stored override: on every auto-detected install the override is ''
  // while a real resolved address is in use.
  const from = current.trim();
  const to = next.trim();
  if (!to) {
    return (
      `This app will stop using ${from || 'the address you set'} and go back to finding a ` +
      'server automatically. If it finds none, you will not be able to reach your server ' +
      'from this device. You can set an address again on this page while you are still ' +
      'signed in.'
    );
  }
  return (
    `Everything in this app will talk to ${to}${from ? ` instead of ${from}` : ''}. ` +
    'If that address is wrong, or is not reachable from this device yet, you will lose access ' +
    'to your server — including the ability to sign in again once you sign out. ' +
    'While you stay signed in you can change it back on this page.'
  );
}
