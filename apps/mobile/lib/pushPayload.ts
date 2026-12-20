/**
 * A push notification's tap, held until the app can act on it.
 *
 * A notification can be tapped three ways, and only one of them has the app
 * already running: it can arrive while a thread is open (nothing to do), while
 * the app is in the background (the router is there), or on a **cold start** —
 * where the process begins with no route mounted, no session read yet, and no
 * place to put the tap. Without somewhere to hold it, the first kind of push
 * the app is started by simply does nothing, which is the whole point of push.
 *
 * So: the tap is recorded when it arrives, and `takePendingTap` hands it over
 * exactly once, when something is ready to navigate. Pure, and keyed on the
 * notification id, because a cold start replays the tap and the same
 * notification can also arrive over the socket while the app boots.
 */

export interface PushTap {
  /** The notification's id, so a repeat is dropped. */
  notificationId: string;
  conversationId: string | null;
  /** Which surface the thread belongs to, so the right screen opens. */
  surface: 'chat' | 'agent' | 'routine';
}

let pending: PushTap | null = null;

/** Record a tap. A second tap for the notification already waiting replaces
 * none of it: the first is the one the person tapped. */
export function recordTap(tap: PushTap): void {
  if (pending?.notificationId === tap.notificationId) return;
  pending = tap;
}

/** Hand over the waiting tap, once. Null when there is none, which is the
 * ordinary case — most launches were not started by a notification. */
export function takePendingTap(): PushTap | null {
  const tap = pending;
  pending = null;
  return tap;
}

/** Peek without consuming: a screen that is not ready to navigate can look
 * without taking the tap away from whoever is. */
export function peekPendingTap(): PushTap | null {
  return pending;
}

export function clearPendingTap(): void {
  pending = null;
}

/**
 * Parse a push payload into a tap.
 *
 * The payload is whatever the notification carried — an Expo `data` object, or
 * a Web Push payload's `data`. Both are untrusted in the sense that a client
 * could have been handed anything, so only the fields that matter are read and
 * a conversation id that is not one is dropped: the app would otherwise try to
 * open a thread with a nonsense id and be told it does not exist.
 */
export function parsePushPayload(data: unknown): PushTap | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  const conversationId = typeof record.conversationId === 'string' ? record.conversationId : null;
  const surface = record.surface === 'agent' || record.surface === 'routine' || record.surface === 'chat' ? record.surface : 'chat';
  if (!conversationId) return null;
  // A uuid, and nothing else: the same shape the server validates with, so a
  // tap can never reach a query it cannot be answered by.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) return null;
  return { notificationId: typeof record.notificationId === 'string' ? record.notificationId : conversationId, conversationId, surface };
}

/** For tests: forget any waiting tap. */
export function __resetPendingTapForTest(): void {
  pending = null;
}
