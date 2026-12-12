import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { asc, db, eq } from "@loxaic/db";
import { conversations, messages, usageRecords, user } from "@loxaic/db/schema";
import { isServerNote, RUN_ANSWER_AGAIN_NUDGE, RUN_CONTINUE_NUDGE, type ContentBlock } from "@loxaic/types";
import { getStreamBroker, initStreamBroker } from "../../index.ts";
import { claimConversation, ConversationBusyError, getRunByConversation, unregisterRun } from "../../registry.ts";
import { retryChatRun } from "../chatRun.ts";
import { retryAgentRun } from "../agentRun.ts";
import { loadHistory } from "../engine.ts";
import { RETRY_CANNOT_FIT, RETRY_KEEPS_FILES, RewindError, retryPlan, retryPoint, type TurnTail } from "../../../conversations/rewind.ts";
import { withoutRemovedMessages } from "../../removed-messages.ts";
import { NotFoundError } from "../../authz.ts";
import { beginSendFor } from "../../../ws/send-outcomes.ts";

/**
 * Retry redoes the newest reply's last step and never removes a step its run
 * finished. A reply that failed two hours into a run (its machine dropped)
 * keeps those two hours: only the failed step goes, a note follows the kept
 * steps, and a new run carries on from them. Before any step finished there
 * is nothing to keep, and the message is answered again.
 */
process.env.MOCK_INFERENCE = "true";

const MODEL = "llama-3.1-8b-instruct";

type Ending = "failed" | "stopped" | "streaming" | "answered" | "between";

