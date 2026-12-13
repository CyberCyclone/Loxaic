import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import Fastify from "fastify";
import { db, eq } from "@loxaic/db";
import { conversations, conversationShares, user } from "@loxaic/db/schema";
import { checkConversationTitle, MAX_CONVERSATION_TITLE_CHARS } from "@loxaic/types";

/**
 * Renaming a conversation: `PATCH /v1/conversations/:id {title}`. Stored,
 * trimmed, refused with a reason rather than cleaned, owner-only, and a rename
 * on its own leaves `updatedAt` alone so the row keeps its place in every
 * device's list. Auth stubbed, everything else real.
 */
const currentUser = { id: "" };
vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve(currentUser.id),
  authenticateWithSession: () => Promise.resolve({ userId: currentUser.id, sessionId: "test-session" }),
}));

const { conversationRoutes } = await import("../conversations.ts");
const { watchConversationEvents, watchConversationRenames } = await import("../../streams/watchers.ts");

const owner = `test-rename-${uuid()}`;
const editor = `test-rename-${uuid()}`;
const stranger = `test-rename-${uuid()}`;
const app = Fastify();
conversationRoutes(app);

async function conversation(kind: "chat" | "agent" | "routine" | "subagent", title = "Original"): Promise<string> {
  const [row] = await db.insert(conversations).values({ ownerId: owner, title, kind }).returning();
  return row.id;
}

const patch = (id: string, payload: object) => app.inject({ method: "PATCH", url: `/v1/conversations/${id}`, payload });

/** The stored row, as the database has it — not whatever a client was told. */
async function stored(id: string) {
  return db.query.conversations.findFirst({ where: eq(conversations.id, id) });
}

