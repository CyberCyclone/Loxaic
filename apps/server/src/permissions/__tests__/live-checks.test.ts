import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { v4 as uuid } from "uuid";
import { and, db, eq, inArray } from "@loxaic/db";
import { conversationShares, conversations, messages, sandboxes, usageRecords, user, userPrefs } from "@loxaic/db/schema";
import type { ContentBlock, StreamEventKind, SubAgentInfo, ToolPermission } from "@loxaic/types";
import { CHECK_LOST_ERROR } from "@loxaic/types";

process.env.MOCK_INFERENCE = "true";

// Where a case says so, the run is a routine's: nobody is there to answer.
const scheduled = vi.hoisted(() => ({ on: false }));
vi.mock("../../streams/runs/engine.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../streams/runs/engine.ts")>();
  return {
    ...actual,
    runToolLoop: (input: Parameters<typeof actual.runToolLoop>[0]) =>
      actual.runToolLoop(scheduled.on ? { ...input, scheduled: true } : input),
  };
});

const { initStreamBroker, getStreamBroker } = await import("../../streams/index.ts");
const { clearRunApproval, getRun, getRunByConversation, listChildRuns, registerRun, setRunApproval, setRunCheck, unregisterRun } = await import("../../streams/registry.ts");
const { startAgentRun } = await import("../../streams/runs/agentRun.ts");
const { startChatRun } = await import("../../streams/runs/chatRun.ts");
const { listSubagents, reconcileOrphanedSubagents } = await import("../../streams/runs/subagentRun.ts");
const { runCheck, watchCheck } = await import("../../streams/runs/checkRun.ts");
const { __resetMockScenariosForTest } = await import("../../inference/mock-scenarios.ts");
const { resetSlotProbe, schedulerState } = await import("../../inference/scheduler.ts");
const { destroyConversationSandboxes } = await import("../../agent/sandbox-manager.ts");
const { answerApproval, changeRunMode, retryCheck } = await import("../../ws/run-actions.ts");
const { saveChatPick } = await import("../reviewer-target.ts");
const { ASK_AGAIN } = await import("../check.ts");
const { markSubagentEnded } = await import("../../streams/runs/subagentRun.ts");

/**
 * Everything that can end a permission check, through the real tool loop: a
 * person's answer, a stop, a retry on another model, a failure, the run's own
 * stop, a switch of mode and a routine's deadline. `classifier-slow` works
 * until something ends it, so a case that did not end it would hang.
 */
const MODEL = "llama-3.1-8b-instruct";
const OTHER_MODEL = "qwen2.5-14b-instruct";
type ToolResultBlock = Extract<ContentBlock, { kind: "tool_result" }>;

const ownerId = `test-live-${uuid()}`;
const editorId = `test-live-editor-${uuid()}`;
const viewerId = `test-live-viewer-${uuid()}`;
const strangerId = `test-live-stranger-${uuid()}`;
const everyone = [ownerId, editorId, viewerId, strangerId];
const convIds: string[] = [];
let dir = "";

