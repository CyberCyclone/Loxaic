import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import { and, db, eq, inArray } from "@loxaic/db";
import { commandRules, conversations, messages, runReviews, usageRecords, user, userPrefs } from "@loxaic/db/schema";
import {
  PLAN_ACCEPTED_MESSAGE,
  SUBAGENT_TOOL_NAME,
  parseProgressNote,
  type ContentBlock,
  type RunLimits,
  type StreamEventKind,
} from "@loxaic/types";
import { getStreamBroker, initStreamBroker } from "../../index.ts";
import { getRun, getRunByConversation, setRunLimits } from "../../registry.ts";
import { REPLY_CUT_NOTE } from "../subagent-policy.ts";
import { followStream } from "../../device-presence.ts";
import { answerDeviceRequest } from "../../../ws/run-actions.ts";
import { startAgentRun } from "../agentRun.ts";
import { startChatRun } from "../chatRun.ts";
import { __resetMockScenariosForTest } from "../../../inference/mock-scenarios.ts";
import { __resetSchedulerForTest, resetSlotProbe } from "../../../inference/scheduler.ts";
import { reportBackendSlots } from "../../../inference/__tests__/fake-backend-slots.ts";

/**
 * The progress review, driven through the real tool loop against the mock
 * model: when a review happens, what each verdict does to the run, beside the
 * run or paused, and that nobody is ever asked anything.
 *
 * The mock answers a review from keywords in the task its digest quotes
 * (inference/provider.ts): `review-stuck`, `review-finished`,
 * `review-garbage`, `review-slow`, else progressing.
 */
process.env.MOCK_INFERENCE = "true";

const MODEL = "llama-3.1-8b-instruct";
/** The mock's other model, whose window has room for a long reply. */
const ROOMY_MODEL = "qwen2.5-14b-instruct";
const DEADLINE_MS = 20_000;

function todoStep(text: string) {
  return { tool: "todo_write", args: { todos: [{ id: "1", text, status: "in_progress" }] } };
}
const steps = (n: number) => Array.from({ length: n }, (_, i) => todoStep(`Step ${String(i + 1)}`));

