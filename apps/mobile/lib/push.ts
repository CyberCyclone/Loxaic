import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { registerPushToken, unregisterPushToken, type NotificationTokenKind } from '@loxaic/api-client';
import { ANDROID_CHANNELS, PUSH_PERMISSION_COPY, canOpenDeviceSettings, deviceStorageKey, shouldAskForPermission, type PushState } from './pushCore';
import { getItem, setItem } from './storage';
import { parsePushPayload, recordTap } from './pushPayload';

/**
 * Push registration for native builds — the only file that imports
 * `expo-notifications`, so everything else is written without guarding for the
 * platforms where push does not exist (the same shape as `expo-updates.ts`).
 *
 * Three facts shape this:
 *
 *   1. Every API here throws in Expo Go and in development, where there is no
 *      native push to talk to. Nothing runs unless `isSupported()`.
 *
 *   2. The token belongs to this **install**, not to this account, and the
 *      server keys both its registrations and its suppression on a `deviceId`
 *      chosen once and kept. A token that outlived its install would be retried
 *      forever; a device id that changed every launch could never be suppressed.
 *
 *   3. The server may have push switched off entirely — both channels are off by
 *      default — in which case registration succeeds and nothing is ever sent.
 *      The registration says so, and the settings screen shows it rather than
 *      claiming a device that is registered with nobody listening.
 *
 * The web half is `lib/webPush.ts`, which needs no native module.
 */

export interface PushRegistration {
  state: PushState;
  /** What the settings screen shows. */
  copy: string;
  error?: string;
  canOpenSettings: boolean;
}

let current: PushRegistration = { state: 'asking', copy: PUSH_PERMISSION_COPY.asking, canOpenSettings: false };
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

export function getPushRegistration(): PushRegistration {
  return current;
}

export function subscribePush(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setState(next: PushRegistration): void {
  current = next;
  notify();
}

/** Whether this binary can do native push at all. */
export function pushSupported(): boolean {
  return Platform.OS === 'ios' || Platform.OS === 'android';
}

/**
 * This install's id, chosen once and kept.
 *
 * Keyed by the server it registers with, so one install can belong to two hosts
 * without their tokens overwriting each other.
 */
export function deviceIdentifier(serverKey: string | null): string | null {
  const key = deviceStorageKey(serverKey);
  const existing = getItem(key);
  if (existing) return existing;
  // Not `uuid`: a random, unguessable id that needs no dependency and says
  // nothing about the device beyond being unique to this install.
  const generated = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  setItem(key, generated);
  return generated;
}

/** Create the two Android channels, so a question can interrupt and a finished
 * chat need not. */
async function ensureChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;
  for (const channel of ANDROID_CHANNELS) {
    // Throws in Expo Go; guarded by `pushSupported()` at the call site.
    await Notifications.setNotificationChannelAsync(channel.id, {
      name: channel.name,
      // The literal rather than the table's `as const` string: the native module
      // wants its own union, and the two agree by construction.
      importance: channel.importance === 'high' ? Notifications.AndroidImportance.HIGH : Notifications.AndroidImportance.DEFAULT,
    }).catch(() => undefined);
  }
}

/** Show a notification while the app is open.
 *
 * Set once at launch, in `app/_layout.tsx`, rather than per message: a
 * notification the OS already delivered must not be shown twice.
 */
export function installNotificationHandler(): void {
  if (!pushSupported()) return;
  Notifications.setNotificationHandler({
    handleNotification: () =>
      Promise.resolve({
        shouldShowBanner: true,
        shouldShowList: true,
        // Silent: the shell raises its own banner from the socket's notice, and
        // two of them for one event would be a bug rather than a flourish.
        shouldPlaySound: false,
        shouldSetBadge: false,
      }),
  });
}

/** Record what a tapped notification is about, so a cold start can open it. */
export function installTapListener(): void {
  if (!pushSupported()) return;
  const sub = Notifications.addNotificationResponseReceivedListener((response) => {
    const data = response.notification.request.content.data;
    const tap = parsePushPayload(data);
    // A payload with no thread id is not something the app can open; the
    // notification has still been shown, and nothing else needs doing.
    if (tap) recordTap(tap);
  });
  tapSubscriptions.push(sub);
}

const tapSubscriptions: { remove: () => void }[] = [];

/**
 * Ask for permission, take the token, and register it.
 *
 * Called on sign-in, and again whenever the server changes: a token is scoped to
 * the install but the registration belongs to an account on a host.
 */
export async function registerForPush(serverKey: string | null): Promise<PushRegistration> {
  if (!pushSupported()) {
    return { state: 'unsupported', copy: PUSH_PERMISSION_COPY.unsupported, canOpenSettings: false };
  }
  if (!Constants.isDevice && Platform.OS !== 'android') {
    // A simulator has no push service.
    return { state: 'unsupported', copy: PUSH_PERMISSION_COPY.unsupported, canOpenSettings: false };
  }
  try {
    // Asked once: a prompt that returns on every launch after a refusal is the
    // fastest way to get uninstalled, and the settings screen offers the way to
    // fix a "no" instead.
    const asked = getItem(askedFlag(serverKey)) !== null;
    const existing = await Notifications.getPermissionsAsync();
    let granted = existing.granted;
    if (shouldAskForPermission(asked, existing.status)) {
      setItem(askedFlag(serverKey), '1');
      const requested = await Notifications.requestPermissionsAsync();
      granted = requested.granted;
    }
    if (!granted) {
      const denied: PushRegistration = {
        state: 'denied',
        copy: PUSH_PERMISSION_COPY.denied,
        canOpenSettings: canOpenDeviceSettings('denied'),
      };
      setState(denied);
      return denied;
    }
    await ensureChannels();
    const deviceId = deviceIdentifier(serverKey);
    if (!deviceId) throw new Error('no device id');
    const token = await Notifications.getExpoPushTokenAsync();
    const answer = await registerPushToken({ kind: 'expo' satisfies NotificationTokenKind, token: token.data, deviceId });
    const registered: PushRegistration = { state: 'registered', copy: PUSH_PERMISSION_COPY.registered, canOpenSettings: false };
    setState(registered);
    // The channels answer is what the screen shows: registered against a server
    // with neither channel on is registered with nobody listening.
    lastChannels = answer.channels;
    return registered;
  } catch (err) {
    const failed: PushRegistration = {
      state: 'failed',
      copy: PUSH_PERMISSION_COPY.failed,
      error: err instanceof Error ? err.message : String(err),
      canOpenSettings: false,
    };
    setState(failed);
    return failed;
  }
}

function askedFlag(serverKey: string | null): string {
  return `loxaic-push-asked:${serverKey ?? 'unknown'}`;
}

/** The server's answer from the last successful registration, for the screen's
 * "this server" row. */
let lastChannels: { expoPush: boolean; webPush: boolean } | null = null;

export function lastPushChannels(): { expoPush: boolean; webPush: boolean } | null {
  return lastChannels;
}

/** Stop this install being woken: on sign-out. */
export async function unregisterFromPush(serverKey: string | null): Promise<void> {
  if (!pushSupported()) return;
  const deviceId = deviceIdentifier(serverKey);
  if (!deviceId) return;
  try {
    const token = await Notifications.getExpoPushTokenAsync();
    await unregisterPushToken({ kind: 'expo', token: token.data, deviceId });
  } catch {
    // Nothing registered, or no push service here: either way there is nothing
    // to unregister, and sign-out must not fail because of it.
  }
}
