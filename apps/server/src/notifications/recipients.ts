/**
 * Who may be told about a conversation's activity: its owner, and everyone
 * shared with it — one query, so a notification and the thread list answer the
 * same question the same way.
 *
 * The predicate deliberately mirrors `routes/files.ts`'s access check rather
 * than `resolveAccess`: an admin is *not* a recipient here, because an admin
 * resolves to a viewer of somebody else's thread for audit purposes, and waking
 * an admin because a stranger ran a model would be both unwanted and a way to
 * make noise on someone else's account. Access to read is not access to be
 * interrupted.
 *
 * A recipient with no push token registered is still returned: the in-app
 * banner and the unread dot are driven by the same list, and a person with no
 * device set up should still see the dot.
 *
 * A banned person is filtered out here, not merely refused at their own requests:
 * they are still the owner of their conversations and still shared into other
 * people's, so without this a suspended account keeps being woken, and keeps
 * being told about, a server it can no longer use.
 */
import { db, sql } from "@loxaic/db";
import { user } from "@loxaic/db/schema";
import { isBanned } from "../auth/ban.ts";

/**
 * One row of the audience query.
 *
 * Every column but `userId` is nullable, because a `LEFT JOIN` on `user_prefs`
 * fills them with nulls for a person who has never opened a settings screen — and
 * "never opened it" is a real case, not an error: it reads as the defaults, which
 * is what that screen shows.
 */
export interface NotificationAudienceRow {
  userId: string;
  notifyEnabled: boolean | null;
  notifyRunFinished: boolean | null;
  notifyNeedsYou: boolean | null;
  notifyRoutines: boolean | null;
  notifyPreviews: boolean | null;
}

/** The query's own column names, before the mapping above. */
interface RawAudienceRow {
  user_id: string;
  notify_enabled: boolean | null;
  notify_run_finished: boolean | null;
  notify_needs_you: boolean | null;
  notify_routines: boolean | null;
  notify_previews: boolean | null;
}

/**
 * Everyone who should be told about `conversationId`, with their stored
 * notification preferences. Null preferences columns mean no `user_prefs` row
 * exists, which `wantsTrigger` reads as "everything on".
 */
export async function audienceFor(conversationId: string): Promise<NotificationAudienceRow[]> {
  // The raw driver hands back the column names the query wrote, so they are read
  // as written and mapped rather than cast: a cast from `user_id` to `userId`
  // compiles and hands every recipient an undefined id.
  const raw = await db.execute<{
    user_id: string;
    notify_enabled: boolean | null;
    notify_run_finished: boolean | null;
    notify_needs_you: boolean | null;
    notify_routines: boolean | null;
    notify_previews: boolean | null;
  }>(sql`
    SELECT u.id AS user_id,
           p.notify_enabled, p.notify_run_finished, p.notify_needs_you,
           p.notify_routines, p.notify_previews
      FROM "conversations" c
      JOIN "user" u
        ON u.id = c.owner_id
        OR EXISTS (
          SELECT 1 FROM conversation_shares s
          WHERE s.conversation_id = c.id AND s.user_id = u.id
        )
      LEFT JOIN user_prefs p ON p.user_id = u.id
     WHERE c.id = ${conversationId}::uuid
       AND c.deleted_at IS NULL
  `);
  const audience: NotificationAudienceRow[] = (raw as unknown as RawAudienceRow[]).map((row) => ({
    userId: row.user_id,
    notifyEnabled: row.notify_enabled,
    notifyRunFinished: row.notify_run_finished,
    notifyNeedsYou: row.notify_needs_you,
    notifyRoutines: row.notify_routines,
    notifyPreviews: row.notify_previews,
  }));
  return dropBanned(audience);
}

/**
 * Remove the audience members whose ban is in force.
 *
 * Decided by `isBanned` — the predicate the middleware enforces on every request,
 * expired bans included — rather than by a second one written in SQL, which is how
 * a notification path and a request path come to disagree about who is suspended. A
 * banned person still owns their conversations and is still shared into other
 * people's, so without this a suspended account keeps being woken and keeps being
 * told about a server it can no longer open.
 *
 * The two ban columns are read again through the query API rather than carried on
 * the audience query above: the raw driver hands back a `timestamp without time
 * zone` as a zone-less string ("2026-12-17 23:51:54.502"), which `new Date()`
 * interprets in the **local** zone — against a UTC-written row on a Brisbane host
 * that is a ten-hour error, and a ban that has not expired reads as one that has.
 * The typed path parses the way the middleware's own read does, so the two agree.
 */
async function dropBanned(audience: readonly NotificationAudienceRow[]): Promise<NotificationAudienceRow[]> {
  if (audience.length === 0) return [];
  const ids = audience.map((r) => r.userId);
  const rows = await db
    .select({ userId: user.id, banned: user.banned, banExpires: user.banExpires })
    .from(user)
    .where(sql`${user.id} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
  const bannedNow = new Set(rows.filter((r) => isBanned(r)).map((r) => r.userId));
  return audience.filter((r) => !bannedNow.has(r.userId));
}

/** The stored row as the pure rule's input, or null when the person has no
 * preferences row — which reads as the defaults rather than as silence.
 *
 * The null check is on `notifyEnabled`, the one column that is NOT NULL and so
 * is present in every row that exists: a row with no columns is a row that does
 * not exist, and `LEFT JOIN` filled it with nulls. */
export function prefsOf(row: NotificationAudienceRow) {
  if (row.notifyEnabled === null) return null;
  return {
    notifyEnabled: row.notifyEnabled,
    notifyRunFinished: row.notifyRunFinished ?? true,
    notifyNeedsYou: row.notifyNeedsYou ?? true,
    notifyRoutines: row.notifyRoutines ?? true,
    notifyPreviews: row.notifyPreviews ?? false,
  };
}