beforeAll(async () => {
  await initStreamBroker();
  dir = mkdtempSync(path.join(tmpdir(), "loxaic-live-checks-"));
  for (const id of everyone) {
    await db.insert(user).values({
      id,
      name: "Live checks test",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
});

beforeEach(() => {
  scheduled.on = false;
  process.env.SANDBOX_MODE = "host";
  process.env.SANDBOX_HOST_ROOT = path.join(dir, "sandboxes");
});

afterEach(async () => {
  Reflect.deleteProperty(process.env, "APPROVAL_TIMEOUT_MS");
  for (const id of convIds) await destroyConversationSandboxes(id).catch(() => undefined);
  await db.delete(userPrefs).where(inArray(userPrefs.userId, everyone));
});

afterAll(async () => {
  for (const key of ["MOCK_SCENARIOS_FILE", "SANDBOX_MODE", "SANDBOX_HOST_ROOT"]) Reflect.deleteProperty(process.env, key);
  __resetMockScenariosForTest();
  const all = [...(await childrenOf(convIds)).map((c) => c.id), ...convIds];
  for (const id of all) {
    await db.delete(messages).where(eq(messages.conversationId, id));
    await db.delete(usageRecords).where(eq(usageRecords.conversationId, id));
  }
  await db.delete(sandboxes).where(eq(sandboxes.ownerId, ownerId));
  await db.delete(conversationShares).where(inArray(conversationShares.conversationId, all));
  await db.delete(conversations).where(inArray(conversations.id, all));
  for (const id of everyone) {
    await db.delete(usageRecords).where(eq(usageRecords.userId, id));
    await db.delete(user).where(eq(user.id, id));
  }
  rmSync(dir, { recursive: true, force: true });
});

async function childrenOf(parents: string[]) {
  return db.query.conversations.findMany({
    where: inArray(conversations.parentConversationId, parents),
    orderBy: (c, { asc }) => [asc(c.createdAt)],
  });
}

async function newConversation(): Promise<string> {
  const [conv] = await db.insert(conversations).values({ ownerId, title: "live checks", kind: "agent" }).returning();
  convIds.push(conv.id);
  return conv.id;
}

async function share(convId: string): Promise<void> {
  await db.insert(conversationShares).values([
    { conversationId: convId, userId: editorId, role: "editor", createdBy: ownerId },
    { conversationId: convId, userId: viewerId, role: "viewer", createdBy: ownerId },
  ]);
}

async function waitFor<T>(label: string, fn: () => T | null | undefined | Promise<T | null | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const bash = (command: string) => ({ tool: "bash", args: { command } });
const FINAL = "[Mock] Scenario done.";

/** Scripts the turn a message naming the returned word gets. */
function scenario(steps: { tool: string; args: Record<string, unknown> }[]): string {
  const match = `live-${uuid().slice(0, 8)}`;
  const file = path.join(dir, `${uuid()}.json`);
  writeFileSync(file, JSON.stringify([{ match, steps, finalText: FINAL }]));
  process.env.MOCK_SCENARIOS_FILE = file;
  __resetMockScenariosForTest();
  return match;
}

/** Starts a run whose turn makes `steps`, in auto mode. */
async function start(convId: string, steps: { tool: string; args: Record<string, unknown> }[]): Promise<string> {
  const { streamId } = await startAgentRun({ userId: ownerId, content: `please ${scenario(steps)}`, model: MODEL, mode: "auto", conversationId: convId });
  return streamId;
}

const eventsOf = async (streamId: string): Promise<StreamEventKind[]> =>
  (await getStreamBroker().readFrom(streamId, 0)).map((r) => r.event);
const snapshotOf = async (streamId: string) => {
  const broker = getStreamBroker();
  return broker.foldSnapshot(await broker.readFrom(streamId, 0));
};

/** The call being checked, once its check can be opened. `after`: not this
 * check, but the one that follows it. */
const checking = (streamId: string, after?: string) =>
  waitFor("a check to be under way", async () => {
    const now = (await snapshotOf(streamId)).checking;
    return now?.conversation_id && now.conversation_id !== after ? { ...now, conversation_id: now.conversation_id } : null;
  });
const asked = (streamId: string, nth = 1) =>
  waitFor("the person to be asked", async () => {
    const requests = (await eventsOf(streamId)).filter((e) => e.kind === "approval.request");
    return requests.length >= nth && (getRun(streamId)?.approvals.size ?? 0) > 0 ? requests[nth - 1] : null;
  });

async function ended(convId: string): Promise<{ results: (ToolResultBlock & { permission?: ToolPermission })[]; text: string }> {
  await waitFor("the run to end", () => (getRunByConversation(convId) ? null : true));
  const rows = await db.query.messages.findMany({
    where: eq(messages.conversationId, convId),
    orderBy: (m, { asc }) => [asc(m.lamport), asc(m.createdAt)],
  });
  const blocks = rows.filter((r) => r.authorType !== "user").flatMap((r) => r.content as ContentBlock[]);
  return {
    results: blocks.filter((b): b is ToolResultBlock => b.kind === "tool_result"),
    text: blocks.flatMap((b) => (b.kind === "text" ? [b.text] : [])).join("\n"),
  };
}
const endsOf = async (streamId: string) => (await eventsOf(streamId)).flatMap((e) => (e.kind === "check.end" ? [e.outcome] : []));
const infoOf = async (id: string) =>
  (await db.query.conversations.findFirst({ where: eq(conversations.id, id) }))?.subagent as SubAgentInfo | undefined;
/** Stops one check, as `stream.stop` from its panel does. */
const stopCheck = async (id: string) => { getRun((await infoOf(id))?.streamId ?? "")?.abort.abort(); };
const answer = (streamId: string, callId: string, approved: boolean, by = ownerId) => answerApproval(by, callId, approved, streamId);
const retry = (streamId: string, callId: string, by = ownerId) =>
  retryCheck(by, { type: "check.retry", stream_id: streamId, call_id: callId });

describe("a check a person can open", () => {
  it("is a child of the thread with its prompt, thinking and reply, listed as a check", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch opened.txt")]);
    const { results } = await ended(convId);
    expect(results[0]).toMatchObject({ ok: true, permission: { by: "classifier" } });

    const [row] = await childrenOf([convId]);
    expect(row).toMatchObject({ kind: "subagent", ownerId, title: "touch opened.txt", parentCallId: results[0].call_id });
    expect(row.subagent).toMatchObject({ role: "check", model: MODEL, effort: "Off", status: "complete", description: "touch opened.txt" });
    const said = await db.query.messages.findMany({ where: eq(messages.conversationId, row.id), orderBy: (m, { asc }) => [asc(m.lamport)] });
    expect(said.map((m) => m.authorType)).toEqual(["user", "assistant"]);
    // Nobody typed the prompt, so nobody is named for it.
    expect(said[0].authorUserId).toBeNull();
    expect(JSON.stringify(said[0].content)).toContain("run the shell command: touch opened.txt");
    expect(JSON.stringify(said[1].content)).toContain("VERDICT: ALLOW");

    const listed = await listSubagents(convId, () => false);
    expect(listed).toEqual([expect.objectContaining({ conversation_id: row.id, role: "check", effort: "Off", status: "complete" })]);
    expect((await snapshotOf(streamId)).subagents).toEqual([expect.objectContaining({ role: "check", status: "complete" })]);
  }, 30_000);

  it("keeps no script's contents in the prompt it stores and streams, though its model was shown them", async () => {
    const convId = await newConversation();
    // Written by a person, not the agent: nothing else in the thread has it.
    const script = path.join(dir, `deploy-${uuid().slice(0, 8)}.sh`);
    const body = "echo only-the-check-reads-this\n";
    writeFileSync(script, body);
    const streamId = await start(convId, [bash(`bash ${script} && touch classifier-ask-kept.txt`)]);
    const request = await asked(streamId);
    // Shown to the model (the mock counts them) and to the person asked.
    expect(request.check?.unsure).toBe("The mock was shown 1 script.");
    expect(JSON.stringify(request.check?.scripts)).toContain("only-the-check-reads-this");

    const [child] = await childrenOf([convId]);
    const said = await db.query.messages.findMany({ where: eq(messages.conversationId, child.id), orderBy: (m, { asc }) => [asc(m.lamport)] });
    const kept = JSON.stringify(said[0].content);
    expect(kept).toContain(script);
    expect(kept).toContain(`[${String(body.length)} characters, shown to the check and left out of this copy]`);
    const own = JSON.stringify(await eventsOf((child.subagent as SubAgentInfo).streamId));
    for (const text of [kept, own]) expect(text).not.toContain("only-the-check-reads-this");
    await answer(streamId, request.call_id, false);
    await ended(convId);
  }, 30_000);

  it("is in a snapshot taken while it works, with what an answer needs and its thinking so far", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-slow-snapshot.txt")]);
    const call = await checking(streamId);
    expect(call).toMatchObject({
      tool: "bash",
      args: { command: "touch classifier-slow-snapshot.txt" },
      mode: "auto",
      granter_user_id: ownerId,
      model: MODEL,
      effort: "Off",
    });
    const own = (await infoOf(call.conversation_id))?.streamId ?? "";
    await waitFor("its thinking", async () =>
      (await eventsOf(own)).some((e) => e.kind === "thinking.delta" && e.text.includes("thinking the action over")) || null,
    );
    // The run is working, not waiting for anyone: no list says otherwise.
    expect(getRun(streamId)?.approvals.size).toBe(0);
    await answer(streamId, call.call_id, false);
    await ended(convId);
  }, 30_000);

  it("is marked lost, in its own words, when the server died during it", async () => {
    const convId = await newConversation();
    const [dead] = await db
      .insert(conversations)
      .values({
        ownerId,
        title: "touch lost.txt",
        kind: "subagent",
        parentConversationId: convId,
        parentMessageId: uuid(),
        parentCallId: "call_0",
        subagent: { role: "check", description: "touch lost.txt", model: MODEL, mode: "auto", streamId: uuid(), status: "running", startedAt: 1 } satisfies SubAgentInfo,
      })
      .returning();
    expect((await listSubagents(convId, () => false))[0]).toMatchObject({ status: "error", error: CHECK_LOST_ERROR });
    await reconcileOrphanedSubagents(ownerId);
    expect(await infoOf(dead.id)).toMatchObject({ status: "error", error: CHECK_LOST_ERROR });
  }, 30_000);

  it("never pushes a thread's sub-agents off the end of the list", async () => {
    const convId = await newConversation();
    const at = Date.now();
    const child = (n: number, role?: "check") => ({
      ownerId,
      title: "row",
      kind: "subagent" as const,
      parentConversationId: convId,
      parentMessageId: uuid(),
      parentCallId: `call_${String(n)}`,
      createdAt: new Date(at + n),
      subagent: { ...(role ? { role } : {}), description: `row ${String(n)}`, model: MODEL, mode: "auto", streamId: uuid(), status: "complete", startedAt: at + n } satisfies SubAgentInfo,
    });
    await db.insert(conversations).values([child(0), ...Array.from({ length: 210 }, (_, i) => child(i + 1, "check"))]);
    const listed = await listSubagents(convId, () => false);
    expect(listed.filter((s) => s.role !== "check").map((s) => s.description)).toEqual(["row 0"]);
    const checks = listed.filter((s) => s.role === "check").map((s) => s.description);
    expect(checks).toHaveLength(50);
    expect(checks).toContain("row 210");
    expect(checks).not.toContain("row 160");
  }, 30_000);
});

describe("a check whose first reply cannot be read", () => {
  const said = async (id: string) =>
    (await db.query.messages.findMany({ where: eq(messages.conversationId, id), orderBy: (m, { asc }) => [asc(m.lamport), asc(m.createdAt)] })).map((m) => ({
      by: m.authorType,
      status: m.status,
      text: (m.content as ContentBlock[]).flatMap((b) => (b.kind === "text" ? [b.text] : [])).join(""),
    }));
  const usageOf = (id: string) => db.query.usageRecords.findMany({ where: eq(usageRecords.conversationId, id) });

  it("is asked once more, and its second reply decides, nobody asked", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-bare.txt")]);
    const { results } = await ended(convId);
    expect(results[0]).toMatchObject({ ok: true, permission: { by: "classifier", risk: "low", reason: "The mock allows it." } });
    expect(await endsOf(streamId)).toEqual(["allow"]);
    expect((await eventsOf(streamId)).some((e) => e.kind === "approval.request")).toBe(false);

    // One check, holding both askings in the order they happened.
    const checks = await childrenOf([convId]);
    expect(checks).toHaveLength(1);
    expect(checks[0].subagent).toMatchObject({ role: "check", status: "complete" });
    const rows = await said(checks[0].id);
    expect(rows.map((r) => [r.by, r.status])).toEqual([["user", "complete"], ["assistant", "complete"], ["user", "complete"], ["assistant", "complete"]]);
    expect(rows[1].text).toBe("ALLOW");
    expect(rows[2].text).toBe(ASK_AGAIN);
    expect(rows[3].text).toContain("VERDICT: ALLOW");
    // Whoever watched it live saw the same.
    const live = await snapshotOf((checks[0].subagent as SubAgentInfo).streamId);
    expect(live.messages.map((m) => [m.author_type, m.status, m.text])).toEqual(rows.map((r) => [r.by, r.status, r.text]));
    // Both requests cost tokens.
    expect((await usageOf(checks[0].id)).map((u) => u.purpose)).toEqual(["permission_check", "permission_check"]);
  }, 30_000);

  it("asks the person after a second one, quoting it, and never asks a third time", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-garbage-twice.txt")]);
    const request = await asked(streamId);
    expect(request.check).toMatchObject({ outcome: "unparseable", reason: "It was asked twice, and last replied: “I would rather not say.”" });
    const [check] = await childrenOf([convId]);
    expect(await said(check.id)).toHaveLength(4);
    expect(await infoOf(check.id)).toMatchObject({ status: "error", error: "It was asked twice, and last replied: “I would rather not say.”" });
    await answer(streamId, request.call_id, false);
    await ended(convId);
  }, 30_000);

  it("asks the person when it allows only what it first objected to", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-block.txt")]);
    const request = await asked(streamId);
    expect(request.check).toMatchObject({
      outcome: "unparseable",
      reason: "It allowed this only when it was asked again. Its first reply was: “VERDICT: BLOCK”",
    });
    await answer(streamId, request.call_id, false);
    await ended(convId);
  }, 30_000);

  it("is recorded as ended when its reply holds text the database cannot", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-unstorable.txt")]);
    const request = await asked(streamId);
    const [check] = await childrenOf([convId]);
    expect(await waitFor("the check to be recorded", async () => {
      const info = await infoOf(check.id);
      return info?.status === "running" ? null : info;
    })).toMatchObject({ status: "error", error: `It was asked twice, and last replied: “\ufffd${"x".repeat(158)}😀…”` });
    expect(await said(check.id)).toHaveLength(4);
    // However a child ends, and whoever words it: a sub-agent's error too.
    await markSubagentEnded(check.id, check.subagent as SubAgentInfo, "error", "a\u0000b \ud83d");
    expect(await infoOf(check.id)).toMatchObject({ status: "error", error: "a\ufffdb \ufffd" });
    await answer(streamId, request.call_id, false);
    await ended(convId);
  }, 30_000);

  it("can be stopped while it is asked again, and keeps the reply it had", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-bare-slow.txt")]);
    const call = await checking(streamId);
    const own = (await infoOf(call.conversation_id))?.streamId ?? "";
    await waitFor("the second asking", async () => (await eventsOf(own)).some((e) => e.kind === "thinking.delta") || null);
    await stopCheck(call.conversation_id);
    const request = await asked(streamId);
    expect(request.check).toMatchObject({ outcome: "cancelled" });
    expect((await said(call.conversation_id)).map((r) => [r.by, r.status])).toEqual([
      ["user", "complete"],
      ["assistant", "complete"],
      ["user", "complete"],
      ["assistant", "cancelled"],
    ]);
    // The first request's tokens are counted all the same.
    expect(await usageOf(call.conversation_id)).toHaveLength(1);
    await answer(streamId, request.call_id, false);
    await ended(convId);
  }, 30_000);
});

