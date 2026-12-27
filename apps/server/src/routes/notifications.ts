/**
 * Notifications: the devices a person's installs register, the unread counts
 * their sidebar shows, and the operator's switches for what may be sent.
 *
 * A push token is not a credential — it is an address a push service routes to,
 * and it carries nothing a session can be forged from — so it is stored in the
 * clear, unlike a provider key (`inference/provider-secrets.ts`) or a GitHub
 * token (`github/connection.ts`). What it *does* mean is that whoever holds the
 * row's user receives that install's notifications, which is why a token moves
 * to another account only when the install that holds it asks
 * (`notifications/tokens.ts`), and why the endpoint it points at is checked
 * before it is stored at all.
 */
import type { FastifyInstance } from "fastify";
import { and, db, eq } from "@loxaic/db";
import { notificationTokens } from "@loxaic/db/schema";
import { authenticate, requireAdmin } from "../auth/middleware";
import { hasRole } from "../streams/authz.ts";
import {
  MAX_DEVICE_ID_CHARS,
  MAX_TOKEN_CHARS,
  deleteDeviceTokens,
  normalizeDeviceId,
  normalizeToken,
  TokenOwnedByOtherError,
  saveToken,
  subscriptionRefusal,
} from "../notifications/tokens.ts";
import { generateStoredVapidKeys } from "../notifications/vapid.ts";
import { markAllRead, unreadCounts } from "../notifications/unread.ts";
import { markRead, sendTestNotification } from "../notifications/dispatch.ts";
import { TEST_COOLDOWN_MS } from "../notifications/testLimit.ts";
import {
  NotificationSettingsError,
  type NotificationSettingsErrorCode,
  getNotificationSettings,
  notificationSettingsReadable,
  storeVapidKeys,
  updateNotificationSettings,
} from "../notifications/serverSettings.ts";

/** "25 seconds", "4 minutes": how long until another test, in the words the
 * app shows as the server wrote them. */
