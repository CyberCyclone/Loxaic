import { useEffect, useRef } from 'react';
import { createChatSocket, type ServerMessage } from '@loxaic/api-client';
import { useEndpoint } from '@/hooks/useEndpoint';
import { trackSocket, untrackSocket } from '@/lib/connectionMonitor';
import { useSession } from '@/lib/session';
import { getOpenConversation, observeNotice } from '@/hooks/useNoticeState';

/**
 * The socket that carries notifications.
 *
 * It belongs to the shell, not to a screen, and that is the whole point: the
 * chat, agent and routine screens each own a socket and fold their own thread's
 * events, but a notification is about a conversation *nobody* has open. Folded on
 * a screen, it arrives only while the person happens to be on that screen — which
 * is the opposite of the case it exists for. The Stats screen, the settings panel
 * and the thread list have no socket of their own at all.
 *
 * So this is a third, narrow connection: it carries nothing but notices, reports
 * itself to the connection monitor like every other client socket, and reconnects
 * when the monitor asks it to. It never subscribes to a stream and never sends a
 * message, so it cannot disturb the sessions that do.
 */
const SOCKET_KEY = 'notifications';

export function useNotificationSocket(): void {
  const { token } = useSession();
  const endpoint = useEndpoint();
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    const onEvent = (event: ServerMessage) => {
      // The shell's answer, not a screen's: this socket belongs to the shell, so it
      // reads whatever the app last said it was looking at (`setOpenConversation`)
      // rather than guessing. Without it a banner would be raised over the very
      // thread carrying the answer — the one case it must never do.
      observeNotice(event, getOpenConversation());
    };

    const ws = createChatSocket(token, onEvent);
    trackSocket(SOCKET_KEY, 'connecting');
    ws.onopen = () => { trackSocket(SOCKET_KEY, 'open'); };
    ws.onclose = () => {
      trackSocket(SOCKET_KEY, 'closed');
      if (cancelled) return;
      // The session hooks own their own backoff; this one reconnects on the
      // monitor's request, which is what a resume and a Retry both ask for.
    };
    wsRef.current = ws;
    return () => {
      cancelled = true;
      untrackSocket(SOCKET_KEY);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [token, endpoint]);
}