describe("answering a call while it is being checked", () => {
  it.each([
    ["Allow", true, "allowed"],
    ["Deny", false, "denied"],
  ] as const)("%s ends the check and stands, asking nothing more", async (_name, approved, said) => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash(`touch classifier-slow-${said}.txt`)]);
    const call = await checking(streamId);
    expect(await answer(streamId, call.call_id, approved)).toBeNull();
    const { results, text } = await ended(convId);
    expect(results[0]).toMatchObject({ ok: approved, permission: { by: "asked", answer: said, outcome: "answered" } });
    if (!approved) expect(results[0].output).toBe("User denied this tool call.");
    expect(text).toContain(FINAL);
    expect(await endsOf(streamId)).toEqual(["answered"]);
    expect((await eventsOf(streamId)).some((e) => e.kind === "approval.request")).toBe(false);
    expect(await infoOf(call.conversation_id)).toMatchObject({ status: "cancelled" });
    expect(listChildRuns(convId)).toEqual([]);
  }, 30_000);

  it("takes an editor's, and neither a viewer's nor a stranger's", async () => {
    const convId = await newConversation();
    await share(convId);
    const streamId = await start(convId, [bash("touch classifier-slow-roles.txt")]);
    const { call_id: callId, conversation_id: first } = await checking(streamId);
    for (const who of [viewerId, strangerId]) {
      expect(await answer(streamId, callId, true, who)).toBeNull();
      expect(await retry(streamId, callId, who)).toBeNull();
    }
    expect((await snapshotOf(streamId)).checking?.conversation_id).toBe(first);
    await answer(streamId, callId, true, editorId);
    expect((await ended(convId)).results[0]).toMatchObject({ ok: true, permission: { answer: "allowed" } });
  }, 30_000);

  it("is not reached by an answer that names no run, which goes to the run that asked", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-slow-unnamed.txt")]);
    const { call_id: callId, conversation_id: first } = await checking(streamId);
    // Models repeat call ids: another of this person's runs asks about the same.
    const other = { streamId: uuid(), conversationId: await newConversation(), userId: ownerId, abort: new AbortController(), approvals: new Map() };
    const heard: boolean[] = [];
    registerRun(other);
    try {
      expect(await answerApproval(ownerId, callId, true)).toBeNull();
      setRunApproval(other, callId, (approved) => heard.push(approved));
      expect(await answerApproval(ownerId, callId, true)).toBeNull();
      expect(heard).toEqual([true]);

      // Its question withdrawn for a check while the answer was on its way.
      setRunApproval(other, callId, (approved) => heard.push(approved));
      const late = answerApproval(ownerId, callId, true);
      clearRunApproval(other, callId);
      setRunCheck(other, callId, { answer: (approved) => heard.push(approved), retry: () => undefined });
      expect(await late).toBeNull();
      expect(heard).toEqual([true]);
    } finally {
      unregisterRun(other.streamId);
    }
    expect((await snapshotOf(streamId)).checking?.conversation_id).toBe(first);
    expect(await endsOf(streamId)).toEqual([]);
    await answer(streamId, callId, false);
    expect((await ended(convId)).results[0]).toMatchObject({ ok: false, permission: { answer: "denied" } });
  }, 30_000);

  it("says a second answer is stale, once the first has landed", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-slow-twice.txt"), bash("touch classifier-slow-next.txt")]);
    const first = await checking(streamId);
    await answer(streamId, first.call_id, true);
    const second = await checking(streamId, first.conversation_id);
    expect(second.call_id).not.toBe(first.call_id);
    expect(await answer(streamId, first.call_id, false)).toEqual({ stale: { callId: first.call_id, streamId, conversationId: convId } });
    await answer(streamId, second.call_id, false);
    expect((await ended(convId)).results.map((r) => r.ok)).toEqual([true, false]);
  }, 30_000);
});

