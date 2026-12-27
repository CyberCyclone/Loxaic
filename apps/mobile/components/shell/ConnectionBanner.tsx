import { CloudOff, RefreshCw } from 'lucide-react-native';
import { Box } from '@/components/ui/box';
import { Button, ButtonText } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { Icon } from '@/components/ui/icon';
import { disconnectedCopy, showsDisconnected, useConnection } from '@/lib/connection';
import { retryNow } from '@/lib/connectionMonitor';
import { useTitleBarInset } from '@/hooks/useTitleBarInset';

/**
 * Tells the user the server is unreachable — once, for the whole app.
 *
 * It used to be rendered by three screens (chat, agent, a routine's chat), so
 * every other screen said nothing while its buttons failed, and a screen's
 * banner went stale when its socket unmounted. It lives in the shell now, above
 * the sidebar and every screen, and reads the one state the connection monitor
 * decides (lib/connectionMonitor.ts). Silent during a grace period: an
 * ordinary app switch replaces the sockets, and a banner flashing on every one
 * of them against a healthy server would teach people to ignore it.
 *
 * Dialogs and sheets cover it, which is why they carry a `DisconnectedNote`.
 * The settings panel covers it too, and is a screen's worth of controls, so it
 * draws this banner again at its own top, under its own testIDs.
 * Same shape as the sandbox-degraded banner on the agent screen, deliberately:
 * one visual language for "something is wrong but the app still works".
 */
export function ConnectionBanner({
  area = 'shell',
  atWindowTop = true,
}: {
  /** Names its testIDs: `<area>.offlineBanner`, `<area>.offlineRetry`. */
  area?: 'shell' | 'settings';
  /** Whether its left edge is the window's top-left corner. */
  atWindowTop?: boolean;
} = {}) {
  const inset = useTitleBarInset();
  const titleBarInset = atWindowTop ? inset : 0;
  const connection = useConnection();
  if (!showsDisconnected(connection)) return null;

  const offline = connection === 'offline';
  return (
    <Box
      testID={`${area}.offlineBanner`}
      className="flex-row items-center gap-2 border-b border-border bg-destructive/10 px-3 py-2"
      // Above everything, so in the desktop app on macOS it is what the window
      // buttons sit on.
      style={titleBarInset ? { paddingLeft: titleBarInset } : undefined}
    >
      <Icon as={offline ? CloudOff : RefreshCw} size="xs" className="text-destructive" />
      <Text size="xs" className="flex-1 text-destructive">
        {disconnectedCopy(connection).banner}
      </Text>
      {/* Only once it has given up waiting: while reconnecting it is already
          trying, as fast as it sensibly can. */}
      {offline && (
        <Button testID={`${area}.offlineRetry`} size="sm" variant="outline" onPress={retryNow}>
          <ButtonText>Retry</ButtonText>
        </Button>
      )}
    </Box>
  );
}
