import { useEffect, useRef } from 'react';
import { createChatSocket, type ServerMessage } from '@loxaic/api-client';
import { useEndpoint } from '@/hooks/useEndpoint';
import { useSession } from '@/lib/session';
import { getOpenConversation, observeNotice } from '@/hooks/useNoticeState';
import { setUnreadMarks } from '@/hooks/useUnread';
import { marksFromNotice } from '@/lib/unreadStore';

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
 * **Deliberately not tracked by the connection monitor**, unlike every other
 * client socket. `derive` calls the app online only when *every* tracked socket
 * is open (`lib/connectionMonitorCore.ts`), and that rule is right for the
 * sockets a screen replaces on a resume: one of them being late is the same as
 * one of them being gone. This socket is not replaced by a screen — it outlives
 * every screen and is opened after them — so tracking it would hold the whole app
 * in "reconnecting", flashing the offline banner, every time it connected a
 * moment behind the chat socket. A notice is a convenience; a false "you are
 * offline" is not. The sessions' own sockets already report reachability, and
 * they are the ones anything user-facing is gated on.
 *
 * It reconnects on its own, on the monitor's request, which is what a resume and
 * a Retry both ask for. It never subscribes to a stream and never sends a
 * message, so it cannot disturb the sessions that do.
 */
const RECONNECT_MS = 3_000;

export function useNotificationSocket(): void {
  const { token } = useSession();
  const endpoint = useEndpoint();
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onEvent = (event: ServerMessage) => {
      // The shell's answer, not a screen's: this socket belongs to the shell, so it
      // reads whatever the app last said it was looking at (`setOpenConversation`)
      // rather than guessing. Without it a banner would be raised over the very
      // thread carrying the answer — the one case it must never do.
      observeNotice(event, getOpenConversation());
      // And the thread's dot, live: a list carries marks only when it loads. Here
      // rather than in `observeNotice`, which every socket calls and which stays
      // free of the unread store's session and connection imports.
      if (event.type === 'notification.item') {
        setUnreadMarks(marksFromNotice(event.conversation_id, getOpenConversation()));
      }
    };

    const connect = () => {
      timer = null;
      // **No `deviceId` here, on purpose** — the two session sockets name
      // themselves and this one must not. Focus is stored per
      // `(userId, deviceId)` and cleared when a socket with an id closes
      // (`ws/delivery.ts`); this socket reconnects on its own rhythm, so sharing
      // the screens' id would wipe the focus they set every time it dropped. It
      // never sends `notifications.focus` — a screen owns that — and it is
      // receive-only, so it loses nothing by being unnamed.
      const ws = createChatSocket(token, onEvent);
      ws.onopen = () => { attempt = 0; };
      ws.onclose = () => {
        if (cancelled) return;
        // Its own backoff, capped: the sessions have one too and both are talking
        // to the same server, so a long outage retries at the same rhythm rather
        // than one hammering a server the other has already given up on.
        attempt += 1;
        timer = setTimeout(connect, Math.min(1_000 * attempt, RECONNECT_MS));
      };
      wsRef.current = ws;
    };

    connect();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [token, endpoint]);
}