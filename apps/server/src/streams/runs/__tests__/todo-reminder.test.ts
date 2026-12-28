import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq, inArray } from "@loxaic/db";
import { conversations, messages, usageRecords, user, userPrefs } from "@loxaic/db/schema";
import { COMPACTION_CONTINUE_NUDGE, type ContentBlock } from "@loxaic/types";
import { getStreamBroker, initStreamBroker } from "../../index.ts";
import { getRunByConversation } from "../../registry.ts";
import { TODO_REMINDER_EVERY } from "../todo-staleness.ts";
import { __resetMockScenariosForTest } from "../../../inference/mock-scenarios.ts";

/**
 * A todo list with unfinished items that has not changed for ten tool
 * iterations gets a reminder on the next tool result, and the third in a row
 * makes the request after it call `todo_write`.
 *
 * A model on the beta wrote its list once, item 1 in progress, and did four
 * more items without touching it; the person watching took item 1 for the one
 * being worked on. Another ignored fifteen reminders, so the third is no longer
 * a request. The reminder is stored with a tool result, which these read, and
 * joined to it only in the prompt.
 */
process.env.MOCK_INFERENCE = "true";

/** Every request the run sent, as the provider was given it. Not a permission
 * check's or a progress review's, which carry no tools. */
const requests = vi.hoisted(() => [] as { messages: unknown[]; toolChoice: unknown }[]);
vi.mock("../../../inference/provider.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../inference/provider.ts")>();
  return {
    ...actual,
    streamCompletion: (...args: Parameters<typeof actual.streamCompletion>) => {
      if (args[2]?.tools) requests.push({ messages: structuredClone(args[1]), toolChoice: args[2].toolChoice });
      return actual.streamCompletion(...args);
    },
  };
});
const { startAgentRun } = await import("../agentRun.ts");

const OPEN = { todos: [{ id: "1", text: "Schema", status: "in_progress" }, { id: "2", text: "Routes", status: "pending" }] };
const DONE = { todos: [{ id: "1", text: "Schema", status: "completed" }] };
/** Ordinary work that needs no sandbox and no approval: the SSRF guard refuses
 * a loopback address at once. A different address each time, or the loop
 * detector would stop the run to ask whether it is stuck. */
const fetchStep = (i: number) => ({ tool: "web_fetch", args: { url: `http://127.0.0.1:1/${String(i)}` } });
const fetches = (from: number, n: number) => Array.from({ length: n }, (_, i) => fetchStep(from + i));

