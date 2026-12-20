import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Keyboard } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { Pressable } from '@/components/ui/pressable';
import { Sidebar } from './Sidebar';
import { UpdateReadyBanner } from './UpdateReadyBanner';
import { ConnectionBanner } from './ConnectionBanner';
import { NoticeBanner } from './NoticeBanner';
import { SettingsPanel } from '@/components/settings/SettingsPanel';
import { ChangelogModal } from '@/components/settings/ChangelogModal';
import { startMonitor } from '@/lib/connectionMonitor';
import { dismissNotice, setOpenConversation, useNotice } from '@/hooks/useNoticeState';
import { useNotificationSocket } from '@/hooks/useNotificationSocket';
import { takePendingTap } from '@/lib/pushPayload';
import { useUnread, useUnreadLoader } from '@/hooks/useUnread';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useAccountDefaultsLoader } from '@/hooks/useAccountDefaults';
import { SETTINGS_CLOSED, settingsNav, type SettingsEntry, type SettingsPage } from '@/lib/settingsNav';
import type { SurfaceId } from '@/lib/types';

/**
 * The thread a notice asked for, waiting for the screen it belongs to.
 *
 * Module-level rather than in the shell's state, because the press happens
 * before that screen mounts and expo-router mounts only the focused one — the
 * same reason `newChatRequest` is handed down rather than pushed. Consumed once,
 * by the screen it is for.
 */
let pendingOpenRequest: { conversationId: string; at: number } | null = null;

export function consumePendingOpen(): string | null {
  const pending = pendingOpenRequest;
  pendingOpenRequest = null;
  return pending?.conversationId ?? null;
}

/** Ask the current screen to open a thread. Used when it is already mounted. */
let openRequestListener: ((conversationId: string) => void) | null = null;

export function onRequestOpen(listener: (conversationId: string) => void): () => void {
  openRequestListener = listener;
  return () => {
    if (openRequestListener === listener) openRequestListener = null;
  };
}

function requestOpenConversation(conversationId: string): void {
  openRequestListener?.(conversationId);
}

export interface ShellState {
  /** True when the sidebar is a slide-over (medium/narrow layouts). */
  overlaySidebar: boolean;
  openSidebar: () => void;
  /** Opens the settings panel on its menu, or straight at one page (with
   * the menu under it, for Back). */
  openSettings: (page?: SettingsPage, params?: Record<string, string>) => void;
  /** Settings or the changelog is open: what a screen's self-opening
   * overlay waits for. */
  overlayOpen: boolean;
  /** The sidebar's New chat, waiting for the chat screen to act on it: a
   * token per press, null once taken. Held here because the press usually
   * comes from another screen, before the chat screen has mounted. */
  newChatRequest: number | null;
  consumeNewChat: () => void;
}

const ShellContext = createContext<ShellState | null>(null);

/** Whether the sidebar is a slide-over, outside AppShell too (then false). */
export function useOverlaySidebar(): boolean {
  return useContext(ShellContext)?.overlaySidebar ?? false;
}

/**
 * Hands the shell to something rendered through a portal (the settings
 * panel): gluestack's portal mounts its children at the overlay root, above
 * AppShell, where the shell's own provider does not reach.
 */
