import { useCallback, useEffect, useRef, useState } from 'react';
import type { ServerMessage } from '@loxaic/api-client';
import { NOTICE_DURATION_MS, shouldShowNotice, type Notice } from '@/lib/notificationCore';
import { marksFromNotice } from '@/lib/unreadStore';
import { setUnreadMarks } from './useUnread';

/**
 * The shell's notice: the newest thing that happened in a conversation this
 * device is not looking at.
 *
 * One copy for the whole app, held in a module rather than in a component's
 * state: chat and agent are separate screens with separate sockets, and a run
 * finishing on the agent surface must raise a banner the user sees whichever
 * screen they are on. `useChatSession` and `useAgentSession` both fold their
 * socket's messages through `observe`; the shell reads `useNotice`.
 *
 * Two rules, both pure and tested (`lib/notificationCore.ts`):
 * - a device **looking at that thread** is not shown anything — the answer is
 *   already on their screen and a banner would cover it;
 * - a notice is shown **once**: a reconnect that replays it, or the same run
 *   announced by both surfaces' sockets, raises one banner.
 *
 * This hook does not listen to AppState. The connection monitor owns that
 * (apps/mobile/AGENTS.md).
 */

let current: Notice | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
/** Shown already, so a replay is dropped rather than raising a second banner. */
const seen = new Set<string>();
const SEEN_MAX = 200;

function notify(): void {
  for (const l of listeners) l();
}

function scheduleDismiss(notice: Notice): void {
  if (timer) clearTimeout(timer);
  // Cleared on every new notice, so a second one gets its full time rather than
  // inheriting the first's remaining seconds.
  timer = setTimeout(() => {
    if (current?.notificationId === notice.notificationId) {
      current = null;
      notify();
    }
  }, NOTICE_DURATION_MS);
}

export function getNotice(): Notice | null {
  return current;
}

export function subscribeNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Show a notice, unless this device is looking at that conversation or has
 * already seen it. Returns whether it was shown.
 *
 * A notice suppressed by *where the person is* is not recorded as seen. Every
 * socket of a person receives the same notice, so the screen's socket folds it
 * while its thread is on screen and the shell's socket folds the same id a moment
 * later, with the person by then on another screen. Marking it seen on the first
 * fold would drop it on the second, and the banner would never appear for any
 * notice a screen saw first — which is every one of them.
 *
 * A notice already *shown* is recorded, because that is the replay this guards
 * against: a reconnect handing back what is on screen now.
 */
export function showNotice(notice: Notice, openConversationId: string | null): boolean {
  if (seen.has(notice.notificationId)) return false;
  if (!shouldShowNotice(notice, openConversationId)) return false;
  seen.add(notice.notificationId);
  if (seen.size > SEEN_MAX) {
    for (const stale of [...seen].slice(0, seen.size - SEEN_MAX)) seen.delete(stale);
  }
  current = notice;
  scheduleDismiss(notice);
  notify();
  return true;
}

/**
 * Which thread the app is looking at, set by whoever knows.
 *
 * A session hook knows it from its screen; the shell's own notification socket
 * knows nothing and must not invent an answer. Holding it here rather than in each
 * caller is what lets one socket — the shell's — decide suppression for a notice
 * that arrived while no screen with a thread was the one that raised it.
 */
let openConversation: string | null = null;

export function setOpenConversation(conversationId: string | null): void {
  openConversation = conversationId;
}

export function getOpenConversation(): string | null {
  return openConversation;
}

export function dismissNotice(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (current === null) return;
  current = null;
  notify();
}

/** Fold one socket message. Anything that is not a notice is ignored, so a
 * surface can call this from its `onmessage` without filtering first. */
export function observeNotice(message: ServerMessage, openConversationId: string | null): void {
  if (message.type !== 'notification.item') return;
  // The thread's dot, live: the list only carries marks when it loads.
  setUnreadMarks(marksFromNotice(message.conversation_id, openConversationId));
  showNotice(
    {
      notificationId: message.notification_id,
      conversationId: message.conversation_id,
      conversationTitle: message.conversation_title,
      trigger: message.trigger,
      body: message.body,
      surface: message.surface,
    },
    openConversationId,
  );
}

/** Forget every notice: a sign-out, or a server switch. */
export function resetNotices(): void {
  seen.clear();
  dismissNotice();
}

/** For tests. */
export function __resetNoticeStateForTest(): void {
  resetNotices();
}

/**
 * The session-facing half: feeds a surface's socket messages in, and holds the
 * open thread so the suppression rule has something to compare against.
 */
/**
 * `openConversationId` may be a plain value or a ref's contents: a session hook
 * holds the open thread in state, and the shell's own socket holds nothing and
 * suppresses on the server's focus instead.
 */
export function useNoticeState(openConversationId?: string | null | { readonly current: string | null }) {
  const openRef = useRef<string | null>(null);
  openRef.current =
    typeof openConversationId === 'object' && openConversationId !== null && 'current' in openConversationId
      ? openConversationId.current
      : (openConversationId ?? null);
  // A re-render is not needed for the banner itself — the shell subscribes to
  // the module directly — but the session hooks want a stable identity to put
  // in their socket effect's dependency list.
  const observe = useCallback(
    (message: ServerMessage) => {
      observeNotice(message, openRef.current);
    },
    [],
  );
  return { observe, dismiss: dismissNotice };
}

/** The shell's read side. */
export function useNotice(): Notice | null {
  const [state, setState] = useState<Notice | null>(current);
  useEffect(() => subscribeNotice(() => { setState(current); }), []);
  return state;
}
