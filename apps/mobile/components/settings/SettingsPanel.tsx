import { useEffect, useMemo, useState } from 'react';
import { BackHandler, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Overlay } from '@gluestack-ui/core/overlay/creator';
import { Box } from '@/components/ui/box';
import { Pressable } from '@/components/ui/pressable';
import { getCluster } from '@loxaic/api-client';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useEndpoint } from '@/hooks/useEndpoint';
import { useInstanceState } from '@/hooks/useInstanceState';
import { electronBridge } from '@/lib/endpoint';
import { currentEntry, type SettingsEntry, type SettingsNavState, type SettingsPage } from '@/lib/settingsNav';
import { ESCAPE_OWNERS, escapeInDraft, overlayAbovePanel } from '@/lib/settingsEscape';
import { hostDisplayName } from '@/lib/settingsScopes';
import { SettingsMenu } from './SettingsMenu';
import { SettingsPanelContext, type SettingsPanelApi } from './SettingsPanelContext';
import { AccountPage } from './pages/AccountPage';
import { CheckinsPage } from './pages/CheckinsPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { DefaultsPage } from './pages/DefaultsPage';
import { DevicesPage } from './pages/DevicesPage';
import { GithubPage } from './pages/GithubPage';
import { HostModelsPage } from './pages/HostModelsPage';
import { LocationPage } from './pages/LocationPage';
import { McpPage } from './pages/McpPage';
import { PermissionsPage } from './pages/PermissionsPage';
import { ProvidersPage } from './pages/ProvidersPage';
import { SandboxPage } from './pages/SandboxPage';
import { SandboxesPage } from './pages/SandboxesPage';
import { ServerPage } from './pages/ServerPage';
import { SkillsPage } from './pages/SkillsPage';
import { DeviceStoragePage } from './pages/DeviceStoragePage';
import { ImageManager } from '@/components/images/ImageManager';
import { ShellBridge, type ShellState } from '@/components/shell/AppShell';
import { ConnectionBanner } from '@/components/shell/ConnectionBanner';

function PageView({ page }: { page: SettingsPage }) {
  switch (page) {
    case 'account': return <AccountPage />;
    case 'defaults': return <DefaultsPage />;
    case 'checkins': return <CheckinsPage />;
    case 'notifications': return <NotificationsPage />;
    case 'location': return <LocationPage />;
    case 'permissions': return <PermissionsPage />;
    case 'mcp': return <McpPage />;
    case 'skills': return <SkillsPage />;
    case 'github': return <GithubPage />;
    case 'devices': return <DevicesPage view="account" />;
    case 'sandboxes': return <SandboxesPage />;
    case 'myImages': return <ImageManager scope="personal" />;
    case 'providers': return <ProvidersPage />;
    case 'hostModels': return <HostModelsPage />;
    case 'server': return <ServerPage />;
    case 'sandbox': return <SandboxPage />;
    case 'containerImages': return <ImageManager scope="shared" />;
    case 'allDevices': return <DevicesPage view="host" />;
    case 'deviceStorage': return <DeviceStoragePage />;
  }
}

/**
 * Keeps the keyup of an Escape the panel used from every overlay underneath
 * it: gluestack dismisses on keyup at `document.body`, and a capturing
 * listener on window runs first. Not tied to the panel's lifetime, since an
 * Escape at the menu closes the panel before its keyup arrives.
 */
function swallowEscapeKeyUp(): void {
  const onUp = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    window.removeEventListener('keyup', onUp, true);
  };
  window.addEventListener('keyup', onUp, true);
  // A keyup that never comes (focus left the window) must not eat a later one.
  setTimeout(() => { window.removeEventListener('keyup', onUp, true); }, 1000);
}

/**
 * Settings, as a panel over the app rather than a stack of screens: most of
 * the window on a wide screen, all of it on a phone. A row opens its page in
 * the panel, in place of the menu, and Back returns to it (lib/settingsNav.ts).
 *
 * Drawn through gluestack's `Overlay`, the portal layer its modals use, so
 * it stacks by when it opened: over a dialog already up (the routine form,
 * whose model picker opens Settings), and under the dialogs its own pages open
 * (adding an MCP server, a provider, a confirm).
 */
