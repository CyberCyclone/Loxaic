/**
 * Registered push tokens, one row per install.
 *
 * Registration is an **upsert on (kind, token)**, not an insert: a push service
 * hands one token to one install, and the same value coming back from a
 * different account means the phone changed hands, so the row is reassigned
 * rather than duplicated. The unique index is what makes that safe under two
 * simultaneous sign-ins.
 */
import { db, and, asc, eq } from "@loxaic/db";
import { notificationTokens } from "@loxaic/db/schema";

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

export function normalizeToken(kind: TokenKind, value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_CHARS) return null;
  if (kind === "webpush") {
    // A subscription must be JSON with an endpoint; anything else would be
    // POSTed to by the sender and fail on every send.
    try {
      const parsed = (JSON.parse(trimmed) as { endpoint?: unknown } | null) ?? null;
      if (typeof parsed?.endpoint !== "string" || !parsed.endpoint) return null;
    } catch {
      return null;
    }
  }
  return trimmed;
}

/** Record a device's token, reassigning it if it belongs to somebody else. */
export async function saveToken(input: {
  userId: string;
  kind: TokenKind;
  token: string;
  deviceId: string;
}): Promise<void> {
  await db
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
    });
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