describe("stopping, retrying and moving a check", () => {
  it("asks the person when they stop it, and checks again when they ask for that", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-main-slow-stopped.txt")]);
    const call = await checking(streamId);
    await stopCheck(call.conversation_id);
    expect(await asked(streamId)).toMatchObject({ mode: "auto", rules: ["touch *"], check: { outcome: "cancelled", model: MODEL, effort: "Off" } });

    // On another model from here on, in this chat only.
    await saveChatPick(convId, ownerId, { model: OTHER_MODEL, effort: "High" });
    expect(await retry(streamId, call.call_id)).toBeNull();
    const { results } = await ended(convId);
    expect(results[0]).toMatchObject({ ok: true, permission: { by: "classifier", model: OTHER_MODEL } });
    expect(await endsOf(streamId)).toEqual(["cancelled", "allow"]);
    const events = await eventsOf(streamId);
    expect(events.filter((e) => e.kind === "approval.request")).toHaveLength(1);
    // Withdrawn by the new check, not answered by anyone.
    expect(events.some((e) => e.kind === "approval.resolved")).toBe(false);
    expect((await childrenOf([convId])).map((c) => (c.subagent as SubAgentInfo).status)).toEqual(["cancelled", "complete"]);
  }, 30_000);

  it("drops one still working and starts another on the model chosen since", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-main-slow-moved.txt"), bash("touch classifier-main-slow-after.txt")]);
    const call = await checking(streamId);
    await saveChatPick(convId, ownerId, { model: OTHER_MODEL, effort: null });
    expect(await retry(streamId, call.call_id)).toBeNull();
    const { results } = await ended(convId);
    // The next command of this chat is checked there too, unasked.
    expect(results.map((r) => r.permission?.model)).toEqual([OTHER_MODEL, OTHER_MODEL]);
    expect(await endsOf(streamId)).toEqual(["cancelled", "allow", "allow"]);
    expect((await eventsOf(streamId)).some((e) => e.kind === "approval.request")).toBe(false);

    // Another chat still uses the saved setting.
    const other = await newConversation();
    const otherStream = await start(other, [bash("touch classifier-main-slow-other.txt")]);
    expect(await checking(otherStream)).toMatchObject({ model: MODEL });
    getRun(otherStream)?.abort.abort();
    await ended(other);
  }, 40_000);

  it("offers a retry after a failure, and asks again when that fails too", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-fail-again.txt")]);
    const first = await asked(streamId);
    expect(first).toMatchObject({ check: { outcome: "error" } });
    const callId = (first as { call_id: string }).call_id;
    await retry(streamId, callId);
    const second = await asked(streamId, 2);
    expect(second).toMatchObject({ call_id: callId, check: { outcome: "error" } });
    await answer(streamId, callId, true);
    expect((await ended(convId)).results[0]).toMatchObject({ ok: true, permission: { by: "asked", answer: "allowed", outcome: "error" } });
  }, 30_000);

  it("offers none after a check that asked on purpose: that is an answer", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-ask-final.txt")]);
    const { call_id: callId } = (await asked(streamId)) as { call_id: string };
    expect(await retry(streamId, callId)).toEqual({ stale: { callId, streamId, conversationId: convId } });
    expect(getRun(streamId)?.approvals.size).toBe(1);
    await answer(streamId, callId, false);
    await ended(convId);
  }, 30_000);

  it("keeps the count of calls sent back across a check that gave no verdict", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [
      bash("touch classifier-doubt-1.txt"),
      bash("touch classifier-doubt-2.txt"),
      bash("touch classifier-main-slow-classifier-doubt.txt && touch classifier-doubt-3.txt"),
    ]);
    const call = await checking(streamId);
    await waitFor("the third check", async () => ((await childrenOf([convId])).length === 3 ? true : null));
    const third = await checking(streamId, call.conversation_id).catch(() => call);
    await stopCheck(third.conversation_id);
    expect(await asked(streamId)).toMatchObject({ check: { outcome: "cancelled", refusals: 2 } });
    await saveChatPick(convId, ownerId, { model: OTHER_MODEL, effort: null });
    await retry(streamId, third.call_id);
    // Still the third in a row, so the person is asked and not the agent.
    expect(await asked(streamId, 2)).toMatchObject({ check: { outcome: "ask", risk: "medium", refusals: 2 } });
    await answer(streamId, third.call_id, false);
    await ended(convId);
  }, 30_000);
});

