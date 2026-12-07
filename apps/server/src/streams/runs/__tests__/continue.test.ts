import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { asc, db, eq } from "@loxaic/db";
import { conversations, messages, usageRecords, user } from "@loxaic/db/schema";
import { isNudgeText, isServerNote, RUN_CONTINUE_NUDGE, type ContentBlock } from "@loxaic/types";
import { getStreamBroker, initStreamBroker } from "../../index.ts";
import { claimConversation, ConversationBusyError, getRunByConversation, unregisterRun } from "../../registry.ts";
import { continueChatRun, retryChatRun, startChatRun } from "../chatRun.ts";
import { continueAgentRun } from "../agentRun.ts";
import { loadHistory } from "../engine.ts";
import { CANNOT_FIT, ContinueError, writeContinueNote } from "../../../conversations/continue.ts";
import { NotFoundError } from "../../authz.ts";
import { beginSendFor } from "../../../ws/send-outcomes.ts";

/**
 * Continue picks up a reply that failed where it stopped: every step the run
 * finished stays, a note goes after the failed reply, and a new run answers
 * the note. The opposite of retry, which removes the reply.
 */
process.env.MOCK_INFERENCE = "true";

const MODEL = "llama-3.1-8b-instruct";

describe("continuing a failed reply", () => {
  const userId = `test-continue-${uuid()}`;
  const convIds: string[] = [];

  beforeAll(async () => {
    process.env.DELETED_CHAT_RETENTION_ENABLED = "false";
    await initStreamBroker();
    await db.insert(user).values({
      id: userId,
      name: "Test Continue",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterAll(async () => {
    delete process.env.DELETED_CHAT_RETENTION_ENABLED;
    for (const id of convIds) {
      await db.delete(messages).where(eq(messages.conversationId, id));
      await db.delete(conversations).where(eq(conversations.id, id));
    }
    await db.delete(usageRecords).where(eq(usageRecords.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
  });

  async function waitForRun(convId: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (getRunByConversation(convId)) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the run to end");
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  const rowsOf = (convId: string) =>
    db.select().from(messages).where(eq(messages.conversationId, convId)).orderBy(asc(messages.lamport), asc(messages.createdAt));

  /**
   * A chat whose run finished one tool step and then failed: the typed
   * message, the step's call and result (complete), and the failed reply —
   * what a lost connection to the model leaves behind.
   */
  async function failedMidRun(kind: "chat" | "agent" = "chat") {
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "mid-run", kind }).returning();
    convIds.push(conv.id);
    const base = Date.now() - 60_000;
    const ids = { typed: uuid(), call: uuid(), result: uuid(), failed: uuid() };
    const callId = `call_${uuid().slice(0, 8)}`;
    const row = (id: string, at: number, authorType: "user" | "assistant" | "tool", content: ContentBlock[], status: "complete" | "error" = "complete") => ({
      id,
      conversationId: conv.id,
      authorType,
      authorUserId: authorType === "user" ? userId : null,
      origin: "server" as const,
      lamport: base + at,
      content,
      status,
      ...(status === "error" ? { error: "Could not reach the model server." } : {}),
      createdAt: new Date(base + at),
    });
    await db.insert(messages).values([
      // Words no mock tool trigger matches (provider.ts), so a run that
      // answers this message calls no tool: a tool would start a sandbox.
      row(ids.typed, 0, "user", [{ kind: "text", text: "how long is a day on mars" }]),
      row(ids.call, 1, "assistant", [{ kind: "text", text: "Looking." }, { kind: "tool_call", call_id: callId, tool: "todo_write", args: { todos: [] } }]),
      row(ids.result, 2, "tool", [{ kind: "tool_result", call_id: callId, output: "ok", ok: true }]),
      row(ids.failed, 3, "assistant", [{ kind: "text", text: "Now I will" }], "error"),
    ]);
    return { convId: conv.id, ids, callId };
  }

  it("keeps every finished step and answers a note written after the failed reply", async () => {
    const { convId, ids, callId } = await failedMidRun();

    const started = await continueChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);

    const rows = await rowsOf(convId);
    // Nothing the failed run wrote is gone, the failed reply included.
    expect(rows.slice(0, 4).map((r) => r.id)).toEqual([ids.typed, ids.call, ids.result, ids.failed]);
    const note = rows[4];
    expect(note.id).toBe(started.userMessageId);
    expect(note.authorType).toBe("user");
    expect(note.authorUserId).toBeNull();
    expect(note.parentId).toBe(ids.failed);
    expect(note.content).toEqual([{ kind: "text", text: RUN_CONTINUE_NUDGE }]);
    expect(isServerNote(RUN_CONTINUE_NUDGE, null)).toBe(true);
    // Said live too, so a watching client draws it as a notice at once.
    const events = (await getStreamBroker().readFrom(started.streamId, 0)).map((r) => r.event);
    expect(events).toContainEqual(expect.objectContaining({ kind: "message.start", message_id: note.id, author_user_id: null }));
    // The new run's reply comes after it, and finished.
    expect(rows.at(-1)?.authorType).toBe("assistant");
    expect(rows.at(-1)?.status).toBe("complete");
    expect(rows.length).toBe(6);

    // What the model is shown: the step it finished, then the note — never
    // the failed reply's partial text.
    const history = await loadHistory(convId);
    const shown = history.messages.map((m) => ({ role: m.role, content: m.content }));
    expect(shown.some((m) => m.role === "tool")).toBe(true);
    expect(JSON.stringify(history.messages)).toContain(callId);
    expect(JSON.stringify(history.messages)).not.toContain("Now I will");
    const noteAt = shown.findIndex((m) => m.role === "user" && m.content === RUN_CONTINUE_NUDGE);
    expect(noteAt).toBeGreaterThan(shown.findIndex((m) => m.role === "tool"));
  });

  it("carries on the typed message's turn, past an earlier continue's note", async () => {
    const { convId, ids } = await failedMidRun();
    await continueChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    // That continue failed too: a failed reply after its answer.
    await db.insert(messages).values({
      id: uuid(),
      conversationId: convId,
      authorType: "assistant",
      origin: "server",
      lamport: Date.now() + 10_000,
      content: [] as ContentBlock[],
      status: "error",
      error: "Could not reach the model server.",
      createdAt: new Date(),
    });
    const claim = { streamId: uuid(), conversationId: convId, userId, abort: new AbortController(), approvals: new Map() };
    claimConversation(claim);
    try {
      const point = await writeContinueNote(convId);
      expect(point.turnMessageId).toBe(ids.typed);
    } finally {
      unregisterRun(claim.streamId);
    }
  });

  it("is refused unless the newest message is a failed reply, giving the claim back", async () => {
    const started = await startChatRun({ userId, content: "hello", model: MODEL });
    convIds.push(started.conversationId);
    await waitForRun(started.conversationId);
    // A reply that finished has nothing to pick up.
    await expect(continueChatRun({ userId, conversationId: started.conversationId, model: MODEL })).rejects.toBeInstanceOf(ContinueError);
    expect(getRunByConversation(started.conversationId)).toBeUndefined();
    expect(await rowsOf(started.conversationId)).toHaveLength(2);

    // Nor does a message that has no answer yet: that is a retry's.
    const [empty] = await db.insert(conversations).values({ ownerId: userId, title: "empty" }).returning();
    convIds.push(empty.id);
    await expect(continueChatRun({ userId, conversationId: empty.id, model: MODEL })).rejects.toBeInstanceOf(ContinueError);

    // A stopped reply was someone's choice.
    const { convId, ids } = await failedMidRun();
    await db.update(messages).set({ status: "cancelled", error: null }).where(eq(messages.id, ids.failed));
    await expect(continueChatRun({ userId, conversationId: convId, model: MODEL })).rejects.toBeInstanceOf(ContinueError);
    expect(await rowsOf(convId)).toHaveLength(4);
  });

  it("is refused while a run holds the conversation, and on the wrong surface", async () => {
    const { convId } = await failedMidRun();
    const busy = { streamId: uuid(), conversationId: convId, userId, abort: new AbortController(), approvals: new Map() };
    claimConversation(busy);
    try {
      await expect(continueChatRun({ userId, conversationId: convId, model: MODEL })).rejects.toBeInstanceOf(ConversationBusyError);
    } finally {
      unregisterRun(busy.streamId);
    }
    expect(await rowsOf(convId)).toHaveLength(4);
    await expect(continueAgentRun({ userId, conversationId: convId, model: MODEL, mode: "manual" })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("leaves Retry answering the typed message, which removes the note too", async () => {
    const { convId, ids } = await failedMidRun();
    await continueChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    expect(isNudgeText(RUN_CONTINUE_NUDGE)).toBe(true);

    const retried = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    expect(retried.userMessageId).toBe(ids.typed);
    await waitForRun(convId);
    const rows = await rowsOf(convId);
    // Only the new reply follows it: the old steps, the failed reply and the
    // continue's note and answer all went.
    expect(rows.map((r) => r.authorType)).toEqual(["user", "assistant"]);
    expect(rows[0].id).toBe(ids.typed);
    expect(rows[1].status).toBe("complete");
  });

  it("finds the typed message past more notes than any one read holds, for Continue and for Retry", async () => {
    const { convId, ids } = await failedMidRun();
    // 60 failed continues: a note and a failed reply each, newest last.
    const at = Date.now();
    await db.insert(messages).values(
      Array.from({ length: 60 }, (_, i) => [
        {
          id: uuid(),
          conversationId: convId,
          authorType: "user" as const,
          authorUserId: null,
          origin: "server" as const,
          lamport: at + i * 2,
          content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] as ContentBlock[],
          status: "complete" as const,
          createdAt: new Date(at + i * 2),
        },
        {
          id: uuid(),
          conversationId: convId,
          authorType: "assistant" as const,
          origin: "server" as const,
          lamport: at + i * 2 + 1,
          content: [] as ContentBlock[],
          status: "error" as const,
          error: "Could not reach the model server.",
          createdAt: new Date(at + i * 2 + 1),
        },
      ]).flat(),
    );
    const claim = { streamId: uuid(), conversationId: convId, userId, abort: new AbortController(), approvals: new Map() };
    claimConversation(claim);
    try {
      expect((await writeContinueNote(convId)).turnMessageId).toBe(ids.typed);
    } finally {
      unregisterRun(claim.streamId);
    }
    const retried = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    expect(retried.userMessageId).toBe(ids.typed);
    await waitForRun(convId);
  });

  it("treats the note's words typed by a person as their message", async () => {
    expect(isServerNote(RUN_CONTINUE_NUDGE, userId)).toBe(false);
    const { convId, ids } = await failedMidRun();
    // The person typed the sentence after the failed reply, and it was answered.
    const typed = uuid();
    await db.insert(messages).values({
      id: typed,
      conversationId: convId,
      authorType: "user",
      authorUserId: userId,
      origin: "server",
      lamport: Date.now(),
      content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] as ContentBlock[],
      status: "complete",
      createdAt: new Date(),
    });
    const retried = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    expect(retried.userMessageId).toBe(typed);
    expect(retried.userMessageId).not.toBe(ids.typed);
    await waitForRun(convId);
  });

  it("is refused under a reply that could not fit, which would only fail the same way", async () => {
    for (const code of ["context_cannot_fit", "context_overflow"]) {
      const { convId, ids } = await failedMidRun();
      await db.update(messages).set({ errorCode: code }).where(eq(messages.id, ids.failed));
      await expect(continueChatRun({ userId, conversationId: convId, model: MODEL })).rejects.toThrow(CANNOT_FIT);
      expect(await rowsOf(convId)).toHaveLength(4);
      expect(getRunByConversation(convId)).toBeUndefined();
    }
  });

  it("leaves the agent thread's mode alone when there is nothing to continue", async () => {
    const { convId, ids } = await failedMidRun("agent");
    await db.update(messages).set({ status: "cancelled", error: null }).where(eq(messages.id, ids.failed));
    await expect(continueAgentRun({ userId, conversationId: convId, model: MODEL, mode: "auto" })).rejects.toBeInstanceOf(ContinueError);
    const [conv] = await db.select({ mode: conversations.permissionMode }).from(conversations).where(eq(conversations.id, convId));
    expect(conv.mode).toBeNull();
  });

  it("is remembered like a send, so a replaced socket can ask what became of it", () => {
    expect(beginSendFor(userId, { type: "chat.continue", client_ref: "c1" } as never, "chat")).toBeDefined();
    expect(beginSendFor(userId, { type: "agent.continue", client_ref: "c2" } as never, "agent")).toBeDefined();
    expect(beginSendFor(userId, { type: "agent.continue", client_ref: "c3" } as never, "chat")).toBeUndefined();
  });
});
