import { Platform } from 'react-native';
import { getWebPushKey, registerPushToken, unregisterPushToken } from '@loxaic/api-client';
import { canSubscribeWeb, type PushState } from './pushCore';
import { recordTap } from './pushPayload';
import { deviceIdentifier } from './deviceId';

/**
 * Web Push: the browser half of notifications. The only file that touches a
 * `ServiceWorkerRegistration`, so nothing else guards for the platforms where
 * there is no service worker at all.
 *
 * Three constraints, all of them the browser's rather than ours:
 *
 *   1. A subscription needs a service worker, which needs a secure context. On
 *      iOS it also needs the app installed to the home screen — a tab is not kept
 *      alive to receive a push (`canSubscribeWeb` says which of these fail).
 *
 *   2. The subscription belongs to *this browser profile*, not to this account.
 *      It is stored per server and per install id, so switching hosts does not
 *      send one host's notifications to another's subscription.
 *
 *   3. Electron's renderer is `Platform.OS === 'web'`, but its origin is a
 *      bundled `app://` scheme with no push service behind it. Nothing is
 *      attempted there.
 *
 * The service worker itself is `apps/mobile/public/sw.js`, which Expo copies into
 * the web export and the server serves same-origin.
 */

let current: PushState = 'unsupported';
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function setState(next: PushState): void {
  if (current === next) return;
  current = next;
  notify();
}

export function getWebPushState(): PushState {
  return current;
}

export function subscribeWebPush(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The browser's own view of whether push can happen here at all. */
function webEnvironment() {
  if (typeof window === 'undefined') return { secureContext: false, hasServiceWorker: false, standalone: false };
  const secureContext = window.isSecureContext;
  const hasServiceWorker = 'serviceWorker' in navigator;
  // `display-mode: standalone` is what an installed PWA reports; a tab reports
  // `browser`. On Android and desktop Chrome a tab *can* receive a push, so this
  // is read from the media query rather than assumed.
  const standalone =
    typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches;
  return { secureContext, hasServiceWorker, standalone };
}

/**
 * Register the service worker, subscribe, and hand the subscription to the
 * server. Idempotent: a second call re-sends the subscription the browser already
 * has rather than making a second one.
 */
export async function registerForWebPush(serverKey: string | null): Promise<PushState> {
  if (Platform.OS !== 'web') return 'unsupported';
  const platform = (window as unknown as { loxaic?: { electron?: boolean } }).loxaic?.electron ? 'electron' : 'web';
  const env = webEnvironment();
  const allowed = canSubscribeWeb(platform, env);
  if (!allowed.ok) {
    setState(allowed.state);
    return allowed.state;
  }
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const key = await getWebPushKey();
    if (!key.publicKey) {
      // The server has web push off: nothing to subscribe to, and nothing would
      // be sent however this browser was registered.
      setState('unavailable');
      return 'unavailable';
    }
    const existing = await registration.pushManager.getSubscription();
    const subscription =
      existing ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key.publicKey }));
    const deviceId = deviceIdentifier(serverKey);
    if (!deviceId) {
      setState('failed');
      return 'failed';
    }
    await registerPushToken({ kind: 'webpush', token: JSON.stringify(subscription.toJSON()), deviceId });
    setState('registered');
    return 'registered';
  } catch {
    setState('failed');
    return 'failed';
  }
}

/** Stop this browser being woken: on sign-out. */
export async function unregisterFromWebPush(serverKey: string | null): Promise<void> {
  if (Platform.OS !== 'web') return;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/sw.js');
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return;
    const deviceId = deviceIdentifier(serverKey);
    await unregisterPushToken({ kind: 'webpush', token: JSON.stringify(subscription.toJSON()), deviceId: deviceId ?? '' });
  } catch {
    // Nothing subscribed, or the browser would not say: either way there is
    // nothing to unregister, and sign-out must not fail because of it.
  }
}

/**
 * Take the thread a notification's tap named.
 *
 * A worker cannot navigate to a conversation: only the focused screen can, and
 * on a cold start there is none. So the worker hands the id over and the app
 * takes it when something is ready — the same queue a native tap goes into
 * (`lib/pushPayload.ts`).
 *
 * Read from the worker's registration rather than stored, because the worker owns
 * it and a stale id must not outlive the notification it came from.
 */
export async function takeWebTap(): Promise<void> {
  if (Platform.OS !== 'web') return;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const conversationId = await askWorkerForTap();
    if (!conversationId) return;
    recordTap({ notificationId: conversationId, conversationId, surface: 'chat' });
  } catch {
    // No worker, or it would not answer: the notification was still shown, and
    // the thread can be opened from the list.
  }
}

/**
 * Ask the worker which thread a tap was about.
 *
 * Through a `MessageChannel` rather than `postMessage`'s return value: a worker
 * answers a port, and the reply is a promise rather than a message that could
 * arrive after the caller had given up.
 */
function askWorkerForTap(): Promise<string | null> {
  return new Promise((resolve) => {
    void (async () => {
      const registration = await navigator.serviceWorker.getRegistration('/sw.js');
      const worker = registration?.active;
      if (!worker) {
        resolve(null);
        return;
      }
      const channel = new MessageChannel();
      channel.port1.onmessage = (event: MessageEvent) => {
        const id = (event.data as { conversationId?: unknown } | null)?.conversationId;
        resolve(typeof id === 'string' ? id : null);
      };
      worker.postMessage({ type: 'loxaic-take-tap' }, [channel.port2]);
    })().catch(() => { resolve(null); });
  });
}

/**
 * Take a tap the worker posted straight to this page.
 *
 * A tab that was already open is told immediately, so the thread opens without a
 * reload; `takeWebTap` above covers the one that was not.
 */
export function installWebTapListener(): void {
  if (Platform.OS !== 'web') return;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { type?: unknown; conversationId?: unknown } | null;
    if (data?.type !== 'loxaic-tap' || typeof data.conversationId !== 'string') return;
    recordTap({ notificationId: data.conversationId, conversationId: data.conversationId, surface: 'chat' });
  });
}