describe("retrying a reply whose run finished steps", () => {
  const userId = `test-retry-step-${uuid()}`;
  const convIds: string[] = [];

  beforeAll(async () => {
    process.env.DELETED_CHAT_RETENTION_ENABLED = "false";
    await initStreamBroker();
    await db.insert(user).values({
      id: userId,
      name: "Test Retry Step",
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
   * The typed message, two finished steps (a call and its result each), and
   * then how the run ended: a reply that failed (the machine dropped), was
   * stopped, was left streaming, or answered — or nothing, between steps.
   */
  async function turn(ending: Ending, kind: "chat" | "agent" = "chat") {
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "steps", kind }).returning();
    convIds.push(conv.id);
    const base = Date.now() - 60_000;
    const ids = { typed: uuid(), call1: uuid(), result1: uuid(), call2: uuid(), result2: uuid(), last: uuid() };
    const callIds = [`call_${uuid().slice(0, 8)}`, `call_${uuid().slice(0, 8)}`];
    const row = (id: string, at: number, authorType: "user" | "assistant" | "tool", content: ContentBlock[], status: "complete" | "error" | "cancelled" | "streaming" = "complete") => ({
      id,
      conversationId: conv.id,
      authorType,
      authorUserId: authorType === "user" ? userId : null,
      origin: "server" as const,
      lamport: base + at,
      content,
      status,
      ...(status === "error" ? { error: "\"Desktop\" is not connected right now." } : {}),
      createdAt: new Date(base + at),
    });
    const call = (id: string, at: number, callId: string) =>
      row(id, at, "assistant", [{ kind: "text", text: "Working." }, { kind: "tool_call", call_id: callId, tool: "todo_write", args: { todos: [] } }]);
    const result = (id: string, at: number, callId: string) => row(id, at, "tool", [{ kind: "tool_result", call_id: callId, output: "ok", ok: true }]);
    await db.insert(messages).values([
      // Words no mock tool trigger matches (provider.ts), so the new run
      // calls no tool: a tool would start a sandbox.
      row(ids.typed, 0, "user", [{ kind: "text", text: "how long is a day on mars" }]),
      call(ids.call1, 1, callIds[0]),
      result(ids.result1, 2, callIds[0]),
      call(ids.call2, 3, callIds[1]),
      result(ids.result2, 4, callIds[1]),
      ...(ending === "between"
        ? []
        : [
            row(
              ids.last,
              5,
              "assistant",
              [{ kind: "text", text: ending === "answered" ? "The old answer." : "Now I will" }],
              ({ failed: "error", stopped: "cancelled", streaming: "streaming", answered: "complete" } as const)[ending],
            ),
          ]),
    ]);
    return { convId: conv.id, ids, callIds };
  }

  const kept = (ids: Awaited<ReturnType<typeof turn>>["ids"]) => [ids.typed, ids.call1, ids.result1, ids.call2, ids.result2];

  for (const ending of ["failed", "stopped", "streaming"] as const) {
    it(`keeps every finished step of a reply that ${ending === "streaming" ? "was left streaming" : ending}, and redoes only the step that broke`, async () => {
      const { convId, ids, callIds } = await turn(ending);
      const before = await loadHistory(convId);

      const started = await retryChatRun({ userId, conversationId: convId, model: MODEL });
      await waitForRun(convId);

      const rows = await rowsOf(convId);
      // The steps are all there, the broken one is gone, and nothing else.
      expect(rows.slice(0, 5).map((r) => r.id)).toEqual(kept(ids));
      expect(rows.some((r) => r.id === ids.last)).toBe(false);
      const note = rows[5];
      expect(note.id).toBe(started.userMessageId);
      expect(note).toMatchObject({ authorType: "user", authorUserId: null, parentId: ids.result2 });
      expect(note.content).toEqual([{ kind: "text", text: RUN_CONTINUE_NUDGE }]);
      // The new run's reply follows it, finished.
      expect(rows).toHaveLength(7);
      expect(rows[6]).toMatchObject({ authorType: "assistant", status: "complete" });
      // Nothing was asked to be put back, and nothing was.
      expect(started.restoredFiles).toBeNull();

      // The model is shown what it was shown before, then the note: the
      // backend's prompt cache still holds all of it.
      const after = await loadHistory(convId);
      expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
      expect(JSON.stringify(after.messages)).toContain(callIds[1]);
      expect(JSON.stringify(after.messages)).not.toContain("Now I will");
      expect(after.messages[before.messages.length]).toMatchObject({ role: "user", content: RUN_CONTINUE_NUDGE });
      // Said live too, so a watching client draws the note as a notice.
      const events = (await getStreamBroker().readFrom(started.streamId, 0)).map((r) => r.event);
      expect(events).toContainEqual(expect.objectContaining({ kind: "message.start", message_id: note.id, author_user_id: null }));
    });
  }

  it("redoes only the final answer of a reply that finished", async () => {
    const { convId, ids } = await turn("answered");
    const started = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    const rows = await rowsOf(convId);
    expect(rows.slice(0, 5).map((r) => r.id)).toEqual(kept(ids));
    expect(rows.some((r) => r.id === ids.last)).toBe(false);
    expect(rows[5]).toMatchObject({ id: started.userMessageId, authorUserId: null, content: [{ kind: "text", text: RUN_ANSWER_AGAIN_NUDGE }] });
    expect(rows[6]).toMatchObject({ authorType: "assistant", status: "complete" });
    expect(JSON.stringify((await loadHistory(convId)).messages)).not.toContain("The old answer.");
  });

  it("removes nothing when the run ended between steps, and carries on after them", async () => {
    const { convId, ids } = await turn("between");
    const started = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    const rows = await rowsOf(convId);
    expect(rows.slice(0, 5).map((r) => r.id)).toEqual(kept(ids));
    expect(rows[5]).toMatchObject({ id: started.userMessageId, parentId: ids.result2, content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] });
  });

  it("answers a note no run answered rather than writing a second", async () => {
    const { convId, ids } = await turn("between");
    const note = uuid();
    await db.insert(messages).values({
      id: note,
      conversationId: convId,
      parentId: ids.result2,
      authorType: "user",
      authorUserId: null,
      origin: "server",
      lamport: Date.now(),
      content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] as ContentBlock[],
      status: "complete",
      createdAt: new Date(),
    });
    const started = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    expect(started.userMessageId).toBe(note);
    await waitForRun(convId);
    const notes = (await rowsOf(convId)).filter((r) => r.authorType === "user" && r.authorUserId === null);
    expect(notes.map((r) => r.id)).toEqual([note]);
  });

  it("carries on the typed message's turn after a second failure, past the first retry's note", async () => {
    const { convId, ids } = await turn("failed");
    await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    // That run failed too.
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
      const point = await retryPoint(convId);
      expect(point.turnMessageId).toBe(ids.typed);
      expect(point.row.text).toBe(RUN_CONTINUE_NUDGE);
    } finally {
      unregisterRun(claim.streamId);
    }
  });

  it("answers the message again while no step has finished, as before", async () => {
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "no steps" }).returning();
    convIds.push(conv.id);
    const typed = uuid();
    const failed = uuid();
    const at = Date.now() - 10_000;
    await db.insert(messages).values([
      { id: typed, conversationId: conv.id, authorType: "user", authorUserId: userId, origin: "server", lamport: at, content: [{ kind: "text", text: "how long is a day on mars" }] as ContentBlock[], status: "complete", createdAt: new Date(at) },
      // A step that was cut off: its call never ran, so it is no finished step.
      { id: failed, conversationId: conv.id, authorType: "assistant", origin: "server", lamport: at + 1, content: [{ kind: "tool_call", call_id: "c1", tool: "todo_write", args: {} }] as ContentBlock[], status: "error", error: "lost", createdAt: new Date(at + 1) },
    ]);
    const started = await retryChatRun({ userId, conversationId: conv.id, model: MODEL });
    expect(started.userMessageId).toBe(typed);
    await waitForRun(conv.id);
    const rows = await rowsOf(conv.id);
    expect(rows.map((r) => r.authorType)).toEqual(["user", "assistant"]);
    expect(rows[0].id).toBe(typed);
    expect(rows[1].id).not.toBe(failed);
  });

  it("is the same on the agent surface", async () => {
    const { convId, ids } = await turn("failed", "agent");
    const started = await retryAgentRun({ userId, conversationId: convId, model: MODEL, mode: "manual" });
    await waitForRun(convId);
    const rows = await rowsOf(convId);
    expect(rows.slice(0, 5).map((r) => r.id)).toEqual(kept(ids));
    expect(rows[5]).toMatchObject({ id: started.userMessageId, authorUserId: null, content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] });
  });

  it("is refused while a run holds the conversation, and on the wrong surface, removing nothing", async () => {
    const { convId } = await turn("failed");
    const busy = { streamId: uuid(), conversationId: convId, userId, abort: new AbortController(), approvals: new Map() };
    claimConversation(busy);
    try {
      await expect(retryChatRun({ userId, conversationId: convId, model: MODEL })).rejects.toBeInstanceOf(ConversationBusyError);
    } finally {
      unregisterRun(busy.streamId);
    }
    expect(await rowsOf(convId)).toHaveLength(6);
    await expect(retryAgentRun({ userId, conversationId: convId, model: MODEL, mode: "manual" })).rejects.toBeInstanceOf(NotFoundError);
    expect(await rowsOf(convId)).toHaveLength(6);
  });

  it("finds the typed message past more notes than one read holds", async () => {
    const { convId, ids } = await turn("between");
    // 60 failed retries: a note and a failed reply each, newest last.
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
      expect((await retryPoint(convId)).turnMessageId).toBe(ids.typed);
    } finally {
      unregisterRun(claim.streamId);
    }
  });

  it("treats a note's words typed by a person as their message", async () => {
    expect(isServerNote(RUN_CONTINUE_NUDGE, userId)).toBe(false);
    expect(isServerNote(RUN_ANSWER_AGAIN_NUDGE, userId)).toBe(false);
    expect(isServerNote(RUN_ANSWER_AGAIN_NUDGE, null)).toBe(true);
    const { convId } = await turn("answered");
    // The person typed the sentence after the reply, and it was answered.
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
    await waitForRun(convId);
  });

  it("answers the note again when a retried answer is retried, rather than stacking a second", async () => {
    const { convId, ids } = await turn("answered");
    const first = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    const second = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    // The same note answered again: never two notes in a row in the prompt.
    expect(second.userMessageId).toBe(first.userMessageId);
    const rows = await rowsOf(convId);
    expect(rows.slice(0, 5).map((r) => r.id)).toEqual(kept(ids));
    expect(rows.slice(5).map((r) => [r.authorType, r.authorUserId])).toEqual([["user", null], ["assistant", null]]);
  });

  it("is refused, changing nothing, under a reply too long for the model, which the kept steps would fail again", async () => {
    for (const code of ["context_cannot_fit", "context_overflow"]) {
      const { convId, ids } = await turn("failed");
      await db.update(messages).set({ errorCode: code }).where(eq(messages.id, ids.last));
      const before = await rowsOf(convId);
      await expect(retryChatRun({ userId, conversationId: convId, model: MODEL })).rejects.toThrow(RETRY_CANNOT_FIT);
      expect((await rowsOf(convId)).map((r) => r.id)).toEqual(before.map((r) => r.id));
      expect(getRunByConversation(convId)).toBeUndefined();
    }
  });

  it("refuses an older client's 'put files back' once a step has finished, changing nothing", async () => {
    const { convId } = await turn("failed", "agent");
    const before = await rowsOf(convId);
    const refused = retryAgentRun({ userId, conversationId: convId, model: MODEL, mode: "auto", restoreFiles: true });
    await expect(refused).rejects.toBeInstanceOf(RewindError);
    await expect(refused).rejects.toThrow(RETRY_KEEPS_FILES);
    expect((await rowsOf(convId)).map((r) => r.id)).toEqual(before.map((r) => r.id));
    // Nor is the mode it was sent in recorded: a refused retry changes nothing.
    const [conv] = await db.select({ mode: conversations.permissionMode }).from(conversations).where(eq(conversations.id, convId));
    expect(conv.mode).toBeNull();
  });

  it("redoes a step whose tool calls never returned, and counts no step finished before a result is stored", async () => {
    // The run died while its last step's tool ran: the call's row is complete,
    // and no result follows it.
    const { convId, ids } = await turn("between");
    const hung = uuid();
    await db.insert(messages).values({
      id: hung,
      conversationId: convId,
      authorType: "assistant",
      origin: "server",
      lamport: Date.now(),
      content: [{ kind: "tool_call", call_id: "hung", tool: "todo_write", args: { todos: [] } }] as ContentBlock[],
      status: "complete",
      createdAt: new Date(),
    });
    const started = await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    const rows = await rowsOf(convId);
    expect(rows.slice(0, 5).map((r) => r.id)).toEqual(kept(ids));
    expect(rows.some((r) => r.id === hung)).toBe(false);
    expect(rows[5]).toMatchObject({ id: started.userMessageId, parentId: ids.result2, content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] });

    // The same call as the turn's only step: nothing finished, so the message
    // is answered again.
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "hung first step" }).returning();
    convIds.push(conv.id);
    const typed = uuid();
    const at = Date.now() - 10_000;
    await db.insert(messages).values([
      { id: typed, conversationId: conv.id, authorType: "user", authorUserId: userId, origin: "server", lamport: at, content: [{ kind: "text", text: "how long is a day on mars" }] as ContentBlock[], status: "complete", createdAt: new Date(at) },
      { id: uuid(), conversationId: conv.id, authorType: "assistant", origin: "server", lamport: at + 1, content: [{ kind: "tool_call", call_id: "h1", tool: "todo_write", args: {} }] as ContentBlock[], status: "complete", createdAt: new Date(at + 1) },
    ]);
    expect((await retryChatRun({ userId, conversationId: conv.id, model: MODEL })).userMessageId).toBe(typed);
    await waitForRun(conv.id);
  });

  it("leaves out of a finished run's snapshot the reply a retry removed", async () => {
    const { convId, ids } = await turn("failed");
    const snapshot = {
      messages: [ids.call2, ids.last].map((id) => ({ message_id: id, author_type: "assistant", status: "complete", text: "" })),
    } as unknown as Parameters<typeof withoutRemovedMessages>[0];
    expect((await withoutRemovedMessages(snapshot)).messages.map((m) => m.message_id)).toEqual([ids.call2, ids.last]);
    await retryChatRun({ userId, conversationId: convId, model: MODEL });
    await waitForRun(convId);
    expect((await withoutRemovedMessages(snapshot)).messages.map((m) => m.message_id)).toEqual([ids.call2]);
  });

  it("is remembered like a send, the older clients' continue included", () => {
    expect(beginSendFor(userId, { type: "chat.retry", client_ref: "r1" } as never, "chat")).toBeDefined();
    expect(beginSendFor(userId, { type: "chat.continue", client_ref: "c1" } as never, "chat")).toBeDefined();
    expect(beginSendFor(userId, { type: "agent.continue", client_ref: "c2" } as never, "agent")).toBeDefined();
    expect(beginSendFor(userId, { type: "agent.continue", client_ref: "c3" } as never, "chat")).toBeUndefined();
  });
});

