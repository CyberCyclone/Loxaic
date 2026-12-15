import { getNotificationSummary, markAllConversationsRead, markConversationRead } from '@loxaic/api-client';
import type { NotificationCounts } from '@loxaic/types';
import { useServerReachable } from '@/lib/connection';
import { useSession } from '@/lib/session';
import { currentServerKey } from '@/lib/endpoint';
import { useEffect, useSyncExternalStore } from 'react';
import {
  RESET_UNREAD,
  clearAllMarks,
  clearMark,
  markUnreadFailed,
  markUnreadLoading,
  withCounts,
  withMarks,
  type UnreadState,
} from '@/lib/unreadStore';

/**
 * The app's one copy of unread state (lib/unreadStore.ts).
 *
 * Filled from two places: the conversations list, which carries `unread` per
 * row, and `GET /v1/notifications/summary`, which carries the per-surface
 * counts a device that has not loaded a list yet still shows on its sidebar.
 *
 * Nothing here listens to AppState: the connection monitor owns that and asks
 * for a reconnect through `onReconnectRequest` (apps/mobile/AGENTS.md).
 */

let current: UnreadState = RESET_UNREAD;
let attempt = 0;
let owner: string | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

export function getUnread(): UnreadState {
  return current;
}

export function subscribeUnread(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getUnreadAttempt(): number {
  return attempt;
}

/** Retry from the UI: the loader asks again on each change. */
export function retryUnread(): void {
  attempt += 1;
  notify();
}

/** Fold the list's per-row marks in. Called by whoever loaded the list. */
export function setUnreadMarks(marks: Record<string, boolean>): void {
  current = withMarks(current, marks);
  notify();
}

/** The server's counts, when a notice or a reconnect brought them. */
export function setUnreadCounts(counts: NotificationCounts): void {
  current = withCounts(current, counts);
  notify();
}

/** A thread opened: its dot goes, now rather than at the next reload. */
export function markConversationOpened(conversationId: string): void {
  const next = clearMark(current, conversationId);
  if (next === current) return;
  current = next;
  notify();
}

/** "Mark all read": told to the server, then shown as done. The server's answer
 * wins on the next load; if it failed the dots come back rather than having
 * been silently cleared. */
export async function markAllRead(): Promise<void> {
  const wanted = current;
  current = clearAllMarks(wanted);
  notify();
  try {
    await markAllConversationsRead();
  } catch {
    current = wanted;
    notify();
  }
}

/** Tell the server a thread has been looked at. Fire-and-forget: a thread must
 * open even when the server cannot be reached, and the dot returns if the
 * request fails, because the server never marked it read. */
export function markReadOnServer(conversationId: string): void {
  markConversationOpened(conversationId);
  void markConversationRead(conversationId).catch(() => undefined);
}

/** Forget everything: a sign-out, or a switch to another server. Another
 * account's dots must not show on this one's list. */
export function resetUnread(): void {
  owner = null;
  current = RESET_UNREAD;
  notify();
}

/** This app's one copy of unread state. */
export function useUnread(): UnreadState {
  return useSyncExternalStore(subscribeUnread, getUnread, getUnread);
}

/**
 * Loads the counts once per sign-in and again whenever the server comes back.
 * Mounted once, in AppShell, beside `useAccountDefaultsLoader`.
 *
 * Keyed by nothing at all beyond the signed-in account: the counts are the
 * server's answer about *this* account, and a second server's answer arriving
 * late is dropped by the `wanted()` check after every await.
 */
export function useUnreadLoader(): void {
  const { token, user } = useSession();
  const reachable = useServerReachable();
  const retry = useSyncExternalStore(subscribeUnread, getUnreadAttempt, getUnreadAttempt);
  const userId = user?.id ?? null;

  useEffect(() => {
    if (!token || !userId) {
      resetUnread();
      return;
    }
    const server = currentServerKey() ?? 'unknown';
    if (owner !== null && owner !== `${userId}@${server}`) resetUnread();
    owner = `${userId}@${server}`;
    if (!reachable) return;
    // Checked after every await, so a sign-out or another account signing in
    // meanwhile is never shown this account's counts.
    let live = true;
    const wanted = () => live;
    if (getUnread().source === 'failed') current = markUnreadLoading(current);
    void (async () => {
      try {
        const summary = await getNotificationSummary();
        if (!wanted()) return;
        current = withCounts(current, summary.counts);
        notify();
      } catch {
        if (wanted()) {
          current = markUnreadFailed(current);
          notify();
        }
      }
    })();
    return () => { live = false; };
  }, [token, userId, reachable, retry]);
}