export function waitWords(seconds: number): string {
  if (seconds < 60) return seconds === 1 ? "1 second" : `${String(seconds)} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "1 minute" : `${String(minutes)} minutes`;
}

const SETTINGS_ERROR_STATUS: Record<NotificationSettingsErrorCode, number> = {
  invalid: 400,
  envOverride: 409,
  unavailable: 503,
};

export function notificationRoutes(app: FastifyInstance) {
  /**
   * Register this install's push token.
   *
   * `kind: "expo"` is an Expo push token (the app relays to APNs or FCM);
   * `"webpush"` is a browser's whole subscription as JSON, because a browser
   * hands over an endpoint and two keys rather than one token.
   */
  app.post("/v1/notifications/tokens", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const body = request.body as { kind?: unknown; token?: unknown; device_id?: unknown } | null;
    const kind = body?.kind === "webpush" ? "webpush" : body?.kind === "expo" ? "expo" : null;
    if (!kind) return reply.code(400).send({ error: "kind must be expo or webpush" });
    const deviceId = normalizeDeviceId(body?.device_id);
    if (!deviceId) {
      return reply.code(400).send({ error: `device_id is required (up to ${String(MAX_DEVICE_ID_CHARS)} characters)` });
    }
    // A refusal says which: a shape problem, or a server that will not dial
    // that host. Both are 400, but they are different things for a person to fix.
    const refusal = kind === "webpush" ? subscriptionRefusal(body?.token) : null;
    if (refusal) return reply.code(400).send({ error: refusal });
    const token = normalizeToken(kind, body?.token);
    if (!token) {
      return reply.code(400).send({
        error: kind === "webpush" ? "token must be a Web Push subscription with an endpoint" : "token is required",
      });
    }
    try {
      await saveToken({ userId, kind, token, deviceId });
    } catch (err) {
      // The address belongs to another account and this request came from a
      // different install. 409, not 500: a 500 would read as a server fault and
      // the app would retry forever.
      if (err instanceof TokenOwnedByOtherError) {
        return reply.code(409).send({ error: err.message, code: "TOKEN_OWNED_BY_OTHER" });
      }
      throw err;
    }
    // Telling the client is how a device learns the server can actually send:
    // both channels are off by default, and a person who turned on their switch
    // needs to know whether a notification will arrive.
    const settings = getNotificationSettings();
    return {
      ok: true,
      channels: { expoPush: settings.expoPush, webPush: settings.webPush },
    };
  });

  /** Unregister this install — on sign-out, so the phone stops being woken for
   * an account it is no longer signed in to. */
  app.delete("/v1/notifications/tokens", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const body = request.body as { device_id?: unknown; token?: unknown; kind?: unknown } | null;
    const kind = body?.kind === "webpush" ? "webpush" : "expo";
    const deviceId = normalizeDeviceId(body?.device_id);
    if (deviceId) {
      await deleteDeviceTokens(userId, deviceId);
      return { ok: true };
    }
    // `false`: removal is checked against no endpoint policy, so a subscription
    // that predates one (or predates its tightening) can still be deleted.
    const token = normalizeToken(kind, body?.token, false);
    if (!token) return reply.code(400).send({ error: "token or device_id is required" });
    // Scoped to this user: a token that now belongs to somebody else is theirs,
    // and deleting it because a stranger asked would be a denial of service.
    await db
      .delete(notificationTokens)
      .where(
        and(
          eq(notificationTokens.userId, userId),
          eq(notificationTokens.kind, kind),
          eq(notificationTokens.token, token),
        ),
      );
    return { ok: true };
  });

  /** The VAPID public key a browser subscribes with, or null when web push is
   * off — in which case the client shows nothing to subscribe to. */
  app.get("/v1/notifications/webpush/key", async (request, reply) => {
    await authenticate(request, reply);
    const settings = getNotificationSettings();
    return { publicKey: settings.webPush ? settings.vapidPublicKey || null : null };
  });

  /** Unread counts per surface: the sidebar's badges. */
  app.get("/v1/notifications/summary", async (request, reply) => {
    const userId = await authenticate(request, reply);
    return { counts: await unreadCounts(userId) };
  });

  /**
   * Send the caller a test notification on their own devices: the button in
   * Settings → Notifications. Rate-limited per person (`notifications/testLimit.ts`),
   * because each test is a request to a third party on this deployment's behalf;
   * a refusal is 429 with `Retry-After`, and its `error` is the sentence to show.
   */
  app.post("/v1/notifications/test", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const result = await sendTestNotification(userId);
    if (result.outcome === "limited") {
      const seconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
      reply.header("Retry-After", String(seconds));
      return reply.code(429).send({
        error: `Too many test notifications. Try again in ${waitWords(seconds)}.`,
        code: "RATE_LIMITED",
        retry_after_seconds: seconds,
      });
    }
    if (result.outcome === "sent") {
      return {
        outcome: "sent",
        devices: result.devices,
        accepted: result.accepted,
        ntfy: result.ntfy,
        // When the next one is allowed, so the button can say so instead of
        // offering a press the server will refuse.
        retry_after_seconds: TEST_COOLDOWN_MS / 1000,
      };
    }
    return { outcome: result.outcome };
  });

  /** Mark one conversation read — what opening a thread does. Viewer or better:
   * a shared thread's viewer has their own read state, and marking it read for
   * them is exactly what looking at it means. */
  app.post<{ Params: { id: string } }>("/v1/conversations/:id/read", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const allowed = await hasRole(userId, request.params.id, "viewer");
    if (!allowed) {
      // The same answer as a thread that does not exist: this route must not
      // become a way to ask which ids are real.
      return reply.code(404).send({ error: "Not found" });
    }
    await markRead(userId, request.params.id);
    return { ok: true };
  });

  /** Mark everything read. */
  app.post("/v1/conversations/read-all", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const marked = await markAllRead(userId);
    return { ok: true, marked };
  });

  // ── The operator's switches ────────────────────────────────
  //
  // Admin only, and deliberately not part of `/v1/prefs`: these decide whether
  // this server may make an outbound request to a third party carrying a
  // person's notification, which is a deployment decision rather than one
  // person's preference.
  app.get("/v1/admin/settings/notifications", async (request, reply) => {
    await requireAdmin(request, reply);
    const settings = getNotificationSettings();
    return {
      expoPush: settings.expoPush,
      webPush: settings.webPush,
      ntfy: settings.ntfy,
      vapidSubject: settings.vapidSubject,
      vapidPublicKey: settings.webPush ? settings.vapidPublicKey : "",
      // The private half is never sent to anyone, admin included: its only use
      // is signing a send, and a browser that has a public key has all it needs.
      hasVapidKeys: settings.vapidPublicKey.length > 0,
      envOverrides: settings.envOverrides,
      limits: { tokenChars: MAX_TOKEN_CHARS, deviceIdChars: MAX_DEVICE_ID_CHARS },
    };
  });

  app.patch("/v1/admin/settings/notifications", async (request, reply) => {
    await requireAdmin(request, reply);
    try {
      await updateNotificationSettings(request.body);
    } catch (err) {
      if (err instanceof NotificationSettingsError) {
        return reply.code(SETTINGS_ERROR_STATUS[err.code]).send({ error: err.message, envOverride: err.code === "envOverride" });
      }
      throw err;
    }
    const settings = getNotificationSettings();
    return {
      expoPush: settings.expoPush,
      webPush: settings.webPush,
      ntfy: settings.ntfy,
      vapidSubject: settings.vapidSubject,
      vapidPublicKey: settings.webPush ? settings.vapidPublicKey : "",
      hasVapidKeys: settings.vapidPublicKey.length > 0,
      envOverrides: settings.envOverrides,
    };
  });

  /** Generate the VAPID keys web push signs with.
   *
   * Separate from the patch, and idempotent: regenerating invalidates every
   * subscription browsers already hold, so a deployment that already has keys
   * must say so explicitly rather than have them replaced by a click. The guard
   * runs whatever the body is — a POST with no body at all is the easiest way to
   * lose a working pair.
   */
  app.post("/v1/admin/settings/notifications/vapid", async (request, reply) => {
    await requireAdmin(request, reply);
    // First, before the guard: after a failed boot read the view shows no keys
    // whatever the row holds, so the guard below cannot see a pair to protect.
    if (!notificationSettingsReadable()) {
      return reply.code(503).send({ error: "Notification settings could not be read; nothing was saved" });
    }
    const settings = getNotificationSettings();
    if (settings.vapidPublicKey) {
      const body = (request.body ?? {}) as { regenerate?: unknown };
      if (body.regenerate !== true) {
        return reply.code(409).send({ error: "This server already has Web Push keys — pass regenerate to replace them" });
      }
    }
    const keys = generateStoredVapidKeys();
    // Through the settings module, which writes the row and refreshes the
    // in-memory cache from it. A direct write here left the cache stale, so
    // /webpush/key answered null until restart and the next PATCH overwrote
    // these keys with the stale copy.
    await storeVapidKeys(keys);
    return { publicKey: keys.publicKey };
  });
}
