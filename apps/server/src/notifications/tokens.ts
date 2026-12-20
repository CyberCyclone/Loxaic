/**
 * Registered push tokens, one row per install.
 *
 * Registration is an **upsert on (kind, token)**: a push service hands one token
 * to one install, so the same value arriving twice is the same device checking
 * in, not a new one. It moves to a different account only when the install that
 * holds it asks (`saveToken`), because a token is where that person's
 * notifications are delivered. The unique index is what makes the refresh safe
 * under two simultaneous sign-ins.
 */
import { db, and, asc, eq, or } from "@loxaic/db";
import { notificationTokens } from "@loxaic/db/schema";
import { endpointRefusal } from "./channels/pushEndpoint.ts";

export type TokenKind = "expo" | "webpush";

/** A token value is opaque to Loxaic (an Expo token, or a JSON subscription),
 * so its shape is bounded rather than validated: absurd lengths are a bug or an
 * attack, not a token. */
export const MAX_TOKEN_CHARS = 8_192;
export const MAX_DEVICE_ID_CHARS = 128;

export function normalizeDeviceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DEVICE_ID_CHARS) return null;
  return trimmed;
}

/**
 * Read a token off a request body.
 *
 * `checkEndpoint` is true when this is a **registration** and false when it is a
 * **removal**. The endpoint policy applies only to the first: a subscription
 * stored before the policy existed, or while the operator had it relaxed, must
 * still be removable, or the row is stuck in the table and retried forever with
 * the one request the user makes to get rid of it.
 */
export function normalizeToken(kind: TokenKind, value: unknown, checkEndpoint = true): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_CHARS) return null;
  if (kind === "webpush") {
    // A subscription must be JSON with an endpoint; anything else would be
    // POSTed to by the sender and fail on every send.
    try {
      const parsed = (JSON.parse(trimmed) as { endpoint?: unknown } | null) ?? null;
      if (typeof parsed?.endpoint !== "string" || !parsed.endpoint) return null;
      // And, on registration, an endpoint this server will dial: the sender
      // POSTs to it on every notification and the value is supplied by whoever
      // is signed in, so without this a user can point the server at their own
      // loopback services (`channels/pushEndpoint.ts`).
      if (checkEndpoint && endpointRefusal(parsed.endpoint) !== null) return null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

/**
 * The reason a web push subscription is refused, or null when it is fine.
 *
 * Separate from `normalizeToken`, which can only answer yes/no: a registration
 * that fails because the endpoint is somebody's internal host should say so, and
 * not look like a malformed token.
 */
export function subscriptionRefusal(value: unknown): string | null {
  if (typeof value !== "string") return "the subscription is not a string";
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.trim());
  } catch {
    return "token must be a Web Push subscription with an endpoint";
  }
  const endpoint = (parsed as { endpoint?: unknown } | null)?.endpoint;
  if (typeof endpoint !== "string" || !endpoint) return "token must be a Web Push subscription with an endpoint";
  return endpointRefusal(endpoint);
}

/** Thrown when a token is already registered to a different account. */
export class TokenOwnedByOtherError extends Error {
  constructor() {
    super("this push token is already registered to another account");
    this.name = "TokenOwnedByOtherError";
  }
}

/**
 * Record a device's token. Moves it between accounts only for the install that
 * holds it.
 *
 * A push token is an address, but it is an address that *delivers that person's
 * notifications*. Reassigning it on sight means anyone who learns somebody's Expo
 * token (a log, a backup, a screenshot of a debug screen) can register it on
 * their own account and then receive that person's notifications on their own
 * device — or, more quietly, keep it registered to themselves so the real owner's
 * phone never wakes again.
 *
 * So the conflict update applies only when the row is the caller's own, or when
 * the request names the **same `deviceId`** the row was registered with — the
 * install itself, now signed in to another account. That second case is a phone
 * whose sign-out could not unregister (offline, or a session that had already
 * expired, so the DELETE was refused): without it the token stays with the old
 * account, which keeps being told on a phone somebody else now uses, and the new
 * account is refused for as long as the install lives. A token alone, from a
 * different install, inserts nothing and throws.
 */
