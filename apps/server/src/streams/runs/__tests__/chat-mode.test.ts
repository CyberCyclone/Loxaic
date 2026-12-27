import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { v4 as uuid } from "uuid";
import { db, eq, inArray } from "@loxaic/db";
import { conversationShares, conversations, messages, sandboxes, usageRecords, user } from "@loxaic/db/schema";
import type { ContentBlock, StreamEventKind, ToolPermission } from "@loxaic/types";

process.env.MOCK_INFERENCE = "true";

const { initStreamBroker, getStreamBroker } = await import("../../index.ts");
const { getRun, getRunByConversation } = await import("../../registry.ts");
const { startChatRun, retryChatRun } = await import("../chatRun.ts");
const { changeRunMode } = await import("../../../ws/run-actions.ts");
const { __resetMockScenariosForTest } = await import("../../../inference/mock-scenarios.ts");
const { destroyConversationSandboxes } = await import("../../../agent/sandbox-manager.ts");

/**
 * A chat has the agent's Manual and Auto, through the same engine: a send
 * names its mode (Manual when it names none, as an older client's does), the
 * run's sender can switch a run going, and the owner's choice is the chat's.
 * In a host-mode sandbox, which contains nothing, so Auto is exactly where
 * the permission check decides a command.
 */
const MODEL = "llama-3.1-8b-instruct";
type ToolResultBlock = Extract<ContentBlock, { kind: "tool_result" }> & { permission?: ToolPermission };

const ownerId = `test-chatmode-owner-${uuid()}`;
const editorId = `test-chatmode-editor-${uuid()}`;
const convIds: string[] = [];
let dir = "";

