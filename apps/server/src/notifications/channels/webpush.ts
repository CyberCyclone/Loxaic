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
import type { NotificationPayload } from "../types.ts";
import { endpointAllowed, pushAgent } from "./pushEndpoint.ts";

/** How long a push service holds a notification for a browser that is offline.
 * In **seconds**: `web-push` sends `TTL` as the header of that name, and the
 * header is seconds. One hour — news about a run is stale long before that. */
export const WEB_PUSH_TTL_SECONDS = 60 * 60;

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

/** The VAPID identity a send is signed with. The private half arrives already
 * decrypted — `vapid.ts` owns the at-rest encryption, and this module must not
 * care where the key came from. */
export interface VapidSigning {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/**
 * Send one payload to one subscription.
 *
 * `"dead"` is a subscription the push service will no longer accept — gone, or
 * expired — and the caller deletes the row. Everything else that fails is
 * `"skipped"`: a network blip or a 429 must not unregister a browser that is
 * still installed and still subscribed.
 *
 * `vapid` signs the request. A send **without** it is refused before anything
 * leaves: an unsigned request is rejected 401/403 by every push service, and a
 * failure that comes back as a rejected send would be filed under `"skipped"`
 * and retry the same broken way forever. A 401/403 from the service means the
 * same thing about *this* request — our identity, not the subscription — so it
 * is `"skipped"` and logged, never a deleted browser.
 */
export async function sendWebPush(
  payload: NotificationPayload,
  subscriptionValue: string,
  sender: WebPushSender = defaultSender,
  vapid?: VapidSigning,
): Promise<WebPushResult> {
  if (!vapid?.publicKey || !vapid.privateKey) {
    // Loud on purpose: this is a server misconfiguration, invisible from any
    // client, and every web push silently fails while it holds.
    console.error("[notifications] web push is on but this server has no VAPID keys — generate them in the admin settings");
    return "skipped";
  }
  const subscription = parseSubscription(subscriptionValue);
  if (!subscription) return "dead";
  // Checked again here, not only at registration: the policy can tighten after a
  // browser subscribed, and subscriptions registered before this check existed are
  // already in the table. `"skipped"` and not `"dead"`: only a push service that
  // refuses a subscription may delete it (`notifications/AGENTS.md`), and an
  // operator who relaxes the setting again should not have to wait for every
  // browser to re-subscribe.
  if (!endpointAllowed(subscription.endpoint)) {
    console.error(`[notifications] refusing to send web push to a disallowed endpoint (${subscription.endpoint.slice(0, 80)})`);
    return "skipped";
  }
  const push = toPushSubscription(subscription);
  if (!push) return "dead";
  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    // What the service worker opens when the notification is tapped. The
    // conversation id is not a secret the notification reveals — the person has
    // to be signed in to read it.
    data: { conversationId: payload.conversationId, kind: payload.trigger },
    // A test has no conversation; its own tag keeps a second test replacing
    // the first rather than stacking, and never collides with a real one.
    tag: `loxaic:${payload.conversationId ?? "test"}:${payload.trigger}`,
    timestamp: Date.now(),
  });
  try {
    await sender(push, body, {
      TTL: WEB_PUSH_TTL_SECONDS,
      urgency: "normal",
      topic: payload.trigger,
      // Per-send rather than `webpush.setVapidDetails`, once per process: keys
      // can be regenerated (a leaked one, a restore onto another secret), and a
      // module-global would pin every later send to the pair booted with.
      vapidDetails: vapid,
    });
    return "ok";
  } catch (err) {
    // web-push throws with the status on the error for 404/410; a 429 or a
    // connection failure says nothing about the subscription.
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) return "dead";
    if (status === 401 || status === 403) {
      // Rejected as sender, not as subscription: the browser stays registered,
      // and the line says why, because nothing else here can.
      console.error(`[notifications] web push send refused (${String(status)}) — check the VAPID subject and keys`);
    }
    return "skipped";
  }
}

function defaultSender(subscription: WebPushTypes.PushSubscription, payload: string, options: Record<string, unknown>) {
  // The guarded agent resolves inside the connection (`pushEndpoint.ts`), so a
  // hostname that answers public for one request and private for the next cannot
  // carry a send into the operator's network. Omitted when the operator opted
  // into insecure endpoints. `agent` is a real `web-push` option (it requires an
  // `https.Agent`); it is absent from the installed @types.
  const agent = pushAgent();
  const withAgent = agent ? { ...options, agent } : options;
  return webpush.sendNotification(subscription, payload, withAgent);
}
