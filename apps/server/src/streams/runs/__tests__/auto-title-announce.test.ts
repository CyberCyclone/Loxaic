import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { conversations, messages, usageRecords, user, userPrefs } from "@loxaic/db/schema";
import { initStreamBroker } from "../../index.ts";
import { getRunByConversation } from "../../registry.ts";
import { watchConversationRenames, type ConversationRenamed } from "../../watchers.ts";
import { startAgentRun } from "../agentRun.ts";

/**
 * The automatic name is a rename like any other: a device already listing the
 * row follows it. A conversation created up front carries "New conversation"
 * until its first send names it after the message (`titleIfUnnamed`); that
 * write goes out on the same `conversation.renamed` channel a hand-made rename
 * uses, or every other sidebar keeps the placeholder until its next refresh.
 */
process.env.MOCK_INFERENCE = "true";
const MODEL = "llama-3.1-8b-instruct";

const userId = `test-autotitle-${uuid()}`;
const convIds: string[] = [];

beforeAll(async () => {
  await initStreamBroker();
  await db.insert(user).values({
    id: userId,
    name: "Auto Titled",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterAll(async () => {
  for (const id of convIds) {
    await db.delete(messages).where(eq(messages.conversationId, id));
    await db.delete(conversations).where(eq(conversations.id, id));
  }
  await db.delete(usageRecords).where(eq(usageRecords.userId, userId));
  await db.delete(userPrefs).where(eq(userPrefs.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
});

describe("a conversation named by its first message", () => {
  it("announces the name on the rename channel", async () => {
    // The create-first path: the row exists as the placeholder before the send.
    const [conv] = await db
      .insert(conversations)
      .values({ ownerId: userId, title: "New conversation", kind: "agent" })
      .returning();
    convIds.push(conv.id);
    const seen: ConversationRenamed[] = [];
    const unwatch = watchConversationRenames((e) => {
      if (e.conversation_id === conv.id) seen.push(e);
    });
    try {
      await startAgentRun({ userId, content: "draft the launch post", model: MODEL, mode: "auto", conversationId: conv.id });
      const deadline = Date.now() + 30_000;
      while (getRunByConversation(conv.id)) {
        if (Date.now() > deadline) throw new Error("the run never ended");
        await new Promise((r) => setTimeout(r, 25));
      }
      const stored = await db.query.conversations.findFirst({ where: eq(conversations.id, conv.id) });
      expect(stored?.title).toBe("draft the launch post");
      expect(seen).toEqual([{ type: "conversation.renamed", conversation_id: conv.id, title: "draft the launch post" }]);
    } finally {
      unwatch();
    }
  });

  it("says nothing for a row the send did not name: a chosen title is left alone", async () => {
    const [conv] = await db
      .insert(conversations)
      .values({ ownerId: userId, title: "Quarterly review", kind: "agent" })
      .returning();
    convIds.push(conv.id);
    const seen: ConversationRenamed[] = [];
    const unwatch = watchConversationRenames((e) => {
      if (e.conversation_id === conv.id) seen.push(e);
    });
    try {
      await startAgentRun({ userId, content: "second thought", model: MODEL, mode: "auto", conversationId: conv.id });
      const deadline = Date.now() + 30_000;
      while (getRunByConversation(conv.id)) {
        if (Date.now() > deadline) throw new Error("the run never ended");
        await new Promise((r) => setTimeout(r, 25));
      }
      const stored = await db.query.conversations.findFirst({ where: eq(conversations.id, conv.id) });
      expect(stored?.title).toBe("Quarterly review");
      expect(seen).toHaveLength(0);
    } finally {
      unwatch();
    }
  });
});
