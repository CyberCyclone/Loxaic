import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import Fastify from "fastify";
import { db, eq, inArray } from "@loxaic/db";
import { conversations, conversationShares, user, userPrefs } from "@loxaic/db/schema";

/**
 * What one person chose for one chat's permission checks: theirs alone, ahead
 * of their saved setting, and never told to anybody else. Auth stubbed,
 * everything else real.
 */
process.env.MOCK_INFERENCE = "true";
const currentUser = { id: "" };
vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve(currentUser.id),
  authenticateWithSession: () => Promise.resolve({ userId: currentUser.id, sessionId: "test-session" }),
}));
const settings = vi.hoisted(() => ({ model: null as string | null, effort: null as "High" | null }));
vi.mock("../../settings.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../settings.ts")>();
  return {
    ...actual,
    getInferenceSettings: () => ({ ...actual.getInferenceSettings(), permissionCheckModel: settings.model, permissionCheckEffort: settings.effort }),
  };
});
const othersDevice = vi.hoisted(() => ({ ref: "" }));
vi.mock("../../inference/providers.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../inference/providers.ts")>();
  return {
    ...actual,
    isOnOthersDevice: (ref: string, userId: string) =>
      ref === othersDevice.ref ? Promise.resolve(true) : actual.isOnOthersDevice(ref, userId),
  };
});

const { conversationRoutes } = await import("../conversations.ts");
const { chatCheckPick } = await import("../../permissions/reviewer-target.ts");

const MODEL = "llama-3.1-8b-instruct";
const OTHER = "qwen2.5-14b-instruct";
const [owner, editor, viewer, stranger] = ["owner", "editor", "viewer", "stranger"].map((r) => `test-chat-check-${r}-${uuid()}`);
const everyone = [owner, editor, viewer, stranger];
const app = Fastify();
conversationRoutes(app);
let id = "";

const url = (conv = id) => `/v1/conversations/${conv}/permission-check`;
const get = async (who: string) => {
  currentUser.id = who;
  return app.inject({ method: "GET", url: url() });
};
const put = async (who: string, payload: object, conv = id) => {
  currentUser.id = who;
  return app.inject({ method: "PUT", url: url(conv), payload });
};

beforeAll(async () => {
  await app.ready();
  for (const who of everyone) {
    await db.insert(user).values({ id: who, name: "Check", email: `${who}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  }
});

beforeEach(async () => {
  settings.model = null;
  settings.effort = null;
  othersDevice.ref = "";
  await db.delete(userPrefs).where(inArray(userPrefs.userId, everyone));
  const [row] = await db.insert(conversations).values({ ownerId: owner, title: "checks", kind: "agent" }).returning();
  id = row.id;
  await db.insert(conversationShares).values([
    { conversationId: id, userId: editor, role: "editor", createdBy: owner },
    { conversationId: id, userId: viewer, role: "viewer", createdBy: owner },
  ]);
});

afterAll(async () => {
  const rows = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.ownerId, owner));
  await db.delete(conversationShares).where(inArray(conversationShares.conversationId, rows.map((r) => r.id)));
  await db.delete(conversations).where(eq(conversations.ownerId, owner));
  await db.delete(userPrefs).where(inArray(userPrefs.userId, everyone));
  for (const who of everyone) await db.delete(user).where(eq(user.id, who));
  await app.close();
});

describe("a chat's own choice for its permission checks", () => {
  it("is each person's own, and clearing one leaves the other's", async () => {
    expect((await put(owner, { choice: { model: OTHER, effort: "High" } })).statusCode).toBe(200);
    expect((await put(editor, { choice: { model: null, effort: "Low" } })).statusCode).toBe(200);
    expect((await get(owner)).json()).toMatchObject({ choice: { model: OTHER, effort: "High" } });
    expect((await get(editor)).json()).toMatchObject({ choice: { model: null, effort: "Low" } });

    expect((await put(owner, { choice: null })).statusCode).toBe(200);
    expect((await get(owner)).json()).toMatchObject({ choice: null });
    expect(await chatCheckPick(id, editor)).toEqual({ model: null, effort: "Low" });
    // Nothing chosen at all is no choice, not an empty one.
    await put(editor, { choice: { model: null, effort: null } });
    expect((await db.query.conversations.findFirst({ where: eq(conversations.id, id) }))?.permissionCheckChoice).toBeNull();
  });

  it("comes with the setting it stands in front of: this person's, else the server's", async () => {
    settings.model = MODEL;
    settings.effort = "High";
    expect((await get(owner)).json()).toEqual({ choice: null, saved: { model: MODEL, effort: "High" } });
    await db.insert(userPrefs).values({ userId: owner, permissionCheckModel: OTHER });
    // Their model is never given the server's effort for another one.
    expect((await get(owner)).json()).toEqual({ choice: null, saved: { model: OTHER, effort: null } });
  });

  it("is not a viewer's, a stranger's, or a sub-agent's conversation's to have", async () => {
    for (const who of [viewer, stranger]) {
      expect((await get(who)).statusCode).toBe(404);
      expect((await put(who, { choice: { model: OTHER, effort: null } })).statusCode).toBe(404);
    }
    const [child] = await db
      .insert(conversations)
      .values({ ownerId: owner, title: "child", kind: "subagent", parentConversationId: id })
      .returning();
    expect((await put(owner, { choice: { model: OTHER, effort: null } }, child.id)).statusCode).toBe(404);
  });

  it("refuses a model that is not there or is on someone else's device, and an effort that is none", async () => {
    othersDevice.ref = OTHER;
    for (const choice of [
      { model: "gone-provider::a-model", effort: null },
      { model: OTHER, effort: null },
      { model: "default", effort: null },
      { model: 7, effort: null },
      { model: MODEL, effort: "low" },
      "Low",
    ]) {
      expect((await put(owner, { choice })).statusCode).toBe(400);
    }
    expect((await put(owner, {})).statusCode).toBe(400);
    expect((await get(owner)).json()).toMatchObject({ choice: null });
  });

  it("is on no conversation the server sends, and does not move the chat up the list", async () => {
    const updatedAt = async () => (await db.query.conversations.findFirst({ where: eq(conversations.id, id) }))?.updatedAt;
    const before = await updatedAt();
    await put(editor, { choice: { model: OTHER, effort: null } });
    expect(await updatedAt()).toEqual(before);
    currentUser.id = owner;
    const one = await app.inject({ method: "GET", url: `/v1/conversations/${id}` });
    const list = await app.inject({ method: "GET", url: "/v1/conversations" });
    const renamed = await app.inject({ method: "PATCH", url: `/v1/conversations/${id}`, payload: { progress_review_off: false } });
    for (const res of [one, list, renamed]) {
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(id);
      expect(res.body).not.toContain("permissionCheckChoice");
      expect(res.body).not.toContain(OTHER);
    }
  });
});
