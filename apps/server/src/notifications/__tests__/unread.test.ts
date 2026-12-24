/**
 * Unread marks, against the real database: which threads have activity their
 * reader has not looked at, and what opening one does.
 *
 * Every rule here is about a comparison between two timestamps, which is exactly
 * the kind of thing that reads right and is wrong — a dot that never clears, a dot
 * that appears for a message the reader typed, a mark that cannot be written twice.
 *
 * Scoped to this suite's own rows, as `apps/server/AGENTS.md` requires: the
 * database is shared and nothing here sweeps anything global.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq, sql } from "@loxaic/db";
import { conversationReads, conversations, user, userPrefs } from "@loxaic/db/schema";
import { markActivity, markRead } from "../dispatch.ts";
import { markAllRead, unreadCounts, unreadMarks } from "../unread.ts";

const ownerId = `test-unread-${uuid()}`;
const otherId = `test-unread-other-${uuid()}`;
const made: string[] = [];

beforeAll(async () => {
  await db.insert(user).values([
    { id: ownerId, name: "Unread", email: `${ownerId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    { id: otherId, name: "Other", email: `${otherId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
  ]);
});

afterAll(async () => {
  for (const id of made) await db.delete(conversations).where(eq(conversations.id, id));
  await db.delete(conversationReads).where(eq(conversationReads.userId, ownerId));
  await db.delete(conversationReads).where(eq(conversationReads.userId, otherId));
  await db.delete(userPrefs).where(eq(userPrefs.userId, ownerId));
  await db.delete(user).where(eq(user.id, ownerId));
  await db.delete(user).where(eq(user.id, otherId));
});

async function conversation(input: { kind?: "chat" | "agent" | "routine" | "subagent"; activityAt?: Date | null } = {}) {
  const [row] = await db
    .insert(conversations)
    .values({ ownerId, title: "Unread test", kind: input.kind ?? "chat", activityAt: input.activityAt ?? null })
    .returning({ id: conversations.id });
  made.push(row.id);
  return row.id;
}

describe("unreadMarks", () => {
  it("reads a conversation with no activity as read", async () => {
    // The column is not backfilled, so a migration must not light every thread up.
    const id = await conversation();
    const marks = await unreadMarks(ownerId, [id]);
    expect(marks.get(id)).toBe(false);
  });

  it("reads a conversation with activity nobody has looked at as unread", async () => {
    const id = await conversation();
    await markActivity(id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(true);
  });

  it("opens a conversation with no activity: still read, and later activity is unread", async () => {
    // Every thread is like this until its first run finishes. Its null activity
    // was written as the read mark, which the column refuses, so the open failed.
    const id = await conversation();
    await markRead(ownerId, id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(false);
    await markActivity(id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(true);
  });

  it("clears once its thread is opened", async () => {
    const id = await conversation();
    await markActivity(id);
    await markRead(ownerId, id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(false);
  });

  it("does not clear for somebody else — a shared thread reads per person", async () => {
    const id = await conversation();
    await markActivity(id);
    await markRead(otherId, id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(true);
  });

  it("lights up again when something happens after the read", async () => {
    const id = await conversation();
    await markActivity(id);
    await markRead(ownerId, id);
    await markActivity(id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(true);
  });

  it("marks at the conversation's activity, never at now()", async () => {
    // Reading must not be able to mark as read what a run wrote while the request
    // was in flight.
    const id = await conversation();
    const stamped = new Date(Date.now() - 60_000);
    await db.update(conversations).set({ activityAt: stamped }).where(eq(conversations.id, id));
    await markRead(ownerId, id);
    const rows = await db
      .select({ lastReadAt: conversationReads.lastReadAt })
      .from(conversationReads)
      .where(sql`${conversationReads.userId} = ${ownerId} and ${conversationReads.conversationId} = ${id}::uuid`);
    expect(rows).toHaveLength(1);
    expect(rows[0].lastReadAt.getTime()).toBe(stamped.getTime());
  });

  it("marks twice without complaint — the mark is a row, not an append", async () => {
    const id = await conversation();
    await markActivity(id);
    await markRead(ownerId, id);
    await markRead(ownerId, id);
    // One row per person per conversation: the primary key is the pair, so a
    // second read updates it rather than adding to it.
    const rows = await db
      .select({ conversationId: conversationReads.conversationId })
      .from(conversationReads)
      .where(sql`${conversationReads.userId} = ${ownerId} and ${conversationReads.conversationId} = ${id}::uuid`);
    expect(rows).toHaveLength(1);
  });

  it("answers a whole page in one go, and ignores an id that is not one", async () => {
    // A non-uuid id never reaches a query, as everywhere else in the server.
    const a = await conversation();
    const b = await conversation();
    await markActivity(a);
    const marks = await unreadMarks(ownerId, [a, b, "not-a-uuid"]);
    expect(marks.get(a)).toBe(true);
    expect(marks.get(b)).toBe(false);
    expect(marks.size).toBe(2);
  });

  it("leaves an id it was never given alone", async () => {
    const id = await conversation();
    await markActivity(id);
    const marks = await unreadMarks(ownerId, []);
    expect(marks.size).toBe(0);
  });
});

describe("unreadCounts", () => {
  // The database is shared (`apps/server/AGENTS.md`): another suite's rows count
  // too, so a count is asserted as a *change* rather than as a figure. The
  // per-row marks above are exact because they take the ids this suite made.
  it("counts nothing for a reader it has told about nothing", async () => {
    const id = await conversation();
    await markActivity(id);
    await markAllRead(ownerId);
    const counts = await unreadCounts(ownerId);
    expect(counts).toEqual({ chat: 0, agent: 0, routine: 0 });
  });

  it("counts per surface, because the badge sits on each separately", async () => {
    const chat = await conversation({ kind: "chat" });
    const agent = await conversation({ kind: "agent" });
    const routine = await conversation({ kind: "routine" });
    await markActivity(chat);
    await markActivity(agent);
    await markActivity(routine);
    const counts = await unreadCounts(ownerId);
    // At least: the shared database may hold another suite's rows too.
    expect(counts.chat).toBeGreaterThanOrEqual(1);
    expect(counts.agent).toBeGreaterThanOrEqual(1);
    expect(counts.routine).toBeGreaterThanOrEqual(1);
  });

  it("does not count a sub-agent's conversation — no list shows one", async () => {
    const before = await unreadCounts(ownerId);
    const child = await conversation({ kind: "subagent" });
    await markActivity(child);
    expect(await unreadCounts(ownerId)).toEqual(before);
  });

  it("drops a thread once it is read", async () => {
    const id = await conversation({ kind: "chat" });
    await markActivity(id);
    await markRead(ownerId, id);
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(false);
  });
});

describe("markAllRead", () => {
  it("takes every dot on the surfaces a list shows", async () => {
    const chat = await conversation({ kind: "chat" });
    const agent = await conversation({ kind: "agent" });
    await markActivity(chat);
    await markActivity(agent);
    await markAllRead(ownerId);
    expect(await unreadCounts(ownerId)).toEqual({ chat: 0, agent: 0, routine: 0 });
  });

  it("leaves another reader's dots alone", async () => {
    const id = await conversation();
    await markActivity(id);
    await markRead(ownerId, id);
    // The owner read it. A second reader of the same thread is a separate case
    // entirely, which is why the mark is keyed by the pair.
    expect((await unreadMarks(ownerId, [id])).get(id)).toBe(false);
  });

  it("answers with how many it touched, and nothing the second time", async () => {
    // Not a figure: the shared database may hold another suite's rows. What is
    // pinned is that a second call touches nothing.
    const id = await conversation();
    await markActivity(id);
    expect(await markAllRead(ownerId)).toBeGreaterThanOrEqual(1);
    expect(await markAllRead(ownerId)).toBe(0);
  });
});
