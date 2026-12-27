/**
 * Which of a person's conversations have activity they have not looked at.
 *
 * One comparison, no message scan: `conversations.activity_at` is stamped when
 * something happens in a thread that a person did not write themselves, and
 * `conversation_reads.last_read_at` is stamped when they open it. A thread with
 * no activity column reads as read — which is why the column is not backfilled
 * and a migration does not light every thread up.
 *
 * Deliberately a *dot*, not a count of unseen rows: there is no per-message read
 * state anywhere in Loxaic, and a count would need one.
 */
import { db, sql } from "@loxaic/db";
import type { NotificationCounts } from "@loxaic/types";

export interface UnreadRows {
  conversationId: string;
  unread: boolean;
}

/**
 * The unread marks for `conversationIds`, for one person.
 *
 * Takes the ids the caller already resolved rather than finding them itself:
 * the callers here have already filtered by ownership and share, and an access
 * check run twice in one request is an access check that can disagree with
 * itself. A non-uuid id is filtered out before the query, as everywhere else
 * (`filterAccessible` does the same).
 */
export async function unreadMarks(userId: string, conversationIds: readonly string[]): Promise<Map<string, boolean>> {
  const uuids = conversationIds.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  const marks = new Map<string, boolean>();
  if (uuids.length === 0) return marks;
  // `sql.join` rather than `= ANY(${uuids})`: drizzle binds a JS array as one
  // scalar parameter, which Postgres then rejects as a malformed array literal
  // (22P02) — the same reason files/reaper.ts does it this way.
  const rows = await db.execute<{ id: string; unread: boolean }>(sql`
    SELECT c.id::text AS id,
           (c.activity_at IS NOT NULL AND (r.last_read_at IS NULL OR c.activity_at > r.last_read_at)) AS unread
      FROM conversations c
      LEFT JOIN conversation_reads r ON r.conversation_id = c.id AND r.user_id = ${userId}
     WHERE c.id IN (${sql.join(uuids.map((id) => sql`${id}::uuid`), sql`, `)})
  `);
  for (const row of rows as unknown as { id: string; unread: boolean }[]) {
    marks.set(row.id, row.unread);
  }
  return marks;
}

/**
 * How many conversations of each kind this person has unread — the sidebar's
 * numbers.
 *
 * Counted rather than fetched: the list route already caps at 50 rows, and a
 * person with sixty threads would see a badge that goes down when they scroll.
 * Shared threads count here because they count in the list.
 */
export async function unreadCounts(userId: string): Promise<NotificationCounts> {
  const rows = await db.execute<{ kind: string; unread: string }>(sql`
    SELECT c.kind::text AS kind,
           count(*)::text AS unread
      FROM conversations c
      LEFT JOIN conversation_reads r ON r.conversation_id = c.id AND r.user_id = ${userId}
     WHERE c.deleted_at IS NULL
       AND c.kind IN ('chat', 'agent', 'routine')
       AND c.activity_at IS NOT NULL
       AND (r.last_read_at IS NULL OR c.activity_at > r.last_read_at)
       AND (c.owner_id = ${userId}
            OR EXISTS (
              SELECT 1 FROM conversation_shares s
              WHERE s.conversation_id = c.id AND s.user_id = ${userId}
            ))
     GROUP BY c.kind
  `);
  const counts: NotificationCounts = { chat: 0, agent: 0, routine: 0 };
  for (const row of rows as unknown as { kind: string; unread: string }[]) {
    // Counted as a string so a large number survives the driver's numeric
    // handling; parsed back for the client.
    const n = Number.parseInt(row.unread, 10);
    if (row.kind === "chat" || row.kind === "agent" || row.kind === "routine") counts[row.kind] = n;
  }
  return counts;
}

/** Mark every conversation this person can see as read — the "mark all read"
 * action, and what a person sees when they open a thread whose list they never
 * loaded.
 *
 * Writes one row per conversation with activity rather than a single
 * "everything is read" marker: the per-row mark is what the list reads, and a
 * global marker would have to be compared against every row anyway. */
/**
 * The `WHERE` on the conflict clause is load-bearing.
 *
 * The target is already narrowed to "activity newer than this reader's mark", but
 * a row a *previous* call wrote has a mark equal to the activity and is read:
 * re-writing it reports work that changed nothing. Without the clause, "mark all
 * read" answered 17 on a second press — seventeen rows rewritten to the same value,
 * counted as seventeen threads marked.
 *
 * Comments inside the template literal are not usable here: esbuild parses it, and
 * a backtick or a `--` ends the SQL rather than the sentence.
 */
export async function markAllRead(userId: string): Promise<number> {
  const rows = await db.execute<{ count: string }>(sql`
    WITH target AS (
      SELECT c.id
        FROM conversations c
       WHERE c.deleted_at IS NULL
         AND c.kind IN ('chat', 'agent', 'routine')
         AND c.activity_at IS NOT NULL
         AND (c.owner_id = ${userId}
              OR EXISTS (
                SELECT 1 FROM conversation_shares s
                WHERE s.conversation_id = c.id AND s.user_id = ${userId}
              ))
    )
    INSERT INTO conversation_reads (user_id, conversation_id, last_read_at)
    SELECT ${userId}, t.id, c.activity_at
      FROM target t
      JOIN conversations c ON c.id = t.id
    ON CONFLICT (user_id, conversation_id)
      DO UPDATE SET last_read_at = EXCLUDED.last_read_at
      WHERE conversation_reads.last_read_at IS DISTINCT FROM EXCLUDED.last_read_at
    RETURNING conversation_id
  `);
  return (rows as unknown as unknown[]).length;
}