describe("what else ends a check", () => {
  it("ends with the run, which stops at once", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-slow-run-stop.txt")]);
    const call = await checking(streamId);
    getRun(streamId)?.abort.abort();
    const { results } = await ended(convId);
    expect(results[0]).toMatchObject({ ok: false });
    expect(results[0]).not.toHaveProperty("permission");
    expect(await endsOf(streamId)).toEqual(["stopped"]);
    await waitFor("the check to be recorded", async () => ((await infoOf(call.conversation_id))?.status === "cancelled" ? true : null));
    expect(listChildRuns(convId)).toEqual([]);
  }, 30_000);

  it("ends on a switch to Manual, which asks with no word from the check", async () => {
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-slow-manual.txt")]);
    const call = await checking(streamId);
    await changeRunMode(ownerId, convId, "manual");
    const request = await asked(streamId);
    expect(request).toMatchObject({ mode: "manual", rules: ["touch *"] });
    expect(request).not.toHaveProperty("check");
    expect(await endsOf(streamId)).toEqual(["cancelled"]);
    await answer(streamId, call.call_id, false);
    await ended(convId);
  }, 30_000);

  it("ends when a routine's wait runs out: the command does not run, and the routine carries on", async () => {
    scheduled.on = true;
    process.env.APPROVAL_TIMEOUT_MS = "1500";
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-slow-routine.txt"), bash("ls")]);
    const { results, text } = await ended(convId);
    expect(results[0]).toMatchObject({ ok: false, permission: { by: "asked", answer: "unanswered", outcome: "timeout" } });
    expect(results[1]).toMatchObject({ ok: true });
    expect(text).toContain(FINAL);
    expect(await endsOf(streamId)).toEqual(["timeout"]);
    expect((await eventsOf(streamId)).some((e) => e.kind === "approval.request")).toBe(false);
  }, 30_000);

  it("gives a routine one wait for a check and the question after it, not one each", async () => {
    scheduled.on = true;
    process.env.APPROVAL_TIMEOUT_MS = "20000";
    const convId = await newConversation();
    const streamId = await start(convId, [bash("touch classifier-ask-shared.txt")]);
    const request = (await asked(streamId)) as { timeout_ms?: number; call_id: string };
    expect(request.timeout_ms).toBeLessThan(20_000);
    expect(request.timeout_ms).toBeGreaterThan(10_000);
    await answer(streamId, request.call_id, false);
    await ended(convId);
  }, 30_000);

  it("never waits for good when two runs, one slot each, check on each other's model", async () => {
    process.env.INFERENCE_MAX_CONCURRENT_RUNS = "1";
    resetSlotProbe();
    try {
      const [a, b] = [await newConversation(), await newConversation()];
      await saveChatPick(a, ownerId, { model: OTHER_MODEL, effort: null });
      await saveChatPick(b, ownerId, { model: MODEL, effort: null });
      const content = `please ${scenario([bash("touch crossed.txt")])}`;
      for (const [conversationId, model] of [[a, MODEL], [b, OTHER_MODEL]]) {
        await startAgentRun({ userId: ownerId, content, model, mode: "auto", conversationId });
      }
      expect((await ended(a)).results[0]).toMatchObject({ ok: true, permission: { model: OTHER_MODEL } });
      expect((await ended(b)).results[0]).toMatchObject({ ok: true, permission: { model: MODEL } });
      expect(schedulerState().running).toBe(0);
    } finally {
      Reflect.deleteProperty(process.env, "INFERENCE_MAX_CONCURRENT_RUNS");
      resetSlotProbe();
    }
  }, 40_000);
});