beforeAll(async () => {
  await app.ready();
  for (const id of [owner, editor, stranger]) {
    await db.insert(user).values({
      id,
      name: "Rename",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  currentUser.id = owner;
});

afterAll(async () => {
  await db.delete(conversations).where(eq(conversations.ownerId, owner));
  await db.delete(conversationShares).where(eq(conversationShares.userId, editor));
  await db.delete(user).where(eq(user.id, owner));
  await db.delete(user).where(eq(user.id, editor));
  await db.delete(user).where(eq(user.id, stranger));
  await app.close();
});

describe("PATCH /v1/conversations/:id, title", () => {
  it("stores the trimmed title and answers with it", async () => {
    const id = await conversation("chat");
    const res = await patch(id, { title: "  Deploy postmortem  " });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ title: string }>().title).toBe("Deploy postmortem");
    expect((await stored(id))?.title).toBe("Deploy postmortem");
  });

  it("refuses every title it will not store, and leaves the row alone", async () => {
    const id = await conversation("chat", "Held");
    for (const bad of ["", "   ", "\n\t", 42, null, {}, "a".repeat(MAX_CONVERSATION_TITLE_CHARS + 1), "two\u200Bwords", "rev\u202Eersed", "bell\u0007"]) {
      const res = await patch(id, { title: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json<{ error: string }>().error).toBeTruthy();
    }
    expect((await stored(id))?.title).toBe("Held");
  });

  it("stores exactly the cap, trimmed to it", async () => {
    const id = await conversation("chat");
    const long = "x".repeat(MAX_CONVERSATION_TITLE_CHARS);
    expect((await patch(id, { title: `  ${long}  ` })).json<{ title: string }>().title).toBe(long);
  });

  it("is the owner's alone: an editor and a stranger get the same 404 bytes, and the row keeps its title", async () => {
    const id = await conversation("chat", "Owner only");
    await db.insert(conversationShares).values({ conversationId: id, userId: editor, role: "editor", createdBy: owner });
    currentUser.id = editor;
    const asEditor = await patch(id, { title: "mine now" });
    currentUser.id = stranger;
    const asStranger = await patch(id, { title: "mine now" });
    expect(asEditor.statusCode).toBe(404);
    // Not found and not-yours must be indistinguishable — same bytes.
    expect(asStranger.payload).toBe(asEditor.payload);
    expect((await stored(id))?.title).toBe("Owner only");
    currentUser.id = owner;
  });

  it("leaves updatedAt alone on a rename, and bumps it for anything else", async () => {
    const id = await conversation("agent");
    // Read through a helper that says so when the row is gone, rather than an
    // assertion: a missing row is this test's own failure, and it should read
    // as one.
    const at = async () => {
      const row = await stored(id);
      if (!row) throw new Error("the row this test created is gone");
      return row.updatedAt.getTime();
    };
    const before = await at();
    expect((await patch(id, { title: "Quiet rename" })).statusCode).toBe(200);
    expect(await at()).toBe(before);
    // A model preference is activity: it bumps, as it always has.
    expect((await patch(id, { model_pref: { model: "m" } })).statusCode).toBe(200);
    expect(await at()).toBeGreaterThan(before);
    // A rename travelling with one bumps with it.
    const mixed = await at();
    expect((await patch(id, { title: "Together", model_pref: { model: "m2" } })).statusCode).toBe(200);
    expect(await at()).toBeGreaterThanOrEqual(mixed);
    expect(await at()).toBeGreaterThan(before);
  });

  it("refuses a sub-agent's and a soft-deleted conversation with 404, storing nothing", async () => {
    const child = await conversation("subagent", "child");
    expect((await patch(child, { title: "mine now" })).statusCode).toBe(404);
    expect((await stored(child))?.title).toBe("child");
    const gone = await conversation("chat", "Deleted");
    await db.update(conversations).set({ deletedAt: new Date() }).where(eq(conversations.id, gone));
    expect((await patch(gone, { title: "back" })).statusCode).toBe(404);
    expect((await stored(gone))?.title).toBe("Deleted");
  });

  it("refuses a routine chat with 404, storing nothing: no UI names a routine's chats", async () => {
    // The routine names its own chats after itself; the app offers Rename for
    // chats and agent threads alone. The write keeps to those kinds, so a
    // direct PATCH aimed at a routine row answers exactly as a missing one —
    // and announces nothing.
    const routine = await conversation("routine", "Nightly digest");
    const seen: unknown[] = [];
    const unwatch = watchConversationRenames((e) => {
      if (e.conversation_id === routine) seen.push(e);
    });
    const asOwner = await patch(routine, { title: "renamed by hand" });
    expect(asOwner.statusCode).toBe(404);
    expect(asOwner.payload).toBe((await patch(uuid(), { title: "x" })).payload);
    expect((await stored(routine))?.title).toBe("Nightly digest");
    expect(seen).toHaveLength(0);
    unwatch();
  });

  it("announces a stored rename once, and nothing for a refused or unrelated patch", async () => {
    const id = await conversation("chat");
    const seen: unknown[] = [];
    const unwatch = watchConversationRenames((e) => {
      if (e.conversation_id === id) seen.push(e);
    });
    expect((await patch(id, { title: "Announced" })).statusCode).toBe(200);
    expect(seen).toEqual([{ type: "conversation.renamed", conversation_id: id, title: "Announced" }]);
    await patch(id, { title: "  " });
    await patch(id, { model_pref: { model: "m" } });
    expect(seen).toHaveLength(1);
    unwatch();
  });

  it("says nothing on the per-thread event channel: a rename rides its own", async () => {
    const id = await conversation("chat");
    const seen: unknown[] = [];
    const unwatchEvents = watchConversationEvents(id, (e) => seen.push(e));
    const unwatchRenames = watchConversationRenames((e) => {
      if (e.conversation_id === id) seen.push(e);
    });
    await patch(id, { title: "One channel" });
    expect(seen).toEqual([{ type: "conversation.renamed", conversation_id: id, title: "One channel" }]);
    unwatchEvents();
    unwatchRenames();
  });

  it("accepts a chosen title that reads as the placeholder", async () => {
    // "New conversation" is what an unnamed row carries, and the auto-titler
    // (`titleIfUnnamed`, streams/runs/agentRun.ts) fills one in only while the
    // row is still empty of messages. A person who renames a thread to exactly
    // that string made a choice like any other, so it stores; whether a later
    // send re-titles it is decided by its message count there, not here.
    const id = await conversation("agent", "First message wins");
    expect((await patch(id, { title: "New conversation" })).statusCode).toBe(200);
    expect((await stored(id))?.title).toBe("New conversation");
  });
});

describe("the shared title check, as the route applies it", () => {
  it("refuses with the shared rule's own reason", async () => {
    // The route says what `checkConversationTitle` says, so the words the
    // dialog could have shown before asking are the ones it answers with.
    const id = await conversation("chat", "Held");
    const tooLong = "x".repeat(MAX_CONVERSATION_TITLE_CHARS + 1);
    const res = await patch(id, { title: tooLong });
    expect(res.statusCode).toBe(400);
    const shared = checkConversationTitle(tooLong);
    expect('error' in shared ? shared.error : '').toBe(res.json<{ error: string }>().error);
    expect((await stored(id))?.title).toBe("Held");
  });
});
