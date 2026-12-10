import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { conversations, user } from "@loxaic/db/schema";
import type { ServerMessage } from "@loxaic/types";

/**
 * A rename reaches every device that shows the row.
 *
 * Two shapes of listener, because there are two: a socket whose sidebar asked
 * which of its rows have a run going (`conversations.watch`), which never
 * subscribes to the rows themselves, and a socket following one thread
 * (`stream.subscribe`), which may never have sent a watch at all. A socket
 * doing neither hears nothing, and one whose access was revoked mid-watch
 * stops hearing — the same rule every other announcement follows.
 */
const access = vi.hoisted(() => ({ revoked: false }));
vi.mock("../../streams/authz.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../streams/authz.ts")>();
  return {
    ...actual,
    assertConversationAccess: (userId: string, convId: string, minimum?: "viewer" | "editor" | "owner") =>
      access.revoked && minimum === undefined
        ? Promise.reject(new actual.NotFoundError())
        : actual.assertConversationAccess(userId, convId, minimum),
  };
});

const { createDelivery } = await import("../delivery.ts");
const { initStreamBroker } = await import("../../streams/index.ts");
const { announceConversationRenamed } = await import("../../streams/watchers.ts");

type Renamed = Extract<ServerMessage, { type: "conversation.renamed" }>;
const renames = (sent: ServerMessage[], conversationId: string): Renamed[] =>
  sent.filter((m): m is Renamed => m.type === "conversation.renamed" && m.conversation_id === conversationId);

describe("a renamed conversation on other devices", () => {
  const userId = `test-rename-delivery-${uuid()}`;
  const otherId = `test-rename-delivery-other-${uuid()}`;
  let listRow: string;
  let followed: string;
  let ignored: string;

  beforeAll(async () => {
    await initStreamBroker();
    const now = new Date();
    await db.insert(user).values([
      { id: userId, name: "Renamer", email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: otherId, name: "Stranger", email: `${otherId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    const rows = await db.insert(conversations).values([
      { ownerId: userId, title: "list row", kind: "chat" },
      { ownerId: userId, title: "followed", kind: "chat" },
      { ownerId: userId, title: "ignored", kind: "chat" },
      { ownerId: otherId, title: "foreign", kind: "chat" },
    ]).returning();
    [listRow, followed, ignored] = rows.map((r) => r.id);
  });

  afterAll(async () => {
    for (const id of [listRow, followed, ignored]) {
      await db.delete(conversations).where(eq(conversations.id, id));
    }
    await db.delete(conversations).where(eq(conversations.ownerId, otherId));
    await db.delete(user).where(eq(user.id, userId));
    await db.delete(user).where(eq(user.id, otherId));
  });

  /** Let the queued emit (and its authz round trip) land. */
  const settled = () => new Promise((r) => setTimeout(r, 40));

  it("tells a socket that only watches its list", async () => {
    const sent: ServerMessage[] = [];
    const delivery = createDelivery(userId, (m) => sent.push(m), () => 0);
    await delivery.handleConversationsWatch([listRow, ignored]);
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: listRow, title: "Quarterly review" });
    await settled();
    expect(renames(sent, listRow)).toEqual([
      { type: "conversation.renamed", conversation_id: listRow, title: "Quarterly review" },
    ]);
    // A row the list does not show is silent, and so is a row it left.
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: ignored, title: "Not watched" });
    await delivery.handleConversationsWatch([listRow]);
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: ignored, title: "Still not watched" });
    await settled();
    expect(renames(sent, ignored)).toHaveLength(0);
    delivery.close();
  });

  it("tells a socket following the thread with no list watch at all", async () => {
    const sent: ServerMessage[] = [];
    const delivery = createDelivery(userId, (m) => sent.push(m), () => 0);
    await delivery.handleSubscribe(followed, {});
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: followed, title: "Renamed header" });
    await settled();
    expect(renames(sent, followed)).toHaveLength(1);
    expect(renames(sent, followed)[0]?.title).toBe("Renamed header");
    delivery.close();
  });

  it("hears nothing for a conversation neither watched nor followed, nor for a foreign id", async () => {
    const sent: ServerMessage[] = [];
    const delivery = createDelivery(userId, (m) => sent.push(m), () => 0);
    await delivery.handleConversationsWatch([listRow]);
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: followed, title: "Elsewhere" });
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: listRow, title: "Kept" });
    await settled();
    expect(renames(sent, followed)).toHaveLength(0);
    expect(renames(sent, listRow)).toHaveLength(1);
    // A stranger watching the id of someone else's conversation: dropped from
    // the watch at once, so nothing arrives.
    const foreignSent: ServerMessage[] = [];
    const stranger = createDelivery(otherId, (m) => foreignSent.push(m), () => 0);
    const mine = [listRow, followed, ignored];
    for (const id of mine) {
      await stranger.handleConversationsWatch([id]);
      announceConversationRenamed({ type: "conversation.renamed", conversation_id: id, title: "Leak?" });
    }
    await settled();
    expect(foreignSent.filter((m) => m.type === "conversation.renamed")).toHaveLength(0);
    delivery.close();
    stranger.close();
  });

  it("goes silent when access is revoked while the socket stays open", async () => {
    const sent: ServerMessage[] = [];
    const delivery = createDelivery(userId, (m) => sent.push(m), () => 0);
    await delivery.handleConversationsWatch([listRow]);
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: listRow, title: "First" });
    await settled();
    expect(renames(sent, listRow)).toHaveLength(1);
    access.revoked = true;
    try {
      announceConversationRenamed({ type: "conversation.renamed", conversation_id: listRow, title: "After revoke" });
      await settled();
      expect(renames(sent, listRow)).toHaveLength(1);
    } finally {
      access.revoked = false;
    }
    delivery.close();
  });

  it("stops on close: a closed socket receives nothing", async () => {
    const sent: ServerMessage[] = [];
    const delivery = createDelivery(userId, (m) => sent.push(m), () => 0);
    await delivery.handleConversationsWatch([listRow]);
    delivery.close();
    announceConversationRenamed({ type: "conversation.renamed", conversation_id: listRow, title: "Too late" });
    await settled();
    expect(renames(sent, listRow)).toHaveLength(0);
  });
});
