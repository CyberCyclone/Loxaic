/**
 * Expo Push Service — the channel that reaches iOS and Android.
 *
 * Loxaic's server holds no APNs key and no Firebase project, and there is no
 * Loxaic-operated relay: a deployment is somebody's own machine, on their
 * tailnet or behind their own proxy. So the app registers an *Expo* push token
 * and this server hands the notification to Expo, which sends it with the Apple
 * and Google credentials of the app's EAS project. Whoever publishes the app sets
 * those up once (docs/NOTIFICATIONS.md); a server running against the store app
 * needs no Expo account, only `EXPO_PUSH_ENABLED=1`. Sends carry no access token
 * for that reason.
 *
 * The consequence an operator must know: **notification content leaves this
 * network** and is stored on the phone in the clear. That is why previews are
 * off by default and why the whole channel is off by default.
 */
import type { Channel, ChannelResult, NotificationPayload } from "../types.ts";

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

/** How long a send waits before it is abandoned. A push is fire-and-forget: a
 * run must never sit waiting on somebody's phone being reachable. */
export const EXPO_TIMEOUT_MS = 5_000;

/** Expo issues `ExponentPushToken[…]` (what `getExpoPushTokenAsync` returns on
 * a phone) and also accepts `ExpoPushToken[…]`. Checked here rather than by a
 * round trip: a token that fails this would come back as a ticket error anyway. */
export function isExpoToken(value: string): boolean {
  return /^Expo(?:nent)?PushToken\[\S+\]$/.test(value);
}

/** The messages for one payload, one per token.
 *
 * One message per token rather than one message with an array `to`: Expo
 * returns one receipt per *message*, so a batched send cannot say which device
 * was uninstalled, and the row for a dead token would then be deleted for
 * everybody it was sent to. A few extra requests per notification is the right
 * trade for never telling a working phone to stop registering. */
export function expoMessage(payload: NotificationPayload, token: string): Record<string, unknown> {
  return {
    to: token,
    title: payload.title,
    body: payload.body,
    sound: "default",
    data: { conversationId: payload.conversationId, kind: payload.trigger },
    // Two Android channels, so a finished chat can be quiet while a question is
    // allowed to interrupt. Both are created by the app (lib/push.ts).
    channelId: payload.trigger === "needs_you" ? "loxaic-needs-you" : "loxaic-chats",
    priority: payload.trigger === "needs_you" ? "high" : "default",
  };
}

export interface ExpoResponse {
  status: number;
  body: unknown;
}

export type ExpoSender = (url: string, body: string) => Promise<ExpoResponse>;

export interface ExpoSendResult {
  /** How many tokens Expo accepted the ticket for. */
  sent: number;
  /** Tokens whose ticket said `DeviceNotRegistered`: the app was uninstalled or
   * the token rotated away. Callers delete these rows. */
  dead: string[];
}

/** Send one payload to every token. Never throws: a push outage is not a run
 * failure, and a caller that awaits this is already detached from the run. */
export async function sendExpo(
  payload: NotificationPayload,
  tokens: readonly string[],
  sender: ExpoSender = defaultSender,
): Promise<ExpoSendResult> {
  const live = tokens.filter(isExpoToken);
  if (live.length === 0) return { sent: 0, dead: [] };
  try {
    const body = JSON.stringify(live.map((token) => expoMessage(payload, token)));
    const res = await sender(EXPO_PUSH_URL, body);
    return parseReceipts(res.body, live);
  } catch {
    return { sent: 0, dead: [] };
  }
}

/** Reads Expo's ticket array against the tokens that were sent, in order.
 *
 * Expo replies one ticket per message in the order they were sent. A ticket
 * that is not `ok` carries `details.error`; only `DeviceNotRegistered` is a
 * reason to delete a row — anything else (`MessageTooBig`, `InternalError`, a
 * rate limit) may succeed on the next notification and must not take a working
 * registration with it. */
export function parseReceipts(body: unknown, tokens: readonly string[]): ExpoSendResult {
  const data = (body as { data?: unknown } | null)?.data;
  const tickets: unknown[] = Array.isArray(data) ? data : [];
  const dead: string[] = [];
  let sent = 0;
  // Bounded by the tokens rather than by the tickets: more tickets than tokens
  // means the reply is not what this caller sent, and trusting the pairing past
  // its end would delete a live registration.
  const count = Math.min(tickets.length, tokens.length);
  for (let index = 0; index < count; index += 1) {
    const token = tokens[index];
    const ticket = tickets[index];
    if ((ticket as { status?: unknown } | null)?.status === "ok") {
      sent += 1;
      continue;
    }
    const details = (ticket as { details?: { error?: unknown } } | null)?.details;
    if (details?.error === "DeviceNotRegistered") dead.push(token);
  }
  return { sent, dead };
}

async function defaultSender(url: string, body: string): Promise<ExpoResponse> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body,
    signal: AbortSignal.timeout(EXPO_TIMEOUT_MS),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Send to one token and say what became of it. `"dead"` deletes the
 * registration, so it is only for a token Expo said is gone or one that can never
 * be a token; a send that failed for any other reason (a timeout, a rate limit,
 * Expo's own error) is `"skipped"`, and the phone stays registered. */
export async function sendExpoToOne(
  payload: NotificationPayload,
  token: string,
  sender: ExpoSender = defaultSender,
): Promise<ChannelResult> {
  if (!isExpoToken(token)) return "dead";
  const { sent, dead } = await sendExpo(payload, [token], sender);
  if (dead.includes(token)) return "dead";
  return sent > 0 ? "ok" : "skipped";
}

/** The channel object for one token, `target` being the token itself. */
export const expoChannel: Channel = {
  name: "expo",
  send(payload, target) {
    return sendExpoToOne(payload, String(target));
  },
};
