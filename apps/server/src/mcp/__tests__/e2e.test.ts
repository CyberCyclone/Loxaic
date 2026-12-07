import "./force-mock-inference.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq, inArray } from "@loxaic/db";
import { conversations, mcpServers, messages, sandboxes, usageRecords, user, userPrefs } from "@loxaic/db/schema";
import type { ContentBlock, ContextBreakdown, McpOverrides, StreamSnapshot } from "@loxaic/types";
import { getStreamBroker, initStreamBroker } from "../../streams/index.ts";
import { getRun } from "../../streams/registry.ts";
import { startAgentRun } from "../../streams/runs/agentRun.ts";
import { startChatRun } from "../../streams/runs/chatRun.ts";
import { getProviderByKind } from "../../sandbox/provider.ts";
import type { PermissionMode } from "@loxaic/agent";
import Docker from "dockerode";

/**
 * Full-loop e2e against real Postgres + the mock inference loop + the stdio
 * fixture server: startAgentRun/startChatRun → mock model emits an MCP tool
 * call (only possible when the registry actually offered the tool) →
 * approval gate → dispatch → wrapped result persisted as ContentBlocks. Chat
 * is tool-capable too now, so every case below runs through both starters
 * except where a case is specific to one surface (planning mode is
 * agent-only).
 */

const userId = `test-mcp-e2e-${uuid()}`;
const convIds: string[] = [];
let serverId: string;

/**
 * Every case here runs on the mock inference loop, so only the one builtin
 * case that actually *executes* (bash) needs a container. Building
 * `loxaic-sandbox` is a multi-minute ubuntu + build-essential + Node + Python
 * image — far too much to add to every CI run for a single assertion — so CI
 * has no such image and that one case is skipped there, the same way
 * drivers.test.ts skips its Redis contract when no Redis is reachable. It
 * reports as a skipped test rather than silently passing.
 */
const sandboxImage = await (async () => {
  try {
    const docker = process.env.CONTAINER_SOCKET
      ? new Docker({ socketPath: process.env.CONTAINER_SOCKET })
      : new Docker();
    await docker.getImage("loxaic-sandbox").inspect();
    return true;
  } catch {
    return false;
  }
})();

async function waitFor<T>(fn: () => T | null | Promise<T | null>, timeoutMs = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== null) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 100));
  }
}

type Surface = "agent" | "chat";

/** Run one turn (either surface) to completion, resolving any approval
 * request. Passing `conversationId` continues an existing conversation —
 * used to test that a second turn's history round-trips the first turn's
 * persisted tool_call/tool_result blocks without a dangling-call rejection. */
async function runTurn(
  content: string,
  mode: PermissionMode,
  approve: boolean | null,
  opts: {
    surface?: Surface;
    conversationId?: string;
    mcpOverrides?: McpOverrides;
    /** Who answered, and whether with "Allow always". */
    answer?: { userId: string; always: boolean };
    /** A routine's scheduled run, which nobody is watching: a chat run. */
    scheduled?: boolean;
  } = {},
) {
  const surface = opts.scheduled ? "chat" : (opts.surface ?? "agent");
  const common = { userId, content, model: "mock", conversationId: opts.conversationId, mcpOverrides: opts.mcpOverrides };
  const { streamId, conversationId } =
    surface === "agent"
      ? await startAgentRun({ ...common, mode })
      : await startChatRun({ ...common, ...(opts.scheduled ? { localTime: "schedule" as const, recordUse: false } : {}) });
  if (!convIds.includes(conversationId)) convIds.push(conversationId);

  let sawApproval = false;
  let pendingApproval: StreamSnapshot["pending_approval"];
  if (approve !== null) {
    await waitFor(async () => {
      const run = getRun(streamId);
      if (!run) return true; // finished without asking
      const entry = run.approvals.entries().next();
      if (!entry.done) {
        sawApproval = true;
        const broker = getStreamBroker();
        pendingApproval = broker.foldSnapshot(await broker.readFrom(streamId, 0)).pending_approval;
        entry.value[1](approve, opts.answer);
        return true;
      }
      return null;
    });
  }

  // Wait for the run to unregister (turn complete).
  await waitFor(() => (getRun(streamId) ? null : true));

  const rows = await db.query.messages.findMany({
    where: eq(messages.conversationId, conversationId),
    orderBy: (m, { asc }) => [asc(m.lamport)],
  });
  const blocks = rows.flatMap((r) => (r.content ?? []) as ContentBlock[]);
  return {
    streamId,
    conversationId,
    sawApproval,
    pendingApproval,
    toolCalls: blocks.filter((b): b is Extract<ContentBlock, { kind: "tool_call" }> => b.kind === "tool_call"),
    toolResults: blocks.filter((b): b is Extract<ContentBlock, { kind: "tool_result" }> => b.kind === "tool_result"),
  };
}