export async function saveToken(input: {
  userId: string;
  kind: TokenKind;
  token: string;
  deviceId: string;
}): Promise<void> {
  const rows = await db
    .insert(notificationTokens)
    .values({
      userId: input.userId,
      kind: input.kind,
      token: input.token,
      deviceId: input.deviceId,
    })
    .onConflictDoUpdate({
      target: [notificationTokens.kind, notificationTokens.token],
      set: { userId: input.userId, deviceId: input.deviceId, lastSeenAt: new Date() },
      // The update's `WHERE` is evaluated against the existing row: it is what
      // makes this "refresh mine, or move it for the install that holds it, refuse
      // anybody else" in one statement, with no read-then-write window to race.
      // `setWhere`, not the deprecated `where`.
      setWhere: or(eq(notificationTokens.userId, input.userId), eq(notificationTokens.deviceId, input.deviceId)),
    })
    .returning({ id: notificationTokens.id });
  if (rows.length > 0) return;
  throw new TokenOwnedByOtherError();
}

/** Drop a token. Idempotent — a device that signed out twice is fine. */
export async function deleteToken(kind: TokenKind, token: string): Promise<void> {
  await db.delete(notificationTokens).where(and(eq(notificationTokens.kind, kind), eq(notificationTokens.token, token)));
}

/** Drop every token a person registered from one install: on sign-out, so the
 * phone stops being woken for an account it is no longer signed in to. */
export async function deleteDeviceTokens(userId: string, deviceId: string): Promise<void> {
  await db
    .delete(notificationTokens)
    .where(and(eq(notificationTokens.userId, userId), eq(notificationTokens.deviceId, deviceId)));
}

/**
 * Drop every token a person has, from any install: on a password change, which
 * revokes every other session (`routes/auth.ts`) — a device whose session a
 * revocation ends must stop being woken too, or it keeps receiving that
 * person's notification bodies long after the account was secured.
 *
 * A device still signed in re-registers on its own: `usePushSetup` keys its
 * registration on the session token, which a change replaces, and neither
 * `registerForPush` nor `registerForWebPush` holds a local "already registered"
 * flag that would skip the call. So this cannot silently cost push to the person
 * who just changed their password.
 */
export async function deleteUserTokens(userId: string): Promise<void> {
  await db.delete(notificationTokens).where(eq(notificationTokens.userId, userId));
}

export interface StoredToken {
  id: string;
  kind: TokenKind;
  token: string;
  deviceId: string;
}

/** The tokens to try for one person, oldest first: an install that has not
 * checked in for a long time is the one most likely to be dead. */
export async function tokensForUser(userId: string): Promise<StoredToken[]> {
  const rows = await db
    .select({
      id: notificationTokens.id,
      kind: notificationTokens.kind,
      token: notificationTokens.token,
      deviceId: notificationTokens.deviceId,
    })
    .from(notificationTokens)
    .where(eq(notificationTokens.userId, userId))
    // `asc` rather than a raw `sql` fragment: interpolated inside one, the column
    // renders as a parameter and Postgres refuses the whole statement.
    .orderBy(asc(notificationTokens.lastSeenAt));
  return rows;
}

/**
 * Forget one registration.
 *
 * A row that vanished between the read and the delete is a success, not a
 * failure: the token is gone either way, and the caller is already on its way out
 * of a send. Anything else is logged rather than thrown — a prune must never
 * take a notification down with it.
 */
export async function deleteTokenById(id: string): Promise<void> {
  await db.delete(notificationTokens).where(eq(notificationTokens.id, id)).catch((err: unknown) => {
    console.error(`[notifications] could not forget token ${id.slice(0, 8)}:`, err);
  });
}

/** For tests: how many tokens are registered, for assertions that a dead one
 * was pruned and a live one kept. */
export async function countTokensForTest(userId: string): Promise<number> {
  const rows = await db
    .select({ id: notificationTokens.id })
    .from(notificationTokens)
    .where(eq(notificationTokens.userId, userId));
  return rows.length;
}