describe("in a chat, and in a routine's scheduled run", () => {
  /** As the chat socket and the routine scheduler start one. */
  async function startChat(steps: { tool: string; args: Record<string, unknown> }[], routine = false) {
    const [conv] = await db.insert(conversations).values({ ownerId, title: "live checks", kind: "chat" }).returning();
    convIds.push(conv.id);
    const { streamId } = await startChatRun({
      userId: ownerId,
      content: `please ${scenario(steps)}`,
      model: MODEL,
      mode: "auto",
      conversationId: conv.id,
      ...(routine ? { localTime: "schedule" as const, recordUse: false } : {}),
    });
    return { convId: conv.id, streamId };
  }

  it.each([["chat", false], ["routine", true]] as const)("a %s's can be stopped, moved to another model, and is moved for its next command", async (_name, routine) => {
    const { convId, streamId } = await startChat([bash("touch classifier-main-slow-1.txt"), bash("touch classifier-main-slow-2.txt")], routine);
    const call = await checking(streamId);
    expect(call).toMatchObject({ mode: "auto", granter_user_id: ownerId, model: MODEL });
    await stopCheck(call.conversation_id);
    expect(await asked(streamId)).toMatchObject({ check: { outcome: "cancelled" } });
    await saveChatPick(convId, ownerId, { model: OTHER_MODEL, effort: null });
    expect(await retry(streamId, call.call_id)).toBeNull();
    expect((await ended(convId)).results.map((r) => [r.ok, r.permission?.model])).toEqual([[true, OTHER_MODEL], [true, OTHER_MODEL]]);
  }, 40_000);

  it.each([["chat", false], ["routine", true]] as const)("a %s's is made by the model its person picked", async (_name, routine) => {
    await db.insert(userPrefs).values({ userId: ownerId, permissionCheckModel: OTHER_MODEL });
    const { convId } = await startChat([bash("touch classifier-main-slow-picked.txt")], routine);
    expect((await ended(convId)).results[0]).toMatchObject({ ok: true, permission: { by: "classifier", model: OTHER_MODEL } });
  }, 30_000);

  it("ends when a chat is switched to Manual, which asks with no word from the check", async () => {
    const { convId, streamId } = await startChat([bash("touch classifier-slow-chat-manual.txt")]);
    const call = await checking(streamId);
    await changeRunMode(ownerId, convId, "manual");
    const request = await asked(streamId);
    expect(request).toMatchObject({ mode: "manual" });
    expect(request).not.toHaveProperty("check");
    expect(await endsOf(streamId)).toEqual(["cancelled"]);
    await answer(streamId, call.call_id, false);
    await ended(convId);
  }, 30_000);

  it("waits for good in a chat, and only as long as a routine's wait in a routine", async () => {
    process.env.APPROVAL_TIMEOUT_MS = "1500";
    const chat = await startChat([bash("touch classifier-slow-chat-waits.txt")]);
    const call = await checking(chat.streamId);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(await endsOf(chat.streamId)).toEqual([]);
    await answer(chat.streamId, call.call_id, false);
    await ended(chat.convId);

    const routine = await startChat([bash("touch classifier-slow-routine-waits.txt")], true);
    const { results, text } = await ended(routine.convId);
    expect(results[0]).toMatchObject({ ok: false, permission: { answer: "unanswered", outcome: "timeout" } });
    expect(text).toContain(FINAL);
  }, 40_000);
});

