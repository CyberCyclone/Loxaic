/**
 * Browser Web Push: the notification that reaches the web app served by this
 * server, same-origin.
 *
 * A browser hands over a *subscription* — an endpoint on its push service, plus
 * the browser's own public key — and every send is signed (VAPID) and encrypted
 * (aes128gcm) by the sender. That is real cryptography with a spec behind it,
 * which is why this channel uses `web-push` rather than a hand-rolled version:
 * the failure mode of a subtle mistake here is a notification that silently
 * never arrives on one browser.
 *
 * Unlike the Expo channel nothing leaves the operator's control: the endpoint
 * is the browser's push service, chosen by the person, and the payload is
 * encrypted to it. It still needs a secure context on the client, and on iOS
 * an *installed* PWA rather than a tab.
 */
// A namespace import, not a default one: `web-push` is CommonJS, and Node's ESM
// resolution gives it no `default` export — `import webpush from "web-push"`
// compiles and then throws at load, taking the whole server down with it.
import type * as WebPushTypes from "web-push";
import * as webpushModule from "web-push";

const webpush: typeof WebPushTypes =
  (webpushModule as unknown as { default?: typeof WebPushTypes }).default ?? webpushModule;
import type { Channel, NotificationPayload } from "../types.ts";

export const WEB_PUSH_TTL_MS = 60 * 60 * 1000;

export interface WebPushSubscription {
  endpoint: string;
  keys?: { p256dh?: string; auth?: string };
}

/** What `web-push` requires: both keys present. A subscription stored without
 * them cannot be encrypted to, and is as dead as a 410. */
function toPushSubscription(sub: WebPushSubscription): WebPushTypes.PushSubscription | null {
  const p256dh = sub.keys?.p256dh;
  const auth = sub.keys?.auth;
  if (typeof p256dh !== "string" || !p256dh || typeof auth !== "string" || !auth) return null;
  return { endpoint: sub.endpoint, keys: { p256dh, auth } };
}

export function parseSubscription(value: string): WebPushSubscription | null {
  try {
    // `as` rather than a check on the parse itself: JSON.parse of `"null"` gives
    // null, which the endpoint check below refuses.
    const parsed = (JSON.parse(value) as WebPushSubscription | null) ?? null;
    if (typeof parsed?.endpoint !== "string" || !parsed.endpoint) return null;
    return parsed;
  } catch {
    return null;
  }
}

export type WebPushSender = (subscription: WebPushTypes.PushSubscription, payload: string, options: Record<string, unknown>) => Promise<unknown>;

export type WebPushResult = "ok" | "dead" | "skipped";

/**
 * Send one payload to one subscription.
 *
 * `"dead"` is a subscription the push service will no longer accept — gone, or
 * expired — and the caller deletes the row. Everything else that fails is
 * `"skipped"`: a network blip or a 429 must not unregister a browser that is
 * still installed and still subscribed.
 */
export async function sendWebPush(
  payload: NotificationPayload,
  subscriptionValue: string,
  sender: WebPushSender = defaultSender,
): Promise<WebPushResult> {
  const subscription = parseSubscription(subscriptionValue);
  if (!subscription) return "dead";
  const push = toPushSubscription(subscription);
  if (!push) return "dead";
  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    // What the service worker opens when the notification is tapped. The
    // conversation id is not a secret the notification reveals — the person has
    // to be signed in to read it.
    data: { conversationId: payload.conversationId, kind: payload.trigger },
    tag: `loxaic:${payload.conversationId}:${payload.trigger}`,
    timestamp: Date.now(),
  });
  try {
    await sender(push, body, { TTL: WEB_PUSH_TTL_MS, urgency: "normal", topic: payload.trigger });
    return "ok";
  } catch (err) {
    // web-push throws with the status on the error for 404/410; a 429 or a
    // connection failure says nothing about the subscription.
    const status = (err as { statusCode?: number }).statusCode;
    return status === 404 || status === 410 ? "dead" : "skipped";
  }
}

function defaultSender(subscription: WebPushTypes.PushSubscription, payload: string, options: Record<string, unknown>) {
  return webpush.sendNotification(subscription, payload, options);
}

/** The channel object the dispatcher uses. `target` is the stored subscription
 * JSON, so a `"dead"` answer deletes exactly that one browser. */
export const webPushChannel: Channel = {
  name: "webpush",
  async send(payload, target) {
    return sendWebPush(payload, String(target));
  },
};