beforeAll(async () => {
  await initStreamBroker();
  dir = mkdtempSync(path.join(tmpdir(), "loxaic-chat-mode-"));
  for (const id of [ownerId, editorId]) {
    await db.insert(user).values({
      id,
      name: "Chat mode test",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
});

beforeEach(() => {
  process.env.SANDBOX_MODE = "host";
  process.env.SANDBOX_HOST_ROOT = path.join(dir, "sandboxes");
});

afterEach(async () => {
  for (const id of convIds) await destroyConversationSandboxes(id).catch(() => undefined);
});

afterAll(async () => {
  Reflect.deleteProperty(process.env, "MOCK_SCENARIOS_FILE");
  Reflect.deleteProperty(process.env, "SANDBOX_MODE");
  Reflect.deleteProperty(process.env, "SANDBOX_HOST_ROOT");
  __resetMockScenariosForTest();
  if (convIds.length) {
    // A permission check of one of their calls has a conversation of its own.
    const checks = await db.query.conversations.findMany({ where: inArray(conversations.parentConversationId, convIds) });
    convIds.unshift(...checks.map((c) => c.id));
    await db.delete(messages).where(inArray(messages.conversationId, convIds));
    await db.delete(usageRecords).where(inArray(usageRecords.conversationId, convIds));
    await db.delete(conversationShares).where(inArray(conversationShares.conversationId, convIds));
    await db.delete(conversations).where(inArray(conversations.id, convIds));
  }
  await db.delete(sandboxes).where(inArray(sandboxes.ownerId, [ownerId, editorId]));
  for (const id of [ownerId, editorId]) {
    await db.delete(usageRecords).where(eq(usageRecords.userId, id));
    await db.delete(user).where(eq(user.id, id));
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A scenario whose one step is a command that is not read-only. */
function useWrite(): string {
  const match = `chatmode-${uuid().slice(0, 8)}`;
  const file = path.join(dir, `${uuid()}.json`);
  writeFileSync(
    file,
    JSON.stringify([{ match, steps: [{ tool: "bash", args: { command: `touch ${match}.txt` } }], finalText: "[Mock] Scenario done." }]),
  );
  process.env.MOCK_SCENARIOS_FILE = file;
  __resetMockScenariosForTest();
  return match;
}

async function waitFor<T>(label: string, fn: () => T | null | Promise<T | null>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function ended(convId: string): Promise<void> {
  await waitFor("the run to end", () => (getRunByConversation(convId) ? null : true));
}

async function results(convId: string): Promise<ToolResultBlock[]> {
  const rows = await db.query.messages.findMany({
    where: eq(messages.conversationId, convId),
    orderBy: (m, { asc }) => [asc(m.lamport), asc(m.createdAt)],
  });
  return rows.flatMap((r) => r.content as ContentBlock[]).filter((b): b is ToolResultBlock => b.kind === "tool_result");
}

async function events(streamId: string): Promise<StreamEventKind[]> {
  return (await getStreamBroker().readFrom(streamId, 0)).map((r) => r.event);
}

async function storedMode(convId: string): Promise<string | null | undefined> {
  return (await db.query.conversations.findFirst({ where: eq(conversations.id, convId) }))?.permissionMode;
}

describe("a chat's mode", () => {
  it("runs a command in Auto through the permission check, asking nobody, and remembers Auto as the chat's", async () => {
    const match = useWrite();
    const { streamId, conversationId } = await startChatRun({ userId: ownerId, content: `please ${match}`, model: MODEL, mode: "auto" });
    convIds.push(conversationId);
    expect(getRun(streamId)?.mode).toBe("auto");
    await ended(conversationId);

    const log = await events(streamId);
    expect(log.find((e) => e.kind === "run.mode")).toEqual({ kind: "run.mode", mode: "auto" });
    expect(log.some((e) => e.kind === "approval.request")).toBe(false);
    expect((await results(conversationId)).at(-1)).toMatchObject({ ok: true, permission: { by: "classifier" } });
    expect(await storedMode(conversationId)).toBe("auto");
  }, 30_000);

  it("is Manual for a send that names no mode, as an older client's: the command asks", async () => {
    const match = useWrite();
    const { streamId, conversationId } = await startChatRun({ userId: ownerId, content: `please ${match}`, model: MODEL });
    convIds.push(conversationId);
    expect(getRun(streamId)?.mode).toBe("manual");
    const answer = await waitFor("the approval", () => getRun(streamId)?.approvals.values().next().value ?? null);
    answer(false, { userId: ownerId, always: false });
    await ended(conversationId);
    expect(await storedMode(conversationId)).toBe("manual");
  }, 30_000);

  it("switches a waiting chat run to Auto from its sender, which sends the command to the check", async () => {
    const match = useWrite();
    const { streamId, conversationId } = await startChatRun({ userId: ownerId, content: `please ${match}`, model: MODEL, mode: "manual" });
    convIds.push(conversationId);
    await waitFor("the approval", () => (getRun(streamId)?.approvals.size ? true : null));

    // Planning is the agent's: a chat never goes there.
    await changeRunMode(ownerId, conversationId, "planning");
    expect(getRun(streamId)?.mode).toBe("manual");

    await changeRunMode(ownerId, conversationId, "auto");
    await ended(conversationId);
    expect((await results(conversationId)).at(-1)).toMatchObject({ ok: true, permission: { by: "classifier" } });
    expect(await storedMode(conversationId)).toBe("auto");
  }, 30_000);

  it("lets only the run's sender switch it, and keeps an editor's send off the chat's mode", async () => {
    const [conv] = await db.insert(conversations).values({ ownerId, title: "shared chat", kind: "chat" }).returning();
    convIds.push(conv.id);
    await db.insert(conversationShares).values({ conversationId: conv.id, userId: editorId, role: "editor", createdBy: ownerId });

    // The editor sends in Auto: their run is Auto, the chat's mode is not.
    const match = useWrite();
    const { streamId } = await startChatRun({ userId: editorId, content: `please ${match}`, model: MODEL, mode: "auto", conversationId: conv.id });
    expect(getRun(streamId)?.mode).toBe("auto");
    await ended(conv.id);
    expect(await storedMode(conv.id)).toBeNull();

    // The owner's run, in Manual: the editor's switch reaches nothing.
    const again = useWrite();
    const owned = await startChatRun({ userId: ownerId, content: `please ${again}`, model: MODEL, mode: "manual", conversationId: conv.id });
    await waitFor("the approval", () => (getRun(owned.streamId)?.approvals.size ? true : null));
    await changeRunMode(editorId, conv.id, "auto");
    expect(getRun(owned.streamId)?.mode).toBe("manual");
    getRun(owned.streamId)?.approvals.values().next().value?.(false, { userId: ownerId, always: false });
    await ended(conv.id);
    expect(await storedMode(conv.id)).toBe("manual");
  }, 40_000);

  it("retries in the mode the retry names, and remembers it", async () => {
    const match = useWrite();
    const first = await startChatRun({ userId: ownerId, content: `please ${match}`, model: MODEL, mode: "auto" });
    convIds.push(first.conversationId);
    await ended(first.conversationId);
    expect(await storedMode(first.conversationId)).toBe("auto");
    // The finished command is kept (a retry redoes only what did not finish),
    // so nothing is asked: what is said is the run's mode.
    const retried = await retryChatRun({ userId: ownerId, conversationId: first.conversationId, model: MODEL, mode: "manual" });
    expect(getRun(retried.streamId)?.mode).toBe("manual");
    await ended(first.conversationId);
    expect((await events(retried.streamId)).find((e) => e.kind === "run.mode")).toEqual({ kind: "run.mode", mode: "manual" });
    expect(await storedMode(first.conversationId)).toBe("manual");
  }, 40_000);
});
