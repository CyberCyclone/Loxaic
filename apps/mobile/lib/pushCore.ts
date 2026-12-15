/**
 * Whether and how this device registers for push. Pure, so the decisions are
 * pinned without a device, a permission dialog or a native module.
 *
 * Three platforms and three answers:
 *
 * - **native (iOS/Android)**: ask for permission, then take the Expo push token
 *   and register it. Denied is a dead end the user has to fix in Settings, and
 *   the screen says so rather than retrying.
 * - **web**: subscribe a service worker, but only where one can exist — a
 *   secure context, and on iOS only an *installed* PWA. A plain tab cannot be
 *   woken, and a subscription request there fails for reasons the user cannot
 *   act on.
 * - **electron**: never. Its renderer is `Platform.OS === 'web'`, but there is
 *   no service worker at its origin and the OS notifications belong to the main
 *   process. Registering would ask the browser for something it will never grant.
 *
 * `expo-notifications` is imported by exactly one file (`lib/push.ts`), the same
 * way `expo-updates` has exactly one (`expo-updates.ts`).
 */

export type PushPlatform = 'ios' | 'android' | 'web' | 'electron' | 'unknown';

export type PushState =
  /** Nothing to do: this platform cannot take a push registration. */
  | 'unsupported'
  /** Waiting on the person to allow it. */
  | 'asking'
  /** Allowed; the token is on its way to the server. */
  | 'granting'
  /** Registered and being sent to. */
  | 'registered'
  /** The person said no, or the OS reports it blocked. */
  | 'denied'
  /** No service worker possible here (an insecure origin, an iOS tab). */
  | 'unavailable'
  /** Registration failed. The message is the user's to read. */
  | 'failed';

/** What the device row on the Notifications screen says, by state. */
export const PUSH_PERMISSION_COPY: Record<PushState, string> = {
  unsupported: 'This device cannot receive push notifications.',
  asking: 'Asking your device whether it may show notifications.',
  granting: 'Registering this device with the server.',
  registered: 'This device is registered.',
  denied: 'Notifications are switched off for Loxaic on this device. Turn them on in your device settings.',
  unavailable: 'This browser cannot receive push notifications here. They need a secure connection, and on iPhone an installed app.',
  failed: 'This device could not be registered.',
};

/** Whether the screen should offer "Open your device settings". Only where the
 * person can actually fix it: a denied native permission, yes; a platform that
 * cannot do push at all, no. */
export function canOpenDeviceSettings(state: PushState): boolean {
  return state === 'denied';
}

/**
 * What a server's answer means for this device.
 *
 * The server says whether it may send at all; both channels are off by default,
 * and a device that registers against a server with neither on will hear nothing
 * however every switch is set. The screen says so rather than showing
 * "registered" for a device that is registered with nobody listening.
 */
export function serverCopy(channels: { expoPush: boolean; webPush: boolean } | null): string {
  if (!channels) return 'This server has not said whether it can send notifications yet.';
  const can = channels.expoPush || channels.webPush;
  if (!can) return 'This server is not sending notifications. An admin has to switch push on.';
  const how = [channels.expoPush ? 'the Loxaic app' : null, channels.webPush ? 'this browser' : null]
    .filter((part): part is string => part !== null)
    .join(' and ');
  return `This server sends notifications through ${how}.`;
}

/**
 * The Expo push channel an Android notification is posted to.
 *
 * Two, so a finished chat can be quiet while a question is allowed to interrupt:
 * one importance for news, one for something waiting on a person.
 */
export const ANDROID_CHANNELS = [
  { id: 'loxaic-chats', importance: 'default', name: 'Chats' },
  { id: 'loxaic-needs-you', importance: 'high', name: 'Waiting on you' },
] as const;

/**
 * Which channel a trigger is posted to.
 *
 * Mirrors `expoMessage` on the server, which sets the same ids; a mismatch would
 * send a question to the quiet channel and have it swallowed by the OS.
 */
export function androidChannelFor(trigger: 'run_finished' | 'needs_you'): string {
  return trigger === 'needs_you' ? 'loxaic-needs-you' : 'loxaic-chats';
}

/**
 * This install's stable id.
 *
 * Chosen once and kept, because a push token is keyed on it and so is the
 * device's focus: a device that changed its id on every launch would never be
 * suppressible, and every launch would leave a dead token row behind. Stored
 * under `loxaic-device-id`, keyed by the server it is registered with.
 */
export function deviceStorageKey(serverKey: string | null): string {
  return `loxaic-device-id:${serverKey ?? 'unknown'}`;
}

/**
 * Whether to ask for a native permission.
 *
 * Asked once, and not again after a "no": a prompt that returns on every launch
 * after a refusal is the fastest way to get uninstalled. The screen offers the
 * way to fix it instead.
 */
export function shouldAskForPermission(hasAsked: boolean, status: 'granted' | 'denied' | 'undetermined'): boolean {
  return status === 'undetermined' && !hasAsked;
}

/**
 * Whether a web push subscription is possible at all.
 *
 * Needs a service worker, which needs a secure context; on iOS it also needs the
 * app to be installed to the home screen, because a tab is not kept alive to
 * receive a push. `standalone` is what `display-mode: standalone` reports.
 */
export function canSubscribeWeb(
  platform: PushPlatform,
  input: { secureContext: boolean; hasServiceWorker: boolean; standalone: boolean },
): { ok: true } | { ok: false; state: 'unavailable' | 'unsupported' } {
  // Electron's renderer is `Platform.OS === 'web'`, but its origin is a bundled
  // app:// scheme with no service worker and no push service.
  if (platform === 'electron') return { ok: false, state: 'unsupported' };
  if (platform !== 'web') return { ok: true };
  if (!input.secureContext || !input.hasServiceWorker) return { ok: false, state: 'unavailable' };
  // iOS delivers web push only to an installed PWA, and a tab is not kept alive
  // to receive one. Refused rather than attempted: a subscription that fails for
  // a reason the person cannot act on is worse than a sentence saying why not.
  if (!input.standalone) return { ok: false, state: 'unavailable' };
  return { ok: true };
}

/** For tests and a server switch: forget that this device has been asked. */
export function askedStorageKey(serverKey: string | null): string {
  return `loxaic-push-asked:${serverKey ?? 'unknown'}`;
}