describe("the stale todo reminder", () => {
  const userId = `test-todo-reminder-${uuid()}`;
  const convIds: string[] = [];
  let dir: string;

  beforeAll(async () => {
    await initStreamBroker();
    await db.insert(user).values({
      id: userId,
      name: "Test Todo Reminder",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    dir = mkdtempSync(path.join(tmpdir(), "todo-reminder-"));
  });

  afterAll(async () => {
    // A permission check of one of their calls has a conversation of its own.
    const checks = await db.query.conversations.findMany({ where: inArray(conversations.parentConversationId, convIds) });
    for (const id of [...checks.map((c) => c.id), ...convIds]) {
      await db.delete(messages).where(eq(messages.conversationId, id));
      await db.delete(usageRecords).where(eq(usageRecords.conversationId, id));
      await db.delete(conversations).where(eq(conversations.id, id));
    }
    await db.delete(userPrefs).where(eq(userPrefs.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
    delete process.env.MOCK_SCENARIOS_FILE;
    __resetMockScenariosForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    requests.length = 0;
  });

  function useScenarios(scenarios: { match: string; steps: unknown[] }[]): void {
    const file = path.join(dir, `${uuid()}.json`);
    writeFileSync(file, JSON.stringify(scenarios.map((s) => ({ ...s, finalText: "[Mock] Done.\n" }))));
    process.env.MOCK_SCENARIOS_FILE = file;
    __resetMockScenariosForTest();
  }

  async function newConversation(): Promise<string> {
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "todo reminder", kind: "agent" }).returning();
    convIds.push(conv.id);
    return conv.id;
  }

  async function run(convId: string, content: string): Promise<string> {
    const { streamId } = await startAgentRun({ userId, content, model: "llama-3.1-8b-instruct", mode: "auto", conversationId: convId });
    const deadline = Date.now() + 30_000;
    while (getRunByConversation(convId)) {
      if (Date.now() > deadline) throw new Error("the run never ended");
      await new Promise((r) => setTimeout(r, 25));
    }
    return streamId;
  }

  /** The web_fetch results in conversation order, and which carry the reminder. */
  async function fetchResults(convId: string): Promise<boolean[]> {
    const rows = await db.query.messages.findMany({
      where: eq(messages.conversationId, convId),
      orderBy: (m, { asc }) => [asc(m.lamport), asc(m.createdAt)],
    });
    const fetchCalls = new Set(
      rows.flatMap((r) =>
        (r.content as ContentBlock[]).flatMap((b) => (b.kind === "tool_call" && b.tool === "web_fetch" ? [b.call_id] : [])),
      ),
    );
    return rows.flatMap((r) =>
      (r.content as ContentBlock[]).flatMap((b) =>
        b.kind === "tool_result" && fetchCalls.has(b.call_id) ? [b.todo_reminder !== undefined] : [],
      ),
    );
  }

  it("lands once, on the first tool result after ten iterations without a write", async () => {
    useScenarios([{ match: "write the list once", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 12)] }]);
    const convId = await newConversation();
    await run(convId, "write the list once then work");
    const marked = await fetchResults(convId);
    expect(marked).toHaveLength(12);
    // Ten fetches leave the list ten iterations stale; the eleventh carries it.
    expect(marked.map((m, i) => (m ? i : -1)).filter((i) => i >= 0)).toEqual([TODO_REMINDER_EVERY]);
  });

  /** Every stored block of one kind, in order. */
  async function blocks<K extends ContentBlock["kind"]>(convId: string, kind: K) {
    const rows = await db.query.messages.findMany({
      where: eq(messages.conversationId, convId),
      orderBy: (m, { asc }) => [asc(m.lamport), asc(m.createdAt)],
    });
    return rows.flatMap((r) => r.content as ContentBlock[]).filter((b): b is Extract<ContentBlock, { kind: K }> => b.kind === kind);
  }
  const FORCED = { name: "todo_write" };

  it("repeats the list to the model, now and in every later turn, and to nobody else", async () => {
    useScenarios([{ match: "show the list again", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 11)] }]);
    const convId = await newConversation();
    const streamId = await run(convId, "show the list again");
    const [marked, ...others] = (await blocks(convId, "tool_result")).filter((b) => b.todo_reminder !== undefined);
    expect(others).toEqual([]);
    expect(marked.todo_reminder).toContain("for 10 steps");
    expect(marked.todo_reminder).toContain("1. [in_progress] Schema\n2. [pending] Routes");
    expect(marked.output.length).toBeGreaterThan(0);
    expect(marked.output).not.toContain("<todo-reminder>");
    // An app of any age shows the output it is sent, whole.
    const records = await getStreamBroker().readFrom(streamId, 0);
    expect(records.some((r) => r.event.kind === "tool.result" && r.event.call_id === marked.call_id)).toBe(true);
    expect(JSON.stringify(records)).not.toContain("<todo-reminder>");
    expect(JSON.stringify(getStreamBroker().foldSnapshot(records))).not.toContain("<todo-reminder>");

    // The next turn replays exactly what this one sent.
    const live = requests.at(-1)?.messages ?? [];
    expect(live).toContainEqual(expect.objectContaining({ role: "tool", content: `${marked.output}${marked.todo_reminder ?? ""}` }));
    await run(convId, "thanks");
    expect(requests.at(-1)?.messages.slice(0, live.length)).toEqual(live);
  });

  it("makes the run update its list after two ignored reminders, then lets it carry on", async () => {
    useScenarios([{ match: "never touch the list", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 34)] }]);
    const convId = await newConversation();
    await run(convId, "never touch the list");
    const marked = await fetchResults(convId);
    // Every fetch still ran: the forced call took none of their places.
    expect(marked).toHaveLength(34);
    expect(marked.map((m, i) => (m ? i : -1)).filter((i) => i >= 0)).toEqual([10, 20, 30]);

    // One request was forced, the one after the third reminder.
    const forced = requests.flatMap((r, i) => (r.toolChoice === undefined ? [] : [[i, r.toolChoice]]));
    expect(forced).toEqual([[32, FORCED]]);
    const lists = (await blocks(convId, "tool_call")).filter((b) => b.tool === "todo_write").map((b) => b.args);
    expect(lists).toEqual([OPEN, { todos: [{ id: "1", text: "Schema", status: "completed" }, { id: "2", text: "Routes", status: "in_progress" }] }]);
    // Each request still only adds to the one before it.
    for (const [i, r] of requests.entries()) {
      if (i > 0) expect(r.messages.slice(0, requests[i - 1].messages.length)).toEqual(requests[i - 1].messages);
    }
  }, 40_000);

  it("carries on, and does not insist again, with a backend that refuses to be told which tool", async () => {
    useScenarios([{ match: "refuse a named tool", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 44)] }]);
    const convId = await newConversation();
    await run(convId, "refuse a named tool");
    const marked = await fetchResults(convId);
    expect(marked).toHaveLength(44);
    expect(marked.map((m, i) => (m ? i : -1)).filter((i) => i >= 0)).toEqual([10, 20, 30, 40]);
    expect(requests.filter((r) => r.toolChoice !== undefined)).toHaveLength(1);
    const outputs = (await blocks(convId, "tool_result")).filter((b) => b.todo_reminder).map((b) => b.todo_reminder?.includes("must be todo_write"));
    expect(outputs).toEqual([false, false, true, false]);
    const rows = await db.query.messages.findMany({ where: eq(messages.conversationId, convId) });
    expect(rows.filter((r) => r.status === "error")).toEqual([]);
  }, 40_000);

  it("remembers the reminders of an earlier turn", async () => {
    useScenarios([
      { match: "start and drift", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 21)] },
      { match: "keep drifting", steps: fetches(21, 12) },
    ]);
    const convId = await newConversation();
    await run(convId, "start and drift");
    expect(requests.some((r) => r.toolChoice !== undefined)).toBe(false);
    await run(convId, "keep drifting");
    const marked = await fetchResults(convId);
    expect(marked.map((m, i) => (m ? i : -1)).filter((i) => i >= 0)).toEqual([10, 20, 30]);
    expect(requests.filter((r) => r.toolChoice !== undefined).map((r) => r.toolChoice)).toEqual([FORCED]);
  }, 40_000);

  it("says nothing about a list whose every item is done", async () => {
    useScenarios([{ match: "finish the list first", steps: [{ tool: "todo_write", args: DONE }, ...fetches(0, 12)] }]);
    const convId = await newConversation();
    await run(convId, "finish the list first");
    expect((await fetchResults(convId)).some(Boolean)).toBe(false);
  });

  it("counts again from a write in the middle", async () => {
    useScenarios([
      { match: "keep the list going", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 5), { tool: "todo_write", args: OPEN }, ...fetches(5, 10)] },
    ]);
    const convId = await newConversation();
    await run(convId, "keep the list going");
    expect((await fetchResults(convId)).some(Boolean)).toBe(false);
  });

  it("says nothing about a list a compaction in the run has taken out of the prompt", async () => {
    // "overflow the context" makes the mock report every request 90% full
    // while it is the newest user message, so the run compacts once the floor
    // allows (before its fifth request) and goes on from the continue nudge,
    // which the second scenario answers with ten more fetches. The list is then
    // only in the summary: reminding about it would ask the model to write one
    // it can no longer see, over the one the Inspector shows.
    const nudge = COMPACTION_CONTINUE_NUDGE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    useScenarios([
      { match: "overflow the context", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 12)] },
      { match: nudge, steps: fetches(100, 10) },
    ]);
    const convId = await newConversation();
    await run(convId, "overflow the context, then work");
    const rows = await db.query.messages.findMany({ where: eq(messages.conversationId, convId) });
    expect(rows.some((r) => r.authorType === "summary" && r.status === "complete")).toBe(true);
    const marked = await fetchResults(convId);
    // Three before the compaction, ten after: long enough that the count
    // carried over from before it would have reminded.
    expect(marked.length).toBeGreaterThanOrEqual(TODO_REMINDER_EVERY + 3);
    expect(marked.some(Boolean)).toBe(false);
  });

  it("counts a list written in an earlier turn", async () => {
    useScenarios([
      { match: "start the list", steps: [{ tool: "todo_write", args: OPEN }, ...fetches(0, 4)] },
      { match: "carry on with it", steps: fetches(4, 8) },
    ]);
    const convId = await newConversation();
    await run(convId, "start the list");
    await run(convId, "carry on with it");
    const marked = await fetchResults(convId);
    expect(marked).toHaveLength(12);
    // Four fetches in the first turn, six in the second make ten; the
    // seventh of the second turn carries it.
    expect(marked.map((m, i) => (m ? i : -1)).filter((i) => i >= 0)).toEqual([TODO_REMINDER_EVERY]);
  });
});
