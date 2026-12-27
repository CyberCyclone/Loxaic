/**
 * Which of a person's devices is looking at which conversation right now —
 * process-local, like the run registry and device-presence.
 *
 * Suppression is keyed on the **device**, not the person: a phone open on the
 * thread that just finished should not buzz, but a laptop on a different thread
 * should still get the notification. Each install has a `deviceId` of its own
 * (the same one it registers push tokens with), and a socket says what it is
 * looking at over `notifications.focus`.
 *
 * A device with no live socket is *not* looking at anything, which is the whole
 * point: a phone that was closed while the run finished is exactly the device
 * that must be woken. Focus is therefore forgotten when a socket closes, rather
 * than left standing for a while.
 */

/** "userId\0deviceId" → the conversation id that device is looking at. */
const focused = new Map<string, string>();

const key = (userId: string, deviceId: string) => `${userId}\u0000${deviceId}`;

/** Record what `deviceId` is looking at. Null means "the app is open but no
 * thread is", which suppresses nothing. */
export function setDeviceFocus(userId: string, deviceId: string, conversationId: string | null): void {
  const k = key(userId, deviceId);
  if (conversationId === null) focused.delete(k);
  else focused.set(k, conversationId);
}

/** Forget a device entirely: its socket closed, or it signed out. */
export function clearDeviceFocus(userId: string, deviceId: string): void {
  focused.delete(key(userId, deviceId));
}

/** Forget everything a person's devices said, on sign-out and in tests. */
export function clearPersonFocus(userId: string): void {
  const prefix = `${userId}\u0000`;
  for (const k of [...focused.keys()]) if (k.startsWith(prefix)) focused.delete(k);
}

/** What a device is looking at, or null. */
export function deviceFocus(userId: string, deviceId: string): string | null {
  return focused.get(key(userId, deviceId)) ?? null;
}

/**
 * Whether a push to this device would be noise: it is looking at the very
 * conversation the notification is about.
 *
 * A device that is not registered at all (`deviceId` empty) is never suppressed
 * — an install that never told the server its id must still be woken rather
 * than silently stay quiet forever.
 */
export function isDeviceFocused(userId: string, deviceId: string, conversationId: string): boolean {
  if (!deviceId) return false;
  return focused.get(key(userId, deviceId)) === conversationId;
}

/** Whether any of this person's devices is looking at this conversation.
 *
 * Asked of the registry rather than of a list of registered tokens: focus is a
 * fact about a person's screens, and a deployment with push switched off still
 * has a phone open on the thread. Deciding the dot from the devices a transport
 * can reach would put a dot on a conversation somebody is reading. */
export function anyDeviceFocused(userId: string, conversationId: string): boolean {
  const prefix = `${userId}\u0000`;
  for (const [k, value] of focused) {
    if (k.startsWith(prefix) && value === conversationId) return true;
  }
  return false;
}

/** For tests: the whole registry, for assertions that nothing leaked. */
export function __focusedCountForTest(): number {
  return focused.size;
}