export function SettingsPanel({
  shell,
  state,
  opening,
  onBack,
  onClose,
  onPush,
  onOpenChangelog,
}: {
  /** Passed through: the portal mounts outside AppShell's provider. */
  shell: ShellState;
  state: SettingsNavState;
  /** Bumped on every opening (SettingsMenu resets its drafts on it). */
  opening: number;
  onBack: () => void;
  onClose: () => void;
  onPush: (entry: SettingsEntry) => void;
  onOpenChangelog: () => void;
}) {
  const breakpoint = useBreakpoint();
  const insets = useSafeAreaInsets();
  const instance = useInstanceState();
  const endpoint = useEndpoint();
  const [cluster, setCluster] = useState<{ self: string | null; name: string | null }>({ self: null, name: null });
  const entry = currentEntry(state);

  // Asked on every opening: the menu names the host, and which host this is
  // can change between openings (Change host, a new address).
  useEffect(() => {
    if (!state.open) return;
    let current = true;
    getCluster()
      .then((c) => {
        if (current) setCluster({ self: c?.hosts.find((h) => h.self)?.name ?? null, name: c?.cluster.name ?? null });
      })
      .catch(() => undefined);
    return () => { current = false; };
  }, [state.open, opening]);

  // A desktop that runs the server knows the name it hosts as.
  const desktopHostName =
    electronBridge() !== null && instance && (instance.mode === 'solo' || instance.mode === 'host')
      ? (instance.host?.name ?? null)
      : null;
  const hostName = hostDisplayName({
    desktopHostName,
    clusterSelfName: cluster.self,
    clusterName: cluster.name,
    endpoint,
  });

  // Escape and Android's back go back one level, as the header's Back does,
  // and from the menu close the panel. Not the overlay's own handling: on the
  // web it sends Escape to every open overlay at once, so closing a page's
  // dialog also took the page. A dialog, menu or popover above the panel takes
  // its own Escape (lib/settingsEscape.ts); one left underneath it (the
  // routine form, whose model picker opens Settings) must not, so an Escape
  // the panel used is kept from them (swallowEscapeKeyUp).
  // On Android, BackHandler already asks the newest handler first.
  useEffect(() => {
    if (!state.open) return undefined;
    if (Platform.OS === 'android') {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        onBack();
        return true;
      });
      return () => { sub.remove(); };
    }
    if (Platform.OS !== 'web' || typeof document === 'undefined') return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || escapeInDraft(e.target)) return;
      const panel = document.querySelector('[data-testid="settings.panel"]');
      if (overlayAbovePanel(panel, Array.from(document.querySelectorAll(ESCAPE_OWNERS)))) return;
      swallowEscapeKeyUp();
      onBack();
    };
    // keydown, before any dialog's own keyup handler has closed it.
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); };
  }, [state.open, onBack]);

  const api = useMemo<SettingsPanelApi>(
    () => ({ push: onPush, back: onBack, close: onClose, hostName, params: entry?.params ?? {} }),
    [onPush, onBack, onClose, hostName, entry],
  );

  if (!state.open) return null;

  const narrow = breakpoint === 'narrow';
  return (
    <Overlay isOpen isKeyboardDismissable={false} animationPreset="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
      {/* Inside the overlay, not around it: its portal mounts what it holds
          at the overlay root, which no provider out here reaches. */}
      <ShellBridge value={shell}>
      <SettingsPanelContext.Provider value={api}>
      <Box className="absolute inset-0 items-center justify-center" style={narrow ? undefined : { padding: 24 }}>
        <Pressable
          testID="settings.scrim"
          accessibilityLabel="Close settings"
          onPress={onClose}
          className="absolute inset-0 bg-scrim"
        />
        <Box
          testID="settings.panel"
          // A drag region works through whatever is drawn over it, so on macOS
          // the header under the panel would take its clicks as window drags.
          // Not the scrim: the window could not be moved with Settings open.
          className={`web:app-no-drag ${
            narrow
              ? 'h-full w-full bg-background'
              : 'h-[90%] w-[94%] max-w-[1100px] overflow-hidden rounded-xl border border-border bg-background shadow-lg'
          }`}
          style={narrow ? { paddingTop: insets.top, paddingBottom: insets.bottom } : undefined}
        >
          {/* The shell's own is under this panel: hidden on a phone, and out
              of reach behind the scrim on a wide window. */}
          <ConnectionBanner area="settings" atWindowTop={narrow} />
          <SettingsMenu
            opening={opening}
            hidden={entry !== null}
            hostName={hostName}
            onClose={onClose}
            onOpenPage={(page) => { onPush({ page }); }}
            onOpenChangelog={onOpenChangelog}
          />
          {entry && (
            // Keyed by the whole entry, so a page aimed elsewhere (Host Models
            // for another device) starts fresh rather than keeping the last.
            <Box key={`${entry.page}:${JSON.stringify(entry.params ?? {})}`} testID={`settings.page.${entry.page}`} className="flex-1">
              <PageView page={entry.page} />
            </Box>
          )}
        </Box>
      </Box>
      </SettingsPanelContext.Provider>
      </ShellBridge>
    </Overlay>
  );
}