describe("retryPlan", () => {
  const assistant = (status: string, content: ContentBlock[] = [{ kind: "text", text: "x" }], errorCode: string | null = null) => ({ authorType: "assistant", authorUserId: null, status, content, errorCode });
  const call: ContentBlock[] = [{ kind: "tool_call", call_id: "c", tool: "t", args: {} }];
  const result = { authorType: "tool", authorUserId: null, status: "complete", content: [] as ContentBlock[] };
  const note = (text: string, authorUserId: string | null = null) => ({ authorType: "user", authorUserId, status: "complete", content: [{ kind: "text", text }] as ContentBlock[] });
  const plan = (newest: TurnTail | undefined, previous: TurnTail | undefined = result, restoreFiles = false) =>
    retryPlan({ finishedStep: true, newest, previous, restoreFiles });

  it("answers again before any step finished", () => {
    expect(retryPlan({ finishedStep: false, newest: assistant("error"), previous: undefined })).toEqual({ kind: "again" });
    expect(retryPlan({ finishedStep: false, newest: assistant("complete"), previous: undefined, restoreFiles: true })).toEqual({ kind: "again" });
    expect(plan(undefined)).toEqual({ kind: "again" });
  });

  it("removes the newest row when it is the model's: the step that broke, or the final answer", () => {
    for (const status of ["error", "cancelled", "streaming"]) {
      expect(plan(assistant(status))).toEqual({ kind: "resume", remove: true, note: RUN_CONTINUE_NUDGE, reuse: false });
    }
    // Complete, but its calls never returned: no result follows it.
    expect(plan(assistant("complete", call))).toEqual({ kind: "resume", remove: true, note: RUN_CONTINUE_NUDGE, reuse: false });
    expect(plan(assistant("complete"))).toEqual({ kind: "resume", remove: true, note: RUN_ANSWER_AGAIN_NUDGE, reuse: false });
  });

  it("never removes a result or a note", () => {
    expect(plan(result)).toEqual({ kind: "resume", remove: false, note: RUN_CONTINUE_NUDGE, reuse: false });
    expect(plan(note("a progress note"))).toEqual({ kind: "resume", remove: false, note: RUN_CONTINUE_NUDGE, reuse: false });
  });

  it("answers a retry's note left newest instead of writing a second under it", () => {
    // No run answered it.
    expect(plan(note(RUN_CONTINUE_NUDGE))).toEqual({ kind: "resume", remove: false, note: RUN_CONTINUE_NUDGE, reuse: true });
    // Its answer is the one being retried.
    expect(plan(assistant("complete"), note(RUN_ANSWER_AGAIN_NUDGE))).toEqual({ kind: "resume", remove: true, note: RUN_ANSWER_AGAIN_NUDGE, reuse: true });
    // The same words under a person's name are their message, not a note.
    expect(plan(assistant("complete"), note(RUN_ANSWER_AGAIN_NUDGE, "u"))).toMatchObject({ reuse: false });
  });

  it("refuses a reply too long for the model, and putting files back, once a step finished", () => {
    expect(plan(assistant("error", [], "context_cannot_fit"))).toEqual({ kind: "refuse", reason: RETRY_CANNOT_FIT });
    expect(plan(assistant("error", [], "context_overflow"))).toEqual({ kind: "refuse", reason: RETRY_CANNOT_FIT });
    expect(plan(assistant("error"), result, true)).toEqual({ kind: "refuse", reason: RETRY_KEEPS_FILES });
  });
});