export function ShellBridge({ value, children }: { value: ShellState; children: React.ReactNode }) {
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell(): ShellState {
  const ctx = useContext(ShellContext);
  if (!ctx) throw new Error('useShell must be used within AppShell');
  return ctx;
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const breakpoint = useBreakpoint();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const pathname = usePathname();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settings, dispatchSettings] = useReducer(settingsNav, SETTINGS_CLOSED);
  // Bumped on every opening, so the menu starts each one clean.
  const [settingsOpening, setSettingsOpening] = useState(0);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [newChatRequest, setNewChatRequest] = useState<number | null>(null);

  // One connection monitor for the signed-in app, whichever screen is open —
  // screens come and go with the Slot, and their sockets with them.
  useEffect(() => startMonitor(), []);
  // The account's defaults for new conversations, for every screen.
  useAccountDefaultsLoader();
  // The sidebar's unread counts, for every screen.
  useUnreadLoader();
  // Notifications ride a socket of their own, for the reason in
  // hooks/useNotificationSocket.ts: a notice is about a thread nobody has open.
  useNotificationSocket();
  const notice = useNotice();
  const unread = useUnread();

  const overlaySidebar = breakpoint !== 'wide';
  // The first segment, not the whole path: a routine's chat lives at
  // `/routines/<id>`, and matching on the full path would leave the sidebar
  // with nothing highlighted the moment you opened one.
  const activeSurface = (pathname.split('/')[1] || 'chat') as SurfaceId;

  /**
   * A screen that shows no thread is not looking at one.
   *
   * The session hooks clear their own open thread when their screen closes, but
   * only the ones that unmount — and expo-router keeps a screen mounted behind
   * another, so navigating away from the agent surface leaves its thread "open" as
   * far as the shell's notification socket is concerned. Suppression would then
   * read that and stay quiet about a thread nobody is looking at.
   *
   * Cleared here, from the route, rather than by each screen: this is the one place
   * that knows what is actually on screen.
   */
  useEffect(() => {
    if (activeSurface !== 'chat' && activeSurface !== 'agent') setOpenConversation(null);
  }, [activeSurface]);

  const navigate = useCallback(
    (surface: SurfaceId) => {
      setSidebarOpen(false);
      router.push(`/${surface}` as never);
    },
    [router],
  );

  /**
   * Open the thread a notice is about.
   *
   * Rides the same request slot as the sidebar's New chat: the press usually
   * comes from the shell, before the screen it wants has mounted, and expo-router
   * mounts only the focused screen. A routine's run belongs to its routine's
   * history rather than to the thread list, so it lands on the routines screen.
   */
  const openConversationFromNotice = useCallback(
    (opened: { conversationId: string; surface: 'chat' | 'agent' | 'routine' }) => {
      setSidebarOpen(false);
      if (opened.surface === 'routine') {
        navigate('routines');
        return;
      }
      if (opened.surface === activeSurface) {
        // Already on the screen: it takes the request from its own state, the
        // same way a New chat does when pressed twice.
        requestOpenConversation(opened.conversationId);
        return;
      }
      pendingOpenRequest = { conversationId: opened.conversationId, at: Date.now() };
      navigate(opened.surface);
    },
    [navigate, activeSurface],
  );

  // A notification's tap that arrived before anything could navigate — a cold
  // start, which is the case push exists for. Read through refs: the tap is taken
  // once, on mount, and a later render must not take a second one or re-navigate.
  const tapTargetRef = useRef({ navigate, activeSurface });
  tapTargetRef.current = { navigate, activeSurface };
  useEffect(() => {
    const tap = takePendingTap();
    if (!tap?.conversationId) return;
    const { navigate: go, activeSurface: surface } = tapTargetRef.current;
    // Handed to whichever screen owns that surface: the same slot a tap on an
    // already-open screen uses.
    if (tap.surface === 'routine') {
      go('routines');
      return;
    }
    if (tap.surface === surface) {
      requestOpenConversation(tap.conversationId);
      return;
    }
    pendingOpenRequest = { conversationId: tap.conversationId, at: Date.now() };
    go(tap.surface);
  }, []);

  const shell = useMemo<ShellState>(
    () => ({
      overlaySidebar,
      openSidebar: () => {
        // With a composer focused, the software keyboard would otherwise sit
        // on top of the slide-over and hide the drawer's footer (sign-out).
        Keyboard.dismiss();
        setSidebarOpen(true);
      },
      openSettings: (page?: SettingsPage, params?: Record<string, string>) => {
        setSidebarOpen(false);
        setSettingsOpening((n) => n + 1);
        dispatchSettings({ type: 'open', entry: page ? { page, ...(params ? { params } : {}) } : undefined });
      },
      overlayOpen: settings.open || changelogOpen,
      newChatRequest,
      consumeNewChat: () => { setNewChatRequest(null); },
    }),
    [overlaySidebar, settings.open, changelogOpen, newChatRequest],
  );

  // Over the panel, which stays: the panel is a view in the shell, not a
  // modal, so this is one modal over a view and Back still has somewhere to go.
  const openChangelog = useCallback(() => { setChangelogOpen(true); }, []);
  const settingsBack = useCallback(() => { dispatchSettings({ type: 'back' }); }, []);
  const settingsClose = useCallback(() => { dispatchSettings({ type: 'close' }); }, []);
  const settingsPush = useCallback((entry: SettingsEntry) => { dispatchSettings({ type: 'push', entry }); }, []);

  const sidebar = (
    <Sidebar
      activeSurface={activeSurface}
      onNavigate={navigate}
      onOpenSettings={() => { shell.openSettings(); }}
      unreadCounts={unread.counts}
      onNewChat={() => {
        setNewChatRequest(Date.now());
        // Pushing /chat over /chat mounts a second screen, and the one going
        // away would take the request; the open one takes it in place.
        if (pathname === '/chat') setSidebarOpen(false);
        else navigate('chat');
      }}
    />
  );

  return (
    <ShellContext.Provider value={shell}>
      {/* Inset the whole shell below the status bar / above the home indicator.
          Web reports zero insets, so this is a no-op there. */}
      <Box
        className="flex-1 bg-background"
        // Hidden from screen readers while the settings panel covers it.
        aria-hidden={settings.open}
        importantForAccessibility={settings.open ? 'no-hide-descendants' : 'auto'}
        style={{
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        {/* Above everything, the sidebar included: whether the server can be
            reached is a fact about the whole app. */}
        <ConnectionBanner />
        {/* Below the connection banner and above everything else: whether the
            server can be reached outranks whether a chat finished. */}
        {notice && (
          <NoticeBanner
            notice={notice}
            onOpen={(opened) => {
              dismissNotice();
              openConversationFromNotice(opened);
            }}
            onDismiss={dismissNotice}
          />
        )}
        <HStack className="h-full flex-1 bg-background">
          {!overlaySidebar && sidebar}
          <Box className="h-full flex-1">
            {/* One banner for the whole shell: an update being ready is a fact
                about the app, not about the screen someone is on. */}
            <UpdateReadyBanner />
            <Box className="flex-1">{children}</Box>
          </Box>

          {overlaySidebar && sidebarOpen && (
            <>
              <Pressable
                testID="shell.sidebarScrim"
                onPress={() => { setSidebarOpen(false); }}
                className="absolute inset-0 bg-scrim"
              />
              <Box className="absolute bottom-0 left-0 top-0 shadow-lg">{sidebar}</Box>
            </>
          )}
        </HStack>
      </Box>
      {/* One settings panel for the whole shell, over every screen: each
          screen used to render its own modal, so Settings did nothing on a
          screen that had forgotten to. */}
      <SettingsPanel
        shell={shell}
        state={settings}
        opening={settingsOpening}
        onBack={settingsBack}
        onClose={settingsClose}
        onPush={settingsPush}
        onOpenChangelog={openChangelog}
      />
      <ChangelogModal open={changelogOpen} onClose={() => { setChangelogOpen(false); }} />
    </ShellContext.Provider>
  );
}
