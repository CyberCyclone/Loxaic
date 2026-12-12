import { and, db, inArray, isNull } from "@loxaic/db";
import { messages } from "@loxaic/db/schema";
import type { StreamSnapshot } from "@loxaic/types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A finished run's snapshot without the messages whose rows were removed
 * since it ran: a retry removes the newest reply of a run whose log stays
 * (conversations/rewind.ts, `retryPoint`), and a device catching up on that
 * run (a reload, a reconnect) would otherwise put the reply back in the
 * thread. Every message a run announces has its row written first, so a
 * missing or stamped row is one that was removed.
 *
 * Only for a run that has ended: a live run's newest message is its own.
 */
export async function withoutRemovedMessages(snapshot: StreamSnapshot): Promise<StreamSnapshot> {
  // Only ids a row can have: anything else is not this check's to judge.
  const ids = [...new Set(snapshot.messages.map((m) => m.message_id).filter((id) => UUID_RE.test(id)))];
  if (ids.length === 0) return snapshot;
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(inArray(messages.id, ids), isNull(messages.deletedAt)));
  if (rows.length === ids.length) return snapshot;
  const kept = new Set(rows.map((r) => r.id));
  return { ...snapshot, messages: snapshot.messages.filter((m) => !UUID_RE.test(m.message_id) || kept.has(m.message_id)) };
}
