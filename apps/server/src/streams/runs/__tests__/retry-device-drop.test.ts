import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { v4 as uuid } from "uuid";
import { asc, db, eq, inArray } from "@loxaic/db";
import { conversations, devices, messages, usageRecords, user } from "@loxaic/db/schema";
import { RUN_CONTINUE_NUDGE } from "@loxaic/types";
import { NODE_PROTOCOL_VERSION, type HostToNode, type NodeCallMessage } from "../../../node/protocol.ts";

/**
 * The case Retry is for: a run on a device's model whose machine drops in the
 * middle (a laptop's lid, its network), after steps it finished. Driven by
 * the real trigger: a node played over a real socket that closes it while it
 * owes the run an answer. Then the machine comes back, and Retry carries on
 * from the steps instead of answering the message again.
 */
const run = uuid().slice(0, 8);
const OWNER = `retry-drop-${run}`;

vi.mock("../../../auth/middleware", () => ({
  resolveSessionFromToken: (token: string) => Promise.resolve({ user: { id: token } }),
}));

process.env.MOCK_INFERENCE = "";
process.env.NODE_PING_MS = "300";

const { nodeWsHandler } = await import("../../../ws/node.ts");
const registry = await import("../../../devices/registry.ts");
const store = await import("../../../devices/store.ts");
const { initStreamBroker } = await import("../../index.ts");
const { getRunByConversation } = await import("../../registry.ts");
const { startChatRun, retryChatRun } = await import("../chatRun.ts");

const MODEL = "e2e/device-qwen:Q4_K_M";
const nodeModel = {
  id: MODEL,
  display_name: "Device Qwen",
  quant: "Q4_K_M",
  format: "gguf",
  context_tokens: 16384,
  max_context_tokens: 32768,
  loaded_context_tokens: 16384,
  context_source: "loaded",
  loaded: true,
  loading: false,
  pinned: false,
  thinking: null,
  vision: false,
};

const result = (text: string, toolCalls: unknown[] = []) => ({
  text,
  content: text,
  toolCalls,
  finishReason: toolCalls.length ? "tool_calls" : "stop",
  ttftMs: 5,
  totalMs: 10,
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  timings: null,
  cachedTokens: 0,
  promptTps: null,
  genTps: 50,
});

type Answer = (call: NodeCallMessage, ws: WebSocket) => void;

/** Answers with `text` (and the tool calls), as a node streaming a reply. */
const reply = (text: string, toolCalls: unknown[] = []): Answer => (call, ws) => {
  ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: text } }));
  ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "done", result: result(text, toolCalls) } }));
  ws.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: null }));
};

let app: FastifyInstance;
let port: number;
const convIds: string[] = [];
let answers: Answer[] = [];
let ref = "";

async function connect(): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/node?token=${OWNER}`);
  await new Promise((r) => ws.once("open", r));
  const welcomed = new Promise<{ deviceId: string; slug: string }>((resolve) => {
    ws.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as HostToNode;
      if (msg.type === "welcome") resolve(msg);
      else if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      else if (msg.type === "call" && msg.method === "complete") {
        const answer = answers.shift();
        if (!answer) throw new Error("the node was asked more than the test expected");
        answer(msg, ws);
      }
    });
  });
  ws.send(JSON.stringify({ type: "hello", version: NODE_PROTOCOL_VERSION, nodeId: `inst-${run}`, name: "Desktop", platform: "win32", slots: 1, models: [nodeModel] }));
  const { deviceId, slug } = await welcomed;
  await store.updateDevice(deviceId, { shared: false, adminDisabled: false });
  ref = `${slug}::${MODEL}`;
  return ws;
}

async function waitForRun(convId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (getRunByConversation(convId)) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the run to end");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const rowsOf = (convId: string) =>
  db.select().from(messages).where(eq(messages.conversationId, convId)).orderBy(asc(messages.lamport), asc(messages.createdAt));

beforeAll(async () => {
  process.env.DELETED_CHAT_RETENTION_ENABLED = "false";
  await initStreamBroker();
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  app = Fastify();
  await app.register(websocket);
  nodeWsHandler(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  delete process.env.DELETED_CHAT_RETENTION_ENABLED;
  await app.close();
  registry.__resetNodeRegistryForTest();
  store.__resetDeviceCacheForTest();
  for (const id of convIds) {
    await db.delete(messages).where(eq(messages.conversationId, id));
    await db.delete(conversations).where(eq(conversations.id, id));
  }
  await db.delete(usageRecords).where(eq(usageRecords.userId, OWNER));
  await db.delete(devices).where(inArray(devices.userId, [OWNER]));
  await db.delete(user).where(eq(user.id, OWNER));
});

describe("a device that drops mid-run", () => {
  it("leaves a failed reply after the finished steps, and Retry carries on from them", async () => {
    const ws = await connect();
    const callId = `call_${run}`;
    answers = [
      // The first step: a tool call, which runs and finishes.
      reply("Looking first.", [{ id: callId, type: "function", function: { name: "todo_write", arguments: JSON.stringify({ todos: [] }) } }]),
      // The second request finds the machine gone: its socket closes while
      // the run waits for the answer.
      (_call, socket) => { socket.terminate(); },
    ];
    const started = await startChatRun({ userId: OWNER, content: "how long is a day on mars", model: ref });
    const convId = started.conversationId;
    convIds.push(convId);
    await waitForRun(convId);
    expect(ws.readyState).not.toBe(WebSocket.OPEN);

    const failed = await rowsOf(convId);
    // The step it finished, then a reply that failed (not stopped): what the
    // person sees under the run, with Retry.
    expect(failed.map((r) => [r.authorType, r.status])).toEqual([
      ["user", "complete"],
      ["assistant", "complete"],
      ["tool", "complete"],
      ["assistant", "error"],
    ]);
    expect(failed[3].error).toContain("not connected");

    // The machine is back.
    await connect();
    answers = [reply("A day on Mars is 24 h 37 min.")];
    const retried = await retryChatRun({ userId: OWNER, conversationId: convId, model: ref });
    await waitForRun(convId);

    const rows = await rowsOf(convId);
    // The step stays; only the failed reply went, and the run carried on.
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(failed.slice(0, 3).map((r) => r.id));
    expect(rows.some((r) => r.id === failed[3].id)).toBe(false);
    expect(rows[3]).toMatchObject({ id: retried.userMessageId, authorUserId: null, content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] });
    expect(rows[4]).toMatchObject({ authorType: "assistant", status: "complete", content: [{ kind: "text", text: "A day on Mars is 24 h 37 min." }] });
    expect(rows).toHaveLength(5);
  });
});