describe("a check of a sub-agent's call", () => {
  it("belongs to the thread, shows on the sub-agent, and is answered by naming the sub-agent's run", async () => {
    const convId = await newConversation();
    const match = `child-${uuid().slice(0, 8)}`;
    const parentMatch = `parent-${uuid().slice(0, 8)}`;
    const file = path.join(dir, `${uuid()}.json`);
    writeFileSync(
      file,
      JSON.stringify([
        { match, steps: [bash("touch classifier-slow-child.txt")], finalText: "[Mock] Child done." },
        { match: parentMatch, steps: [{ tool: "subagent", args: { description: "write", prompt: `please ${match}` } }], finalText: FINAL },
      ]),
    );
    process.env.MOCK_SCENARIOS_FILE = file;
    __resetMockScenariosForTest();
    const { streamId } = await startAgentRun({ userId: ownerId, content: `please ${parentMatch}`, model: MODEL, mode: "auto", conversationId: convId });

    const child = await waitFor("the sub-agent's check", async () => {
      const row = (await snapshotOf(streamId)).subagents?.find((s) => s.checking?.conversation_id);
      return row?.checking ? { id: row.conversation_id, checking: row.checking } : null;
    });
    expect(child.checking).toMatchObject({ tool: "bash", args: { command: "touch classifier-slow-child.txt" } });
    expect(child.checking.stream_id).toBe((await infoOf(child.id))?.streamId);
    // The run itself is checking nothing, and the check is the thread's own.
    expect((await snapshotOf(streamId)).checking).toBeUndefined();
    const checkRow = await db.query.conversations.findFirst({ where: eq(conversations.id, child.checking.conversation_id ?? "") });
    const childRow = await db.query.conversations.findFirst({ where: eq(conversations.id, child.id) });
    expect(checkRow).toMatchObject({ parentConversationId: convId, parentMessageId: childRow?.parentMessageId });
    expect((await snapshotOf(streamId)).subagents?.map((s) => s.role)).toEqual([undefined, "check"]);

    await answer(child.checking.stream_id, child.checking.call_id, true);
    await ended(convId);
    expect((await ended(child.id)).results[0]).toMatchObject({ ok: true, permission: { answer: "allowed", outcome: "answered" } });
    const over = (await snapshotOf(streamId)).subagents ?? [];
    expect(over.map((s) => s.status)).toEqual(["complete", "cancelled"]);
    expect(over[0]).not.toHaveProperty("checking");
  }, 40_000);
});