describe("progress review", () => {
  const userId = `test-review-${uuid()}`;
  const convIds: string[] = [];
  let dir: string;

  beforeAll(async () => {
    await initStreamBroker();
    await db.insert(user).values({
      id: userId,
      name: "Test Review",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    dir = mkdtempSync(path.join(tmpdir(), "progress-review-"));
  });

  afterAll(async () => {
    const children = convIds.length
      ? await db.query.conversations.findMany({ where: inArray(conversations.parentConversationId, convIds), columns: { id: true } })
      : [];
    for (const id of [...convIds, ...children.map((c) => c.id)]) {
      await db.delete(messages).where(eq(messages.conversationId, id));
      await db.delete(usageRecords).where(eq(usageRecords.conversationId, id));
      await db.delete(runReviews).where(eq(runReviews.conversationId, id));
      await db.delete(conversations).where(eq(conversations.id, id));
    }
    await db.delete(userPrefs).where(eq(userPrefs.userId, userId));
    await db.delete(commandRules).where(eq(commandRules.userId, userId));
    await db.delete(user).where(eq(user.id, userId));
    delete process.env.MOCK_SCENARIOS_FILE;
    __resetMockScenariosForTest();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await setPrefs({});
  });

  afterEach(async () => {
    for (const id of convIds) {
      const run = getRunByConversation(id);
      if (run) {
        run.abort.abort();
        await waitFor("a leftover run to end", () => getRunByConversation(id) === undefined, DEADLINE_MS);
      }
    }
    delete process.env.INFERENCE_MAX_CONCURRENT_RUNS;
    delete process.env.PROGRESS_CHECK_STEPS;
    delete process.env.PROGRESS_CHECK_MS;
    delete process.env.UNATTENDED_RUN_LIMIT_MS;
    delete process.env.UNATTENDED_REPLY_CHARS;
    resetSlotProbe();
    __resetSchedulerForTest();
  });

  /** Reviews every three steps unless a case says otherwise; a long time
   * window, so steps alone decide when. */
  async function setPrefs(values: Partial<typeof userPrefs.$inferInsert>): Promise<void> {
    const set = {
      progressReview: true,
      progressCheckMs: 8 * 60 * 60 * 1000,
      progressCheckSteps: 3,
      progressReviewPrompt: null,
      ...values,
    };
    await db
      .insert(userPrefs)
      .values({ userId, ...set, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userPrefs.userId, set });
  }

  async function newConversation(limits: Partial<RunLimits> = {}): Promise<string> {
    const [conv] = await db
      .insert(conversations)
      .values({ ownerId: userId, title: "review test", kind: "agent", ...limits })
      .returning();
    convIds.push(conv.id);
    return conv.id;
  }

  async function waitFor(label: string, check: () => boolean | Promise<boolean>, timeoutMs = DEADLINE_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await check()) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  function useScenarios(list: { match: string; steps: unknown[]; finalText: string }[]): void {
    const file = path.join(dir, `${uuid()}.json`);
    writeFileSync(file, JSON.stringify(list));
    process.env.MOCK_SCENARIOS_FILE = file;
    __resetMockScenariosForTest();
  }

  async function run(content: string, convId: string, timeoutMs = DEADLINE_MS, model = MODEL): Promise<string> {
    const { streamId } = await startAgentRun({ userId, content, model, mode: "auto", conversationId: convId });
    await waitFor("the run to register", () => getRunByConversation(convId) !== undefined);
    await waitFor("the run to end", () => getRunByConversation(convId) === undefined, timeoutMs);
    return streamId;
  }

  async function eventsOf(streamId: string): Promise<StreamEventKind[]> {
    return (await getStreamBroker().readFrom(streamId, 0)).map((r) => r.event);
  }

  async function rowsOf(convId: string) {
    return db.query.messages.findMany({
      where: eq(messages.conversationId, convId),
      orderBy: (m, { asc }) => [asc(m.lamport), asc(m.createdAt)],
    });
  }

  const textOf = (content: unknown) =>
    (content as ContentBlock[]).map((b) => (b.kind === "text" ? b.text : "")).join("");

  async function notesOf(convId: string) {
    return (await rowsOf(convId))
      .filter((r) => r.authorType === "user")
      .map((r) => ({ row: r, note: parseProgressNote(textOf(r.content)) }))
      .filter((n) => n.note !== null);
  }

  /** A conversation's review records, in thread order. */
  async function recordsOf(convId: string) {
    return db.query.runReviews.findMany({
      where: eq(runReviews.conversationId, convId),
      orderBy: (r, { asc }) => [asc(r.lamport), asc(r.startedAt)],
    });
  }

  const reviewsIn = (events: StreamEventKind[]) =>
    events.filter((e): e is Extract<StreamEventKind, { kind: "run.review.end" }> => e.kind === "run.review.end");

  it("leaves a run that is making progress alone, and asks nobody anything", async () => {
    useScenarios([{ match: "plan in seven steps", steps: steps(7), finalText: "[Mock] all done.\n" }]);
    const convId = await newConversation();
    const streamId = await run("plan in seven steps", convId);

    const events = await eventsOf(streamId);
    // Reviewed after step 3 and step 6, in the run's own slot: the mock
    // backend has one.
    expect(events.filter((e) => e.kind === "run.review.start")).toMatchObject([
      { kind: "run.review.start", mode: "paused" },
      { kind: "run.review.start", mode: "paused" },
    ]);
    expect(reviewsIn(events).map((e) => [e.verdict, e.action])).toEqual([
      ["progressing", "none"],
      ["progressing", "none"],
    ]);
    // No step limit and no question, whatever the length.
    expect(events.some((e) => (e.kind as string) === "steps.checkin")).toBe(false);
    expect(events.filter((e) => e.kind === "iteration").every((e) => !("max" in e))).toBe(true);

    expect(await notesOf(convId)).toEqual([]);
    const rows = await rowsOf(convId);
    expect(rows.filter((r) => r.authorType === "tool")).toHaveLength(7);
    expect(textOf(rows.filter((r) => r.authorType === "assistant").at(-1)?.content)).toContain("all done");
    // Each review is a request with real tokens: recorded, and never as the turn.
    const reviewUsage = await db.query.usageRecords.findMany({
      where: and(eq(usageRecords.conversationId, convId), eq(usageRecords.purpose, "progress_review")),
    });
    expect(reviewUsage).toHaveLength(2);
    for (const row of reviewUsage) {
      expect(row.messageId).toBeNull();
      expect(row.runId).toBe(streamId);
      expect(row.outputTokens).toBeGreaterThan(0);
    }
    // The snapshot a client catching up would get says nothing is under way.
    const snapshot = getStreamBroker().foldSnapshot(await getStreamBroker().readFrom(streamId, 0));
    expect(snapshot.reviewing).toBeUndefined();

    // Every review leaves a record, one that found nothing wrong included:
    // where it sits in the thread, what the reviewer read and what it cost.
    const records = await recordsOf(convId);
    const tools = rows.filter((r) => r.authorType === "tool");
    expect(records.map((r) => [r.verdict, r.action, r.mode, r.trigger, r.step, r.forced])).toEqual([
      ["progressing", "none", "paused", "steps", 3, false],
      ["progressing", "none", "paused", "steps", 6, false],
    ]);
    // Each follows the step it was taken after, and comes before the next reply.
    expect(records.map((r) => r.lamport)).toEqual([tools[2].lamport, tools[5].lamport]);
    for (const record of records) {
      expect(record.runId).toBe(streamId);
      expect(record.model).toBe(MODEL);
      expect(record.digest).toContain("plan in seven steps");
      expect(record.inputTokens).toBeGreaterThan(0);
      expect(record.outputTokens).toBeGreaterThan(0);
      expect(record.totalMs).toBe(record.endedAt.getTime() - record.startedAt.getTime());
    }
    // The card a client is sent, live and on catching up, is that record.
    const starts = events.filter((e): e is Extract<StreamEventKind, { kind: "run.review.start" }> => e.kind === "run.review.start");
    expect(starts.map((e) => e.review?.id)).toEqual(records.map((r) => r.id));
    expect(starts.every((e) => e.review?.ended_at === undefined && e.review?.stream_id === streamId)).toBe(true);
    expect(reviewsIn(events).map((e) => e.review)).toEqual(
      records.map((r) => ({
        id: r.id,
        stream_id: streamId,
        lamport: r.lamport,
        step: r.step,
        worked_ms: r.workedMs,
        mode: "paused",
        trigger: "steps",
        started_at: r.startedAt.getTime(),
        ended_at: r.endedAt.getTime(),
        verdict: "progressing",
        reason: r.reason,
        action: "none",
        model: MODEL,
      })),
    );
    expect(snapshot.reviews).toEqual(reviewsIn(events).map((e) => e.review));
    // And it is only a record: the thread's rows, which are what a prompt is
    // built from, hold nothing of it.
    expect(rows.filter((r) => r.authorType === "user")).toHaveLength(1);
    expect(rows.some((r) => JSON.stringify(r.content).includes("## The task"))).toBe(false);
  });

  it("steers a stuck run, then has it answer when nothing came of the warning", async () => {
    useScenarios([{ match: "review-stuck", steps: steps(12), finalText: "[Mock] never reached.\n" }]);
    const convId = await newConversation();
    const streamId = await run("review-stuck: keep reading the same file", convId);

    expect(reviewsIn(await eventsOf(streamId)).map((e) => e.action)).toEqual(["steer", "answer"]);
    const notes = await notesOf(convId);
    expect(notes.map((n) => n.note?.action)).toEqual(["steer", "answer"]);
    // Written by nobody, and saying why.
    for (const { row, note } of notes) {
      expect(row.authorUserId).toBeNull();
      expect(row.origin).toBe("server");
      expect(note?.reason).toContain("says stuck");
    }
    // Steered after step 3, so it carried on to step 6; told to answer there,
    // it ran nothing more and ended on its answer.
    const rows = await rowsOf(convId);
    expect(rows.filter((r) => r.authorType === "tool")).toHaveLength(6);
    const last = rows.at(-1);
    expect(last?.authorType).toBe("assistant");
    expect(last?.status).toBe("complete");
    expect(last?.lamport).toBeGreaterThan(notes[1].row.lamport);

    // The records say what each review did; each sits after the step it
    // followed and before the note it wrote.
    const records = await recordsOf(convId);
    expect(records.map((r) => [r.verdict, r.action, r.step])).toEqual([
      ["stuck", "steer", 3],
      ["stuck", "answer", 6],
    ]);
    const tools = rows.filter((r) => r.authorType === "tool");
    records.forEach((record, i) => {
      expect(record.reason).toBe(notes[i].note?.reason);
      expect(record.lamport).toBe(tools[i * 3 + 2].lamport);
      expect(record.lamport).toBeLessThan(notes[i].row.lamport);
    });
  });

  it("tells a run called finished so once, and has it answer when the next review says it again", async () => {
    useScenarios([{ match: "review-finished", steps: steps(12), finalText: "[Mock] never reached.\n" }]);
    const convId = await newConversation();
    const streamId = await run("review-finished: verify it again", convId);

    // One verdict alone never ends a run a person started: a reviewer that is
    // wrong once costs it a note, not its work.
    expect(reviewsIn(await eventsOf(streamId)).map((e) => [e.verdict, e.action])).toEqual([
      ["finished", "steer"],
      ["finished", "answer"],
    ]);
    expect((await notesOf(convId)).map((n) => n.note?.action)).toEqual(["steer", "answer"]);
    const rows = await rowsOf(convId);
    expect(rows.filter((r) => r.authorType === "tool")).toHaveLength(6);
    expect(rows.at(-1)?.authorType).toBe("assistant");
    expect(rows.at(-1)?.status).toBe("complete");
  });

  it("shows the reviewer the plan a run was told to carry out, behind the time its message was sent", async () => {
    useScenarios([{ match: "go ahead and implement", steps: steps(4), finalText: "[Mock] built it.\n" }]);
    const convId = await newConversation();
    const at = (ms: number) => ({ lamport: ms, createdAt: new Date(ms), status: "complete" as const, conversationId: convId });
    await db.insert(messages).values([
      { id: uuid(), authorType: "user", authorUserId: userId, content: [{ kind: "text", text: "Add a dark mode" }], ...at(1) },
      { id: uuid(), authorType: "assistant", content: [{ kind: "tool_call", call_id: "p1", tool: "propose_plan", args: { plan: "1. Tokens\n2. The toggle" } }], ...at(2) },
      { id: uuid(), authorType: "tool", content: [{ kind: "tool_result", call_id: "p1", output: "shown", ok: true }], ...at(3) },
    ]);
    const { streamId } = await startAgentRun({ userId, content: PLAN_ACCEPTED_MESSAGE, model: MODEL, mode: "auto", conversationId: convId, localTime: { utc_offset_min: 600, tz: "Australia/Brisbane" } });
    await waitFor("the run to register", () => getRunByConversation(convId) !== undefined);
    await waitFor("the run to end", () => getRunByConversation(convId) === undefined);
    expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");

    // The prompt does carry the time: that is what hid the acceptance.
    expect((await rowsOf(convId)).some((row) => (row.content as ContentBlock[]).some((b) => b.kind === "local_time"))).toBe(true);
    const [record] = await recordsOf(convId);
    expect(record.digest).toContain(`${PLAN_ACCEPTED_MESSAGE}\n\nThe plan that message accepts:\n> «1. Tokens\n> 2. The toggle»`);
    expect(record.digest).toContain("What the user first asked in this conversation:\nAdd a dark mode");
    expect(record.digest).not.toContain("local-time");
  });

  it("keeps the place a chat's sender shared out of the check", async () => {
    useScenarios([{ match: "where am i", steps: [{ tool: "get_location", args: {} }, ...steps(3)], finalText: "[Mock] there.\n" }]);
    const { streamId, conversationId } = await startChatRun({ userId, content: "where am i", model: MODEL, localTime: { tz: "Australia/Brisbane" } });
    convIds.push(conversationId);
    const release = followStream(userId, streamId);
    try {
      await waitFor("the location request", () => (getRun(streamId)?.deviceRequests?.size ?? 0) > 0);
      const [callId] = [...(getRun(streamId)?.deviceRequests?.keys() ?? [])];
      await answerDeviceRequest(userId, { stream_id: streamId, call_id: callId, outcome: "shared", location: { lat: -27.4679, lon: 153.0281 }, tz: "Australia/Brisbane" });
      await waitFor("the run to end", () => getRunByConversation(conversationId) === undefined);
    } finally {
      release();
    }

    // The model was told it: that is what the check must not repeat.
    expect(JSON.stringify((await rowsOf(conversationId)).map((r) => r.content))).toContain("Approximate location: Brisbane");
    const [record] = await recordsOf(conversationId);
    expect(record.digest).toContain("ok: «Shared their location.»");
    expect(record.digest).not.toContain("Brisbane");
  });

  it("redirects a run as often as it takes, and lets it finish", async () => {
    useScenarios([{ match: "review-wanders", steps: steps(10), finalText: "[Mock] got there.\n" }]);
    const convId = await newConversation();
    const streamId = await run("review-wanders: a long way round", convId);

    expect(reviewsIn(await eventsOf(streamId)).map((e) => e.action)).toEqual(["steer", "steer", "steer"]);
    expect((await notesOf(convId)).map((n) => n.note?.action)).toEqual(["steer", "steer", "steer"]);
    const rows = await rowsOf(convId);
    expect(rows.filter((row) => row.authorType === "tool")).toHaveLength(10);
    expect(textOf(rows.at(-1)?.content)).toContain("got there");
  });

  it("never stops a run because its reviews failed", async () => {
    useScenarios([{ match: "review-garbage", steps: steps(12), finalText: "[Mock] finished all the same.\n" }]);
    const convId = await newConversation();
    const streamId = await run("review-garbage: anything", convId);

    expect(reviewsIn(await eventsOf(streamId)).map((e) => [e.verdict, e.action])).toEqual(Array.from({ length: 4 }, () => [null, "none"]));
    expect(await notesOf(convId)).toEqual([]);
    expect((await rowsOf(convId)).filter((r) => r.authorType === "tool")).toHaveLength(12);
  });

  it("waits for a slow check, and puts no deadline on it", async () => {
    const deadlines = vi.spyOn(AbortSignal, "timeout");
    useScenarios([{ match: "review-linger", steps: steps(4), finalText: "[Mock] done slowly.\n" }]);
    const convId = await newConversation();
    const streamId = await run("review-linger: take a while", convId, 60_000);

    // Twelve seconds of the mock's, and it counts. Five minutes were allowed
    // once, which a check on a busy machine ran out of before it had begun.
    expect(reviewsIn(await eventsOf(streamId)).map((e) => [e.verdict, e.action])).toEqual([["progressing", "none"]]);
    expect((await recordsOf(convId))[0].totalMs).toBeGreaterThan(11_000);
    expect(deadlines.mock.calls.filter(([ms]) => ms >= 60_000)).toEqual([]);
    deadlines.mockRestore();
    expect((await rowsOf(convId)).filter((r) => r.authorType === "tool")).toHaveLength(4);
  }, 75_000);

  it("hands the reviewer the user's own instructions, ahead of the fixed format", async () => {
    await setPrefs({ progressReviewPrompt: "Custom reviewer instructions: be strict about repeats." });
    useScenarios([{ match: "review-stuck", steps: steps(12), finalText: "[Mock] never reached.\n" }]);
    const convId = await newConversation();
    await run("review-stuck: custom", convId);

    const [first] = await notesOf(convId);
    expect(first.note?.reason).toContain('instructions: "Custom reviewer instructions: be strict about repeats.');
  });

  it("does not review a conversation whose owner switched it off, or a user who turned it off", async () => {
    useScenarios([{ match: "review-stuck", steps: steps(7), finalText: "[Mock] finished unreviewed.\n" }]);
    const off = await newConversation({ progressReviewOff: true });
    const offStream = await run("review-stuck: switched off here", off);
    expect((await eventsOf(offStream)).some((e) => e.kind === "run.review.start")).toBe(false);
    expect((await rowsOf(off)).filter((r) => r.authorType === "tool")).toHaveLength(7);

    await setPrefs({ progressReview: false });
    const conv = await newConversation();
    const stream = await run("review-stuck: turned off for the user", conv);
    expect((await eventsOf(stream)).some((e) => e.kind === "run.review.start")).toBe(false);
    expect(await notesOf(conv)).toEqual([]);
  });

  it("lets a run carry on at once when its switch is turned off while it is paused for a review", async () => {
    useScenarios([{ match: "review-stuck", steps: steps(4), finalText: "[Mock] finished unsteered.\n" }]);
    const convId = await newConversation();
    const { streamId } = await startAgentRun({
      userId,
      content: "review-stuck review-slow: switched off mid-review",
      model: MODEL,
      mode: "auto",
      conversationId: convId,
    });
    await waitFor("the review to start", async () => (await eventsOf(streamId)).some((e) => e.kind === "run.review.start"));
    const handle = getRunByConversation(convId);
    if (!handle) throw new Error("the run ended before its review");
    setRunLimits(handle, { progressReviewOff: true });
    await waitFor("the run to end", () => getRunByConversation(convId) === undefined, 40_000);

    // Ten minutes of a check were left. Its card and its record end as it did.
    expect(reviewsIn(await eventsOf(streamId)).map((e) => [e.verdict, e.action])).toEqual([[null, "none"]]);
    expect((await recordsOf(convId)).map((r) => [r.verdict, r.action, r.reason])).toEqual([[null, "none", "Progress checks were switched off before this one had a verdict."]]);
    expect(await notesOf(convId)).toEqual([]);
    expect((await rowsOf(convId)).filter((r) => r.authorType === "tool")).toHaveLength(4);
  }, 60_000);

  it("ends cancelled when stopped while paused for a review, and says nothing more", async () => {
    useScenarios([{ match: "review-slow", steps: steps(6), finalText: "[Mock] never reached.\n" }]);
    const convId = await newConversation();
    const { streamId } = await startAgentRun({ userId, content: "review-slow: stop me", model: MODEL, mode: "auto", conversationId: convId });
    await waitFor("the review to start", async () => (await eventsOf(streamId)).some((e) => e.kind === "run.review.start"));
    getRunByConversation(convId)?.abort.abort();
    await waitFor("the run to end", () => getRunByConversation(convId) === undefined);

    expect(reviewsIn(await eventsOf(streamId))).toEqual([]);
    // A review the stop abandoned gave no verdict and leaves no record.
    expect(await recordsOf(convId)).toEqual([]);
    expect((await getStreamBroker().getMeta(streamId))?.status).toBe("cancelled");
    // The three steps it took stay, complete.
    const rows = await rowsOf(convId);
    expect(rows.filter((r) => r.authorType === "tool")).toHaveLength(3);
    expect(await notesOf(convId)).toEqual([]);
  });

  it(
    "reviews beside the run on a spare slot, and cuts a reply short to steer it",
    async () => {
      process.env.INFERENCE_MAX_CONCURRENT_RUNS = "2";
      resetSlotProbe();
      // Every request "takes its time" (eight seconds) and every review two,
      // so a review started after step 1 decides while step 2 is still being
      // written: the decision has to cut that reply short, not wait for it.
      await setPrefs({ progressCheckSteps: null });
      process.env.PROGRESS_CHECK_STEPS = "1";
      useScenarios([{ match: "take your time", steps: steps(6), finalText: "[Mock] never reached.\n" }]);
      const convId = await newConversation();
      // Three eight-second requests: step 1, step 3 and the answer.
      const startedAt = Date.now();
      const streamId = await run("take your time, review-stuck review-brief", convId, 75_000);
      // Two whole requests waited out instead of cut short would add sixteen.
      expect(Date.now() - startedAt).toBeLessThan(35_000);

      const events = await eventsOf(streamId);
      const starts = events.filter((e): e is Extract<StreamEventKind, { kind: "run.review.start" }> => e.kind === "run.review.start");
      expect(starts.map((e) => e.mode)).toEqual([
        "alongside",
        "alongside",
      ]);
      expect(reviewsIn(events).map((e) => e.action)).toEqual(["steer", "answer"]);

      // Each decision cut the reply being written short: a cancelled row,
      // which no replay sends, and the note straight after it.
      const rows = await rowsOf(convId);
      const notes = await notesOf(convId);
      expect(notes).toHaveLength(2);
      for (const { row } of notes) {
        const before = rows.filter((r) => r.lamport < row.lamport).at(-1);
        expect(before?.authorType).toBe("assistant");
        expect(before?.status).toBe("cancelled");
        expect(row.parentId).toBe(before?.id);
      }
      // Two steps finished: one before each review. The run ends on its answer.
      expect(rows.filter((r) => r.authorType === "tool")).toHaveLength(2);
      expect(rows.at(-1)).toMatchObject({ authorType: "assistant", status: "complete" });
      expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
    },
    90_000,
  );

  it(
    "reviews a slow run sooner than its steps would, but never for the time alone",
    async () => {
      // Every request takes eight seconds, and a review may be due after three
      // of work: the time is up long before the first step ends. Half the step
      // setting is work enough, so it is taken after the second.
      await setPrefs({ progressCheckMs: null, progressCheckSteps: 4 });
      process.env.PROGRESS_CHECK_MS = "3000";
      useScenarios([{ match: "take your time", steps: steps(2), finalText: "[Mock] took its time.\n" }]);
      const convId = await newConversation();
      const streamId = await run("take your time over these", convId, 60_000);

      const events = await eventsOf(streamId);
      expect(events.filter((e) => e.kind === "run.review.start")).toMatchObject([{ kind: "run.review.start", mode: "paused" }]);
      expect(reviewsIn(events).map((e) => [e.verdict, e.action])).toEqual([["progressing", "none"]]);
      expect((await recordsOf(convId)).map((r) => [r.trigger, r.step])).toEqual([["time", 2]]);
      expect((await rowsOf(convId)).filter((r) => r.authorType === "tool")).toHaveLength(2);
    },
    90_000,
  );

  it(
    "reviews a reply still being written once it outlasts the time cadence, and cuts it short",
    async () => {
      process.env.INFERENCE_MAX_CONCURRENT_RUNS = "2";
      resetSlotProbe();
      // Every reply only thinks, for sixteen seconds, and a review is due after
      // two of work with enough written to look at, so each starts and decides
      // inside a reply: no step ever finishes for a review to wait for.
      await setPrefs({ progressCheckMs: null, progressCheckSteps: 500 });
      process.env.PROGRESS_CHECK_MS = "2000";
      const convId = await newConversation();
      const streamId = await run("think it over, review-stuck", convId, 75_000, ROOMY_MODEL);

      const events = await eventsOf(streamId);
      expect(events.filter((e) => e.kind === "run.review.start")).toMatchObject([
        { kind: "run.review.start", mode: "alongside" },
        { kind: "run.review.start", mode: "alongside" },
      ]);
      expect(reviewsIn(events).map((e) => e.action)).toEqual(["steer", "answer"]);
      // Taken mid-reply: each record follows the reply it read, which is the
      // row its note was written after.
      const taken = await recordsOf(convId);
      expect(taken.map((r) => [r.trigger, r.mode, r.action])).toEqual([
        ["time", "alongside", "steer"],
        ["time", "alongside", "answer"],
      ]);
      // Not one tool ran: both replies were cut short before their call.
      const rows = await rowsOf(convId);
      expect(rows.filter((r) => r.authorType === "tool")).toEqual([]);
      // Told to answer it only thinks again, and nothing caps this model's
      // thinking (it is served, not loaded): asked once more, it answers.
      const notes = await notesOf(convId);
      expect(notes.map((n) => n.note?.action)).toEqual(["steer", "answer", "answer"]);
      for (const [i, { row }] of notes.slice(0, 2).entries()) {
        const cut = rows.filter((r) => r.lamport < row.lamport).at(-1);
        expect(cut).toMatchObject({ authorType: "assistant", status: "cancelled", content: [{ kind: "thinking" }] });
        expect(taken[i].lamport).toBe(cut?.lamport);
        // What it had thought stays on screen, as a reply that was cut off.
        expect(events.filter((e) => e.kind === "message.end" && e.message_id === cut?.id)).toEqual([
          { kind: "message.end", message_id: cut?.id, status: "cancelled" },
        ]);
      }
      expect(rows.at(-1)).toMatchObject({ authorType: "assistant", status: "complete" });
    },
    90_000,
  );

  it(
    "reviews a reply still being written when its run has the only run slot and the backend has another",
    async () => {
      // One run allowed, and this is it: no run slot is ever spare. The
      // model holds two, so the review takes the lane instead of never
      // happening (a reply cannot be paused half-written).
      process.env.INFERENCE_MAX_CONCURRENT_RUNS = "1";
      // The run's model has the two slots; a second model is served, not loaded.
      const { undo } = await reportBackendSlots([{ id: ROOMY_MODEL, slots: 2 }, { slots: null }]);
      try {
        await setPrefs({ progressCheckMs: null, progressCheckSteps: 500 });
        process.env.PROGRESS_CHECK_MS = "2000";
        const convId = await newConversation();
        const streamId = await run("think it over, review-stuck", convId, 75_000, ROOMY_MODEL);

        const taken = await recordsOf(convId);
        expect(taken.map((r) => [r.trigger, r.mode, r.action])).toEqual([
          ["time", "alongside", "steer"],
          ["time", "alongside", "answer"],
        ]);
        // Both replies were cut short before their call, as with a spare run slot.
        const rows = await rowsOf(convId);
        expect(rows.filter((r) => r.authorType === "tool")).toEqual([]);
        expect((await notesOf(convId)).map((n) => n.note?.action)).toEqual(["steer", "answer", "answer"]);
        expect(rows.at(-1)).toMatchObject({ authorType: "assistant", status: "complete" });
        expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
      } finally {
        await undo();
      }
    },
    90_000,
  );

  it(
    "never reviews or cuts a reply that is writing its answer, however long it takes",
    async () => {
      process.env.INFERENCE_MAX_CONCURRENT_RUNS = "2";
      resetSlotProbe();
      // A review is due after one second of work, a slot is spare, and the
      // reviewer would say stuck: everything that cut a thinking reply short.
      await setPrefs({ progressCheckMs: null, progressCheckSteps: 500 });
      process.env.PROGRESS_CHECK_MS = "1000";
      // The mock echoes its prompt at twenty milliseconds a word: six seconds
      // of answer, more of it than any review waits for, and never a thought.
      const prompt = `review-stuck review-brief ${Array.from({ length: 300 }, (_, i) => `item${String(i)}`.padEnd(100, "_")).join(" ")}`;
      const convId = await newConversation();
      const startedAt = Date.now();
      const streamId = await run(prompt, convId, 60_000, ROOMY_MODEL);
      expect(Date.now() - startedAt).toBeGreaterThan(4_000);

      const events = await eventsOf(streamId);
      expect(events.filter((e) => e.kind === "run.review.start")).toEqual([]);
      expect(await recordsOf(convId)).toEqual([]);
      expect(await notesOf(convId)).toEqual([]);
      // One reply, whole, and the run ended on it.
      const rows = await rowsOf(convId);
      expect(rows.filter((r) => r.authorType === "assistant")).toHaveLength(1);
      expect(rows.at(-1)).toMatchObject({ authorType: "assistant", status: "complete" });
      expect(textOf(rows.at(-1)?.content)).toContain("item299");
      expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
    },
    90_000,
  );

  it("still reviews a sub-agent whose user has turned reviews off", async () => {
    await setPrefs({ progressReview: false });
    useScenarios([
      {
        match: "parent hands off",
        steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "child review-stuck: dig in" } }],
        finalText: "[Mock] parent finished.\n",
      },
      { match: "child review-stuck", steps: steps(9), finalText: "[Mock] child never reached this.\n" },
    ]);
    const convId = await newConversation();
    await run("parent hands off", convId);

    const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
    // The setting is for runs its user is in. Nobody is in this one.
    expect((await notesOf(child.id)).map((n) => n.note?.action)).toEqual(["steer", "answer"]);
    expect((await rowsOf(child.id)).filter((r) => r.authorType === "tool")).toHaveLength(6);
  });

  it("still reviews a routine's run whose user has turned reviews off", async () => {
    await setPrefs({ progressReview: false });
    useScenarios([{ match: "review-stuck", steps: steps(12), finalText: "[Mock] never reached.\n" }]);
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "Routine: nightly", kind: "routine" }).returning();
    convIds.push(conv.id);
    const { streamId } = await startChatRun({ userId, content: "review-stuck: the nightly job", model: MODEL, conversationId: conv.id, recordUse: false });
    await waitFor("the run to register", () => getRunByConversation(conv.id) !== undefined);
    await waitFor("the run to end", () => getRunByConversation(conv.id) === undefined);

    expect(reviewsIn(await eventsOf(streamId)).map((e) => e.action)).toEqual(["steer", "answer"]);
    expect((await rowsOf(conv.id)).filter((r) => r.authorType === "tool")).toHaveLength(6);
  });

  it(
    "ends a sub-agent at its working-time ceiling, mid-reply, with reviews off and nothing found wrong",
    async () => {
      await setPrefs({ progressReview: false, progressCheckSteps: 500 });
      process.env.UNATTENDED_RUN_LIMIT_MS = "2000";
      useScenarios([
        {
          match: "parent hands off",
          steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "child take your time: dig in" } }],
          finalText: "[Mock] parent finished.\n",
        },
        { match: "child take your time", steps: steps(9), finalText: "[Mock] child never reached this.\n" },
      ]);
      const convId = await newConversation();
      const streamId = await run("parent hands off", convId, 60_000);

      const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
      const notes = await notesOf(child.id);
      expect(notes.map((n) => n.note?.action)).toEqual(["answer"]);
      expect(notes[0].note?.reason).toContain("the most a run nobody is watching gets");
      // Two seconds into its first eight-second reply: that reply was cut
      // short, and it ran nothing.
      const childRows = await rowsOf(child.id);
      expect(childRows.filter((r) => r.authorType === "tool")).toEqual([]);
      expect(childRows.filter((r) => r.lamport < notes[0].row.lamport).at(-1)).toMatchObject({ authorType: "assistant", status: "cancelled" });
      expect(childRows.at(-1)).toMatchObject({ authorType: "assistant", status: "complete" });
      // Nothing of it was written (the mock is slow to its first word), so a
      // client is told to drop it, not to show a blank stopped reply.
      const cutId = childRows.filter((r) => r.lamport < notes[0].row.lamport).at(-1)?.id;
      const childEvents = await eventsOf((await getStreamBroker().driver.listConvStreams(child.id))[0]);
      expect(childEvents.filter((e) => e.kind === "message.end" && e.message_id === cutId)).toEqual([
        { kind: "message.end", message_id: cutId, status: "cancelled", discard: true },
      ]);
      // The ceiling asked no model, and still leaves a record and a card: the
      // child's thread says why it ended. Under the child's own conversation.
      await waitFor("the ceiling's record", async () => (await recordsOf(child.id)).length === 1);
      const [record] = await recordsOf(child.id);
      expect(record).toMatchObject({ trigger: "limit", forced: true, mode: null, verdict: null, action: "answer", model: null, digest: "", inputTokens: null });
      expect(record.reason).toBe(notes[0].note?.reason);
      const childRun = (await getStreamBroker().driver.listConvStreams(child.id))[0];
      const ends = reviewsIn(await eventsOf(childRun));
      expect(ends).toHaveLength(1);
      expect(ends[0].review).toMatchObject({ id: record.id, trigger: "limit", forced: true, action: "answer" });
      expect(await recordsOf(convId)).toEqual([]);

      // Its parent, which a person started, has no ceiling and got the report.
      expect(await notesOf(convId)).toEqual([]);
      expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
      expect(textOf((await rowsOf(convId)).filter((r) => r.authorType === "assistant").at(-1)?.content)).toContain("parent finished");
    },
    90_000,
  );

  it(
    "sends a sub-agent that goes round in its answer another way, then ends it with what it has written",
    async () => {
      // One slot, and words from the start: no check can look at any of it.
      await setPrefs({ progressCheckSteps: 500 });
      process.env.UNATTENDED_REPLY_CHARS = "20000";
      useScenarios([
        {
          match: "parent hands off",
          steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "Go round in your answer." } }],
          finalText: "[Mock] parent finished.\n",
        },
      ]);
      const convId = await newConversation();
      const streamId = await run("parent hands off", convId, 60_000, ROOMY_MODEL);

      const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
      const notes = await notesOf(child.id);
      expect(notes.map((n) => n.note?.action)).toEqual(["steer", "answer"]);
      expect(notes[0].note?.reason).toContain("One reply ran to 20,000 characters");
      // What it had written goes with the note, since the reply itself is not replayed.
      expect(notes[0].note?.carried).toContain("roundround");
      const replies = (await rowsOf(child.id)).filter((r) => r.authorType === "assistant");
      expect(replies.map((r) => r.status)).toEqual(["cancelled", "cancelled", "complete"]);
      // Its answer goes round as well, with nothing watching: cut at the same
      // size, and kept as what it is.
      const answer = textOf(replies.at(-1)?.content);
      expect(answer.length).toBeGreaterThanOrEqual(20_000);
      expect(answer.length).toBeLessThan(21_000);
      // Which it says itself, live as it does later, and to the parent too.
      expect(answer.endsWith(REPLY_CUT_NOTE)).toBe(true);
      const childEvents = await eventsOf((await recordsOf(child.id))[0].runId);
      expect(childEvents.flatMap((e) => (e.kind === "text.delta" ? [e.text] : [])).join("").endsWith(REPLY_CUT_NOTE)).toBe(true);
      const report = (await rowsOf(convId)).find((r) => r.authorType === "tool")?.content as ContentBlock[];
      expect(report.map((b) => (b.kind === "tool_result" ? b.output : "")).join("")).toContain(REPLY_CUT_NOTE);
      const records = await recordsOf(child.id);
      expect(records.map((r) => [r.trigger, r.verdict, r.action, r.model, r.forced])).toEqual([
        ["in-reply", "stuck", "steer", null, false],
        ["in-reply", "stuck", "answer", null, false],
      ]);
      expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
      expect(textOf((await rowsOf(convId)).filter((r) => r.authorType === "assistant").at(-1)?.content)).toContain("parent finished");
    },
    90_000,
  );

  it("does not take calls written out as text for a sub-agent's answer when they are cut for their size", async () => {
    await setPrefs({ progressCheckSteps: 500 });
    process.env.UNATTENDED_REPLY_CHARS = "20000";
    useScenarios([
      {
        match: "parent hands off",
        steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "Go round in your answer, then spell the call out as text again and again." } }],
        finalText: "[Mock] parent finished.\n",
      },
    ]);
    const convId = await newConversation();
    await run("parent hands off", convId, 60_000, ROOMY_MODEL);

    const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
    const childRows = await rowsOf(child.id);
    // The mock took none of the prompt's words for a tool to call: one that
    // needs a sandbox starts a real one where there is an engine.
    expect(childRows.filter((r) => r.authorType === "tool")).toEqual([]);
    const spelled = childRows.filter((r) => r.authorType === "assistant" && textOf(r.content).startsWith("<tool_call>"));
    // Asked once more, as for any reply that is no answer, and neither is kept as one.
    expect(spelled.map((r) => r.status)).toEqual(["cancelled", "cancelled"]);
    for (const r of spelled) {
      expect(textOf(r.content).length).toBeGreaterThanOrEqual(20_000);
      expect(textOf(r.content)).not.toContain(REPLY_CUT_NOTE.trim());
    }
    expect((await notesOf(child.id)).map((n) => n.note?.action)).toEqual(["steer", "answer", "answer", "ended"]);
  }, 90_000);

  it.each([
    ["the schedule starts", true],
    ["a person asks for in it", false],
  ])("limits the size of a reply in a routine's conversation that %s: %s", async (_, scheduled) => {
    process.env.UNATTENDED_REPLY_CHARS = "2000";
    const [conv] = await db.insert(conversations).values({ ownerId: userId, title: "Routine: nightly", kind: "routine" }).returning();
    convIds.push(conv.id);
    const { streamId } = await startChatRun({ userId, content: "Go round in your answer.", model: ROOMY_MODEL, conversationId: conv.id, recordUse: false, ...(scheduled ? { localTime: "schedule" as const } : {}) });
    if (scheduled) await waitFor("the reply to be cut", async () => (await notesOf(conv.id)).length > 0, 30_000);
    else {
      // Long past the look that would have cut it, ten seconds in.
      await new Promise((r) => setTimeout(r, 14_000));
      const written = (await eventsOf(streamId)).flatMap((e) => (e.kind === "text.delta" ? [e.text] : [])).join("");
      expect(written.length).toBeGreaterThan(20_000);
      expect(await notesOf(conv.id)).toEqual([]);
      expect(await recordsOf(conv.id)).toEqual([]);
    }
    getRunByConversation(conv.id)?.abort.abort();
    await waitFor("the run to end", () => getRunByConversation(conv.id) === undefined);
  }, 60_000);

  it(
    "ends the card of a check still under way when a run is told to answer",
    async () => {
      // A slot for a check beside the child, which takes longer than the run.
      process.env.INFERENCE_MAX_CONCURRENT_RUNS = "3";
      resetSlotProbe();
      process.env.UNATTENDED_REPLY_CHARS = "20000";
      useScenarios([
        {
          match: "parent hands off",
          steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "child review-slow: go round in your answer." } }],
          finalText: "[Mock] parent finished.\n",
        },
        { match: "child review-slow", steps: steps(3), finalText: "[Mock] never written.\n" },
      ]);
      const convId = await newConversation();
      await run("parent hands off", convId, 60_000, ROOMY_MODEL);

      const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
      expect((await notesOf(child.id)).map((n) => n.note?.action)).toEqual(["steer", "answer"]);
      const records = await recordsOf(child.id);
      expect(records.map((r) => [r.trigger, r.verdict, r.action]).sort()).toEqual([
        ["in-reply", "stuck", "answer"],
        ["in-reply", "stuck", "steer"],
        ["steps", null, "none"],
      ]);
      const events = await eventsOf(records[0].runId);
      const at = (kind: string, id: string) => events.findIndex((e) => e.kind === kind && "review" in e && e.review?.id === id);
      const slow = records.find((r) => r.trigger === "steps")?.id ?? "";
      expect(at("run.review.end", slow)).toBeGreaterThan(at("run.review.start", slow));
      // Before the answer, and not when the run is over.
      expect(at("run.review.end", slow)).toBeLessThan(events.map((e) => e.kind).lastIndexOf("message.start"));
    },
    90_000,
  );

  it("lets a sub-agent finish when its reviews fail", async () => {
    useScenarios([
      {
        match: "parent hands off",
        steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "child review-garbage: dig in" } }],
        finalText: "[Mock] parent finished.\n",
      },
      { match: "child review-garbage", steps: steps(7), finalText: "[Mock] child finished its work.\n" },
    ]);
    const convId = await newConversation();
    const streamId = await run("parent hands off", convId);

    const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
    // A check that failed says nothing about the child, so its parent gets the
    // report of work that was done and not of work cut short.
    expect((await recordsOf(child.id)).map((r) => [r.verdict, r.action])).toEqual([[null, "none"], [null, "none"]]);
    expect(await notesOf(child.id)).toEqual([]);
    const childRows = await rowsOf(child.id);
    expect(childRows.filter((r) => r.authorType === "tool")).toHaveLength(7);
    expect(textOf(childRows.at(-1)?.content)).toContain("child finished its work");
    expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
  });

  it("tells the reviewer of the sub-agents that ran and not of the commands that were refused", async () => {
    await db.insert(commandRules).values({ userId, pattern: "touch *", action: "deny", source: "settings" });
    const bash = { tool: "bash", args: { command: "touch a.txt" } };
    const sub = { tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "look around" } };
    useScenarios([{ match: "review-stuck: hand off", steps: [...steps(3), sub, bash, bash, ...steps(3)], finalText: "[Mock] never reached.\n" }]);
    const convId = await newConversation();
    await run("review-stuck: hand off", convId);
    const [, second] = await recordsOf(convId);
    expect(second.digest).toContain("it also ran 1 sub-agent, and what those changed is not known here");
    // Both were refused by the rule, which the steps below it still show.
    expect(second.digest.match(/- bash /g)).toHaveLength(2);
  });

  it("redirects a stuck sub-agent, then has it report, and its parent carries on", async () => {
    useScenarios([
      {
        match: "parent hands off",
        steps: [{ tool: SUBAGENT_TOOL_NAME, args: { description: "Dig", prompt: "child review-stuck: dig in" } }],
        finalText: "[Mock] parent finished.\n",
      },
      { match: "child review-stuck", steps: steps(9), finalText: "[Mock] child never reached this.\n" },
    ]);
    const convId = await newConversation();
    const streamId = await run("parent hands off", convId);

    const [child] = await db.query.conversations.findMany({ where: eq(conversations.parentConversationId, convId) });
    expect(child).toBeDefined();
    // Warned like any run, and stopped once the warning led nowhere.
    const notes = await notesOf(child.id);
    expect(notes.map((n) => n.note?.action)).toEqual(["steer", "answer"]);
    expect((await rowsOf(child.id)).filter((r) => r.authorType === "tool")).toHaveLength(6);

    // The parent got the report and ended normally.
    expect((await getStreamBroker().getMeta(streamId))?.status).toBe("complete");
    const parentRows = await rowsOf(convId);
    expect(textOf(parentRows.filter((r) => r.authorType === "assistant").at(-1)?.content)).toContain("parent finished");
  });
});