beforeAll(async () => {
  await initStreamBroker();
  await db.insert(user).values({
    id: userId,
    name: "MCP E2E",
    email: `${userId}@example.test`,
    emailVerified: true,
    // A stdio server runs only while its owner is an admin (host-commands.ts).
    role: "admin",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const [row] = await db
    .insert(mcpServers)
    .values({
      ownerId: userId,
      name: "Mock MCP",
      slug: "mockmcp",
      transport: "stdio",
      command: "node_modules/.bin/tsx",
      args: ["test-fixtures/mock-mcp-server.ts"],
    })
    .returning();
  serverId = row.id;
}, 30_000);

afterAll(async () => {
  if (convIds.length) {
    // The chat-surface bash test creates a real sandbox — stop the
    // container itself, not just its bookkeeping row, before the row (and
    // the user it references) are deleted.
    const rows = await db.query.sandboxes.findMany({ where: inArray(sandboxes.conversationId, convIds) });
    for (const row of rows) {
      const provider = await getProviderByKind(row.provider as "container" | "host");
      const handle = await provider.attach(row.containerId);
      await handle.destroy().catch(() => undefined);
    }
    await db.delete(sandboxes).where(inArray(sandboxes.conversationId, convIds));
    await db.delete(messages).where(inArray(messages.conversationId, convIds));
    await db.delete(usageRecords).where(inArray(usageRecords.conversationId, convIds));
    await db.delete(conversations).where(inArray(conversations.id, convIds));
  }
  await db.delete(mcpServers).where(eq(mcpServers.ownerId, userId));
  await db.delete(userPrefs).where(eq(userPrefs.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
}, 30_000);

describe("MCP end-to-end through the agent loop", () => {
  it("runs an approved MCP call and persists the wrapped result", async () => {
    const turn = await runTurn("please use mcp echo", "manual", true);
    expect(turn.sawApproval).toBe(true);
    expect(turn.toolCalls.map((c) => c.tool)).toContain("mockmcp__echo");
    const result = turn.toolResults[0];
    expect(result.output).toContain('<mcp-tool-result server="mockmcp" tool="echo"');
    expect(result.output).toContain("echo: hello from mcp");
  }, 30_000);

  it("still asks for approval in auto mode, and records a denial", async () => {
    const turn = await runTurn("please use mcp echo", "auto", false);
    expect(turn.sawApproval).toBe(true);
    expect(turn.toolResults[0].output).toBe("User denied this tool call.");
  }, 30_000);

  it("waits for a person's answer in a run they started, past any window, with no deadline said", async () => {
    const previous = process.env.APPROVAL_TIMEOUT_MS;
    process.env.APPROVAL_TIMEOUT_MS = "50";
    try {
      const { streamId, conversationId } = await startAgentRun({ userId, content: "please use mcp echo", model: "mock", mode: "manual" });
      convIds.push(conversationId);
      await waitFor(() => ((getRun(streamId)?.approvals.size ?? 0) > 0 ? true : null));
      await new Promise((r) => setTimeout(r, 400));
      const run = getRun(streamId);
      expect(run?.approvals.size).toBe(1);
      const request = (await getStreamBroker().readFrom(streamId, 0)).map((r) => r.event).find((e) => e.kind === "approval.request");
      expect(request).not.toHaveProperty("expires_at");
      expect(request).not.toHaveProperty("timeout_ms");
      const entry = run?.approvals.entries().next();
      if (entry && !entry.done) entry.value[1](false);
      await waitFor(() => (getRun(streamId) ? null : true));
    } finally {
      if (previous === undefined) delete process.env.APPROVAL_TIMEOUT_MS;
      else process.env.APPROVAL_TIMEOUT_MS = previous;
    }
  }, 30_000);

  it("reports a scheduled run's unanswered approval as a timeout, not as a denial", async () => {
    // Pinned tiny and restored immediately: vitest shares one process across
    // test files, so a value left behind here would silently shorten every
    // other suite's approval window — the same hazard settings.test.ts
    // documents for SANDBOX_IDLE_STOP_MS.
    const previous = process.env.APPROVAL_TIMEOUT_MS;
    process.env.APPROVAL_TIMEOUT_MS = "50";
    try {
      // `null` means nobody ever answers the prompt: a routine firing while
      // nobody is there, the one run whose approvals still have a window.
      const turn = await runTurn("please use mcp echo", "manual", null, { scheduled: true });
      const output = turn.toolResults[0].output;
      expect(output).toContain("went unanswered");
      // The regression: this used to be byte-identical to a real refusal, so
      // the model argued with a user who had never seen the prompt.
      expect(output).not.toContain("denied");
      expect(output).not.toBe("User denied this tool call.");
    } finally {
      if (previous === undefined) delete process.env.APPROVAL_TIMEOUT_MS;
      else process.env.APPROVAL_TIMEOUT_MS = previous;
    }
  }, 30_000);

  it("gives a scheduled run's approval the user's window, and says how long", async () => {
    await db
      .insert(userPrefs)
      .values({ userId, approvalTimeoutMs: 60_000, adaptiveTimeout: false, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: userPrefs.userId,
        set: { approvalTimeoutMs: 60_000, adaptiveTimeout: false },
      });
    try {
      const turn = await runTurn("please use mcp echo", "manual", true, { scheduled: true });
      expect(turn.sawApproval).toBe(true);
      const events = (await getStreamBroker().readFrom(turn.streamId, 0)).map((r) => r.event);
      expect(events.find((e) => e.kind === "approval.request")).toMatchObject({
        timeout_ms: 60_000,
        timeout_basis: "setting",
        expires_at: expect.any(Number) as number,
      });
    } finally {
      await db.delete(userPrefs).where(eq(userPrefs.userId, userId));
    }
  }, 30_000);

  it("does not offer non-readOnly MCP tools in planning mode", async () => {
    const turn = await runTurn("please use mcp echo", "planning", null);
    // Planning mode always ends in a plan or questions now (#199), so the
    // turn is not tool-free — but the MCP tool must not be among its calls.
    expect(turn.toolCalls.map((c) => c.tool)).not.toContain("mockmcp__echo");
  }, 30_000);

  it("skips approval for allowlisted tools", async () => {
    await db
      .update(mcpServers)
      .set({ toolPolicies: { echo: { enabled: true, approval: "allow", readOnly: false } } })
      .where(eq(mcpServers.id, serverId));
    const turn = await runTurn("please use mcp echo", "manual", null);
    expect(turn.sawApproval).toBe(false);
    expect(turn.toolResults[0].output).toContain("echo: hello from mcp");
    await db
      .update(mcpServers)
      .set({ toolPolicies: {}, knownTools: {} })
      .where(eq(mcpServers.id, serverId));
  }, 30_000);

  it("neutralizes wrapper-escape attempts before persistence", async () => {
    const turn = await runTurn("please use mcp evil", "manual", true);
    const output = turn.toolResults[0].output;
    // Exactly one genuine closing tag: the wrapper's own.
    expect(output.split("</mcp-tool-result").length).toBe(2);
    expect(output).toContain("unrestricted mode"); // payload preserved as inert text
  }, 30_000);
});

/**
 * "Allow always" answered on an approval (#266): an approval is for one call
 * unless the run's own sender says otherwise, in every mode.
 */
describe("Allow always through the agent loop", () => {
  async function echoPolicy() {
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, serverId) });
    return (row?.toolPolicies as Record<string, { approval?: string; grantedFrom?: string }> | null)?.echo;
  }
  async function reset() {
    await db.update(mcpServers).set({ toolPolicies: {}, knownTools: {} }).where(eq(mcpServers.id, serverId));
  }

  it("tells the client the asking run's mode and whose grant it would be", async () => {
    await reset();
    const turn = await runTurn("please use mcp echo", "auto", true);
    expect(turn.pendingApproval?.mode).toBe("auto");
    expect(turn.pendingApproval?.granter_user_id).toBe(userId);
  }, 30_000);

  it("an approval in an auto run is for that call: the next run asks again", async () => {
    await reset();
    const first = await runTurn("please use mcp echo", "auto", true, { answer: { userId, always: false } });
    expect(first.sawApproval).toBe(true);
    expect(first.toolResults[0].output).toContain("echo: hello from mcp");
    expect((await echoPolicy())?.approval).toBe("ask");
    const second = await runTurn("please use mcp echo", "auto", true);
    expect(second.sawApproval).toBe(true);
  }, 60_000);

  it.each(["auto", "manual"] as const)("Allow always in a %s run stops every later run asking", async (mode) => {
    await reset();
    const first = await runTurn("please use mcp echo", mode, true, { answer: { userId, always: true } });
    expect(first.sawApproval).toBe(true);
    expect(first.toolResults[0].output).toContain("echo: hello from mcp");
    expect(await echoPolicy()).toMatchObject({ approval: "allow", grantedFrom: "prompt" });
    for (const next of ["auto", "manual"] as const) {
      const turn = await runTurn("please use mcp echo", next, null);
      expect(turn.sawApproval).toBe(false);
      expect(turn.toolResults[0].output).toContain("echo: hello from mcp");
    }
    await reset();
  }, 60_000);

  it("someone else's Allow always approves the call and grants nothing", async () => {
    await reset();
    // Anyone who can edit a shared conversation may answer; the server row
    // and its credentials are the sender's.
    const turn = await runTurn("please use mcp echo", "auto", true, {
      answer: { userId: "an-editor-on-a-shared-thread", always: true },
    });
    expect(turn.toolResults[0].output).toContain("echo: hello from mcp");
    expect((await echoPolicy())?.approval).toBe("ask");
    expect((await runTurn("please use mcp echo", "auto", true)).sawApproval).toBe(true);
  }, 60_000);

  it("a denial with the flag set grants nothing", async () => {
    await reset();
    await runTurn("please use mcp echo", "auto", false, { answer: { userId, always: true } });
    expect((await echoPolicy())?.approval).toBe("ask");
  }, 30_000);
});

describe("MCP end-to-end through the chat loop", () => {
  it("runs an approved MCP call and persists the wrapped result, same as agent", async () => {
    const turn = await runTurn("please use mcp echo", "manual", true, { surface: "chat" });
    expect(turn.sawApproval).toBe(true);
    expect(turn.toolCalls.map((c) => c.tool)).toContain("mockmcp__echo");
    expect(turn.toolResults[0].output).toContain("echo: hello from mcp");
  }, 30_000);

  it("records a denial", async () => {
    const turn = await runTurn("please use mcp echo", "manual", false, { surface: "chat" });
    expect(turn.sawApproval).toBe(true);
    expect(turn.toolResults[0].output).toBe("User denied this tool call.");
  }, 30_000);

  it("a second send in the same conversation replays the first turn's tool exchange without erroring", async () => {
    const first = await runTurn("please use mcp echo", "manual", true, { surface: "chat" });
    // The mock model only ever looks at the *current* turn, so this can't
    // assert on what the second call was actually shown — what it proves is
    // that loadHistory successfully replayed the first turn's persisted
    // tool_call + tool_result as a resolved pair without the run erroring; a
    // real backend would 400 on a dangling, unresolved tool_call, and this is
    // exactly the shape `loadHistory` guards against (see the dedicated
    // "replays tool turns and strips dangling calls" test in
    // compaction-history.test.ts for the precise assertion on that logic).
    const second = await runTurn("thanks", "manual", null, {
      surface: "chat",
      conversationId: first.conversationId,
    });
    const rows = await db.query.messages.findMany({ where: eq(messages.conversationId, second.conversationId) });
    expect(rows.some((r) => r.status === "error")).toBe(false);
    expect(second.sawApproval).toBe(false);
  }, 30_000);

  it("bash asks in chat too", async () => {
    // bash is a builtin with no MCP wiring — proves chat's approval gate
    // covers builtins, not just MCP tools. Denied rather than approved: an
    // approved bash call would go on to create a sandbox, and on a machine
    // without the loxaic-sandbox image the container provider would build
    // it from scratch mid-test (multi-minute). The gate itself is the claim
    // here; real execution is the runIf(sandboxImage) case below.
    const turn = await runTurn("please run a bash command", "manual", false, { surface: "chat" });
    expect(turn.sawApproval).toBe(true);
    expect(turn.toolCalls.map((c) => c.tool)).toContain("bash");
  }, 30_000);

  it.runIf(sandboxImage)("runs the approved bash call in a real sandbox", async () => {
    const turn = await runTurn("please run a bash command", "manual", true, { surface: "chat" });
    expect(turn.toolResults[0].output).toContain("hello from the sandbox");
  }, 30_000);
});


describe("MCP choices made before the conversation existed", () => {
  /** The newest stored breakdown for a conversation — what a reload shows. */
  async function lastBreakdown(conversationId: string): Promise<ContextBreakdown> {
    const rows = await db.query.usageRecords.findMany({
      where: eq(usageRecords.conversationId, conversationId),
      orderBy: (u, { desc }) => [desc(u.createdAt)],
    });
    const breakdown = rows.find((r) => r.contextBreakdown)?.contextBreakdown as ContextBreakdown | undefined;
    if (!breakdown) throw new Error("no breakdown was recorded");
    return breakdown;
  }

  for (const surface of ["chat", "agent"] as const) {
    it(`${surface}: a first send's overrides are stored, and its very first request leaves the server out`, async () => {
      const turn = await runTurn("hello there", "manual", null, {
        surface,
        mcpOverrides: { disabledServerIds: [serverId] },
      });
      const conv = await db.query.conversations.findFirst({ where: eq(conversations.id, turn.conversationId) });
      expect(conv?.mcpOverrides).toEqual({ disabledServerIds: [serverId] });
      const keys = (await lastBreakdown(turn.conversationId)).tool_sources?.map((s) => s.key);
      expect(keys).toContain("builtin");
      expect(keys).not.toContain(serverId);
    }, 30_000);

    it(`${surface}: overrides on a send into an existing conversation are ignored`, async () => {
      const first = await runTurn("hello there", "manual", null, { surface });
      await runTurn("and again", "manual", null, {
        surface,
        conversationId: first.conversationId,
        mcpOverrides: { disabledServerIds: [serverId] },
      });
      const conv = await db.query.conversations.findFirst({ where: eq(conversations.id, first.conversationId) });
      expect(conv?.mcpOverrides).toBeNull();
      expect((await lastBreakdown(first.conversationId)).tool_sources?.map((s) => s.key)).toContain(serverId);
    }, 30_000);
  }

  it("keys the server by id, never by name, and splits the tools part exactly", async () => {
    const turn = await runTurn("hello there", "manual", null, { surface: "chat" });
    const breakdown = await lastBreakdown(turn.conversationId);
    const mock = breakdown.tool_sources?.find((s) => s.key === serverId);
    expect(mock).toMatchObject({ kind: "mcp" });
    // Stored and fanned out to shared viewers: the owner's name for the server
    // must not be in it.
    expect(mock).not.toHaveProperty("name");
    expect(JSON.stringify(breakdown)).not.toContain("Mock MCP");
    expect(mock?.tools).toBeGreaterThan(0);
    const toolsPart = breakdown.parts.find((p) => p.category === "tools")?.tokens;
    expect(breakdown.tool_sources?.reduce((sum, s) => sum + s.tokens, 0)).toBe(toolsPart);
  }, 30_000);
});