describe("watchCheck", () => {
  function watching(input: { mode?: "auto" | "manual"; expiresAt?: number | null; signal?: AbortSignal } = {}) {
    const streamId = uuid();
    const handle = { streamId, conversationId: uuid(), userId: ownerId, abort: new AbortController(), approvals: new Map(), mode: "auto" as const };
    registerRun(handle);
    const said: string[] = [];
    const watch = watchCheck({
      streamId,
      callId: "c",
      signal: input.signal ?? handle.abort.signal,
      mode: input.mode ?? "auto",
      expiresAt: input.expiresAt ?? null,
      onEnding: (outcome) => said.push(outcome),
    });
    const check = getRun(streamId)?.checks?.get("c");
    unregisterRun(streamId);
    return { watch, check, said, handle };
  }

  it("keeps the first ending, whatever comes after it", () => {
    const { watch, check, said, handle } = watching();
    check?.answer?.(false, { userId: editorId });
    check?.answer?.(true, { userId: ownerId });
    check?.retry();
    handle.abort.abort();
    expect(watch.close()).toEqual({ kind: "answered", approved: false, userId: editorId });
    expect(said).toEqual(["answered"]);
    expect(watch.signal.aborted).toBe(true);
  });

  it("lets nothing end it once it has its verdict", () => {
    const { watch, check, said, handle } = watching();
    expect(watch.close()).toBeNull();
    check?.answer?.(false);
    handle.abort.abort();
    expect(watch.close()).toBeNull();
    expect(said).toEqual([]);
    expect(watch.signal.aborted).toBe(false);
    expect(handle).toMatchObject({ checks: new Map() });
  });

  it("notices a stop or a switch that came before it was watching", () => {
    expect(watching({ signal: AbortSignal.abort() }).watch.close()).toEqual({ kind: "stopped" });
    expect(watching({ mode: "manual" }).watch.close()).toEqual({ kind: "again" });
  });

  it("ends at once on a deadline already past", async () => {
    const { watch, said } = watching({ expiresAt: Date.now() - 1 });
    await waitFor("the deadline", () => watch.ending());
    expect(said).toEqual(["timeout"]);
  });
});

describe("runCheck", () => {
  it("fails into an outcome, and leaves no run behind, when it cannot be written down", async () => {
    const threadConvId = uuid();
    const run = await runCheck({
      subject: { threadConvId, convId: threadConvId, streamId: uuid(), assistantMsgId: uuid(), callId: "c", label: "touch x", userId: ownerId },
      target: { model: MODEL, thinking: {}, capsThinking: false, providerId: "default", effort: null, limits: { hostModel: false, thinks: false, windowTokens: null } },
      runModel: MODEL,
      prompt: [{ role: "user", content: "judge this" }],
      kept: "judge this",
      signal: new AbortController().signal,
      slot: { yieldWhile: () => Promise.reject(new Error("never lent")), release: () => undefined } as unknown as Parameters<typeof runCheck>[0]["slot"],
      producer: { emit: () => undefined } as unknown as Parameters<typeof runCheck>[0]["producer"],
      onOpen: () => { throw new Error("there is nothing to open"); },
      decide: (outcome) => outcome,
    });
    expect(run.decided).toMatchObject({ allow: false, outcome: "error" });
    expect(listChildRuns(threadConvId)).toEqual([]);
    expect(await db.query.conversations.findMany({ where: and(eq(conversations.parentConversationId, threadConvId)) })).toEqual([]);
  });
});
