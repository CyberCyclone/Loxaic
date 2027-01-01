import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { v4 as uuid } from "uuid";
import { db, inArray } from "@loxaic/db";
import { devices, user } from "@loxaic/db/schema";
import { NODE_PROTOCOL_VERSION, type HostToNode, type NodeCallMessage } from "../../node/protocol.ts";

/**
 * A device's models used through the host (#371): `streamCompletion`, the
 * pre-flight checks, the listing and the scheduler, against a node played by
 * this test over a real socket and the real database. Only the session lookup
 * is stubbed: a token is the user id it stands for.
 */
const run = uuid().slice(0, 8);
const OWNER = `devprov-owner-${run}`;
const OTHER = `devprov-other-${run}`;
const USERS = [OWNER, OTHER];

vi.mock("../../auth/middleware", () => ({
  resolveSessionFromToken: (token: string) => Promise.resolve({ user: { id: token } }),
}));

process.env.MOCK_INFERENCE = "";
process.env.NODE_PING_MS = "300";

const { nodeWsHandler } = await import("../../ws/node.ts");
const registry = await import("../../devices/registry.ts");
const store = await import("../../devices/store.ts");
const { streamCompletion } = await import("../provider.ts");
const { assertModelUsable, assertModelResolvable, isOnOthersDevice, modelSupportsImages } = await import("../providers.ts");
const { runPermissionCheck } = await import("../../permissions/check.ts");
type ModelRefError = import("../providers.ts").ModelRefError;
const { listBackendModels, getModelInfo, modelRunInfo } = await import("../models.ts");
const { __resetSchedulerForTest, acquireRunSlot, resolveMaxConcurrent, schedulerState, tryAcquireReviewLane, tryAcquireRunSlot } =
  await import("../scheduler.ts");
const { ContextOverflowError } = await import("../context-overflow.ts");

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
  vision: true,
};

const doneResult = {
  text: "Hi there",
  content: "Hi there",
  toolCalls: [],
  finishReason: "stop",
  ttftMs: 12,
  totalMs: 40,
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  timings: null,
  cachedTokens: 0,
  promptTps: null,
  genTps: 50,
};

let app: FastifyInstance;
let port: number;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  await db.insert(user).values(
    USERS.map((id) => ({ id, name: id === OWNER ? "Owner" : "Other", email: `${id}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() })),
  );
  app = Fastify();
  await app.register(websocket);
  nodeWsHandler(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  await db.delete(devices).where(inArray(devices.userId, USERS));
  await db.delete(user).where(inArray(user.id, USERS));
});

type Answer = (call: NodeCallMessage, ws: WebSocket) => void;

/** The default node: streams "Hi there" and finishes. */
const answerHi: Answer = (call, ws) => {
  ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "Hi " } }));
  ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "there" } }));
  ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "done", result: doneResult } }));
  ws.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: null }));
};

let answer: Answer = answerHi;
let calls: NodeCallMessage[] = [];
let ws: WebSocket;
let deviceId = "";
let slug = "";
let ref = "";

async function connect(): Promise<void> {
  ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/node?token=${OWNER}`);
  sockets.push(ws);
  await new Promise((r) => ws.once("open", r));
  const welcomed = new Promise<{ deviceId: string; slug: string }>((resolve) => {
    ws.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as HostToNode;
      if (msg.type === "welcome") resolve(msg);
      else if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      else if (msg.type === "call") {
        calls.push(msg);
        answer(msg, ws);
      }
    });
  });
  ws.send(JSON.stringify({ type: "hello", version: NODE_PROTOCOL_VERSION, nodeId: `inst-${run}`, name: "Owner Laptop", platform: "darwin", slots: 3, models: [nodeModel] }));
  ({ deviceId, slug } = await welcomed);
  ref = `${slug}::${MODEL}`;
}

beforeEach(async () => {
  answer = answerHi;
  calls = [];
  await connect();
  await store.updateDevice(deviceId, { shared: false, adminDisabled: false });
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  await new Promise((r) => setTimeout(r, 30));
  registry.__resetNodeRegistryForTest();
  store.__resetDeviceCacheForTest();
});

async function collect(stream: AsyncIterable<{ type: string }>) {
  const out: { type: string }[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

const msgs = [{ role: "user" as const, content: "Hello" }];

describe("a device's model through the host", () => {
  it("is listed to its owner only, until shared", async () => {
    const mine = (await listBackendModels(OWNER)).find((m) => m.id === ref);
    expect(mine).toMatchObject({ location: "device", provider_id: `device:${deviceId}`, host_name: "Owner Laptop", device_instance_id: `inst-${run}` });
    expect((await listBackendModels(OTHER)).some((m) => m.id === ref)).toBe(false);
    await store.updateDevice(deviceId, { shared: true });
    const theirs = (await listBackendModels(OTHER)).find((m) => m.id === ref);
    expect(theirs).toMatchObject({ device_owner_name: "Owner" });
    expect(theirs?.device_instance_id).toBeUndefined();
  });

  it("streams a reply through the device, without the conversation id or slot", async () => {
    const events = await collect(streamCompletion(ref, msgs, { userId: OWNER, conversationId: "c1", slotId: 2, reportProgress: true }));
    expect(events.map((e) => e.type)).toEqual(["delta", "delta", "done"]);
    expect(calls).toHaveLength(1);
    const params = calls[0].params as Record<string, unknown>;
    expect(params.model).toBe(MODEL);
    expect(params.reportProgress).toBe(true);
    expect(params).not.toHaveProperty("conversationId");
    expect(params).not.toHaveProperty("slotId");
  });

  it("is refused to anyone it is not shared with, to the server, and to a request that names nobody", async () => {
    await expect(assertModelUsable(ref, { userId: OTHER })).rejects.toMatchObject({ code: "unknown_provider" });
    await expect(assertModelResolvable(ref, "server")).rejects.toMatchObject({ code: "device_unavailable" });
    await expect(collect(streamCompletion(ref, msgs, { userId: OTHER }))).rejects.toMatchObject({ code: "unknown_provider" });
    await expect(collect(streamCompletion(ref, msgs, {}))).rejects.toMatchObject({ code: "device_unavailable" });
    expect(calls).toHaveLength(0);
    await expect(assertModelUsable(ref, { userId: OWNER })).resolves.toBeUndefined();
  });

  it("stops serving someone the request after the owner unshares, mid-run", async () => {
    await store.updateDevice(deviceId, { shared: true });
    await collect(streamCompletion(ref, msgs, { userId: OTHER }));
    await store.updateDevice(deviceId, { shared: false });
    await expect(collect(streamCompletion(ref, msgs, { userId: OTHER }))).rejects.toMatchObject({ code: "unknown_provider" });
  });

  it("answers someone else's private device exactly as a slug nothing holds", async () => {
    const [slug] = ref.split("::");
    const refusal = (r: string) => assertModelUsable(r, { userId: OTHER }).then(() => null, (e: unknown) => e as ModelRefError);
    const missing = await refusal(`no-such-${slug}::${MODEL}`);
    const theirs = await refusal(ref);
    expect({ code: theirs?.code, message: theirs?.message.replace(slug, "SLUG") }).toEqual({
      code: missing?.code,
      message: missing?.message.replace(`no-such-${slug}`, "SLUG"),
    });
  });

  it("stops everyone, its owner too, once an admin switches it off", async () => {
    await store.updateDevice(deviceId, { adminDisabled: true });
    await expect(assertModelUsable(ref, { userId: OWNER })).rejects.toMatchObject({ code: "device_unavailable" });
    expect((await listBackendModels(OWNER)).some((m) => m.id === ref)).toBe(false);
  });

  it("fails at once when the device is not connected, and lists its models greyed to its owner only", async () => {
    await store.updateDevice(deviceId, { shared: true });
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    await expect(assertModelUsable(ref, { userId: OWNER })).rejects.toMatchObject({ code: "device_offline" });
    const started = Date.now();
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toThrow(/not connected right now/);
    expect(Date.now() - started).toBeLessThan(500);
    expect((await listBackendModels(OWNER, { includeOffline: true })).find((m) => m.id === ref)).toMatchObject({ offline: true, loaded: false });
    expect((await listBackendModels(OTHER, { includeOffline: true })).some((m) => m.id === ref)).toBe(false);
    // A client that does not ask for them (one that predates `offline`, and
    // would offer them as usable) is not sent them.
    expect((await listBackendModels(OWNER)).some((m) => m.id === ref)).toBe(false);
  });

  it("fails a reply in flight when the device goes away", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "Hi" } }));
      setTimeout(() => { socket.close(); }, 20);
    };
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toThrow(/not connected right now/);
  });

  it("turns the device's context overflow into the one the engine compacts on", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: false, error: "Too long.", code: "context_overflow" }));
    };
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toBeInstanceOf(ContextOverflowError);
  });

  it("ends a reply that carries anything a model could not have sent", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "cache", cache: { step: "restored" } } }));
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: null }));
    };
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toThrow(/not part of a reply/);
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: null }));
    };
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toThrow(/before it was finished/);
  });

  it("passes on only the progress fields it checked", async () => {
    answer = (call, socket) => {
      const progress = { total_tokens: 10, cached_tokens: 0, processed_tokens: 5, elapsed_ms: 3, remaining_ms: null, blob: "x".repeat(1000), nested: { a: 1 } };
      socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "progress", progress } }));
      answerHi(call, socket);
    };
    const events = await collect(streamCompletion(ref, msgs, { userId: OWNER }));
    expect(events[0]).toEqual({
      type: "progress",
      progress: { total_tokens: 10, cached_tokens: 0, processed_tokens: 5, elapsed_ms: 3, remaining_ms: null },
    });
  });

  it("refuses anything after a reply's done", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "done", result: doneResult } }));
      socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "more" } }));
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: null }));
    };
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toThrow(/not part of a reply/);
  });

  it("treats the device stopping a reply itself as a failure, not as the person pressing Stop", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: false, error: "Cancelled.", code: "aborted" }));
    };
    const err = await collect(streamCompletion(ref, msgs, { userId: OWNER })).then(() => null, (e: unknown) => e as Error);
    expect(err?.name).not.toBe("AbortError");
    expect(err?.message).toMatch(/stopped the reply on its side/);
  });

  it("says a device whose llama.cpp is down is the device's to fix, naming it", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: false, error: "its llama.cpp isn't running (it would not start).", code: "runtime_down" }));
    };
    const err = await collect(streamCompletion(ref, msgs, { userId: OWNER })).then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toBe(
      "\"Owner Laptop\" can't run models right now: its llama.cpp isn't running (it would not start). Restart it from Settings › Devices › Manage models.",
    );
  });

  it("sends a thinking budget beside the thinking fields, where a device from before it ignores it", async () => {
    const thinkingBudget = { tokens: 256, message: "Answering now." };
    await collect(streamCompletion(ref, msgs, { userId: OWNER, thinking: { reasoning_effort: "low" }, thinkingBudget }));
    expect(calls.at(-1)?.params).toMatchObject({ thinking: { reasoning_effort: "low" }, thinkingBudget });
    // An older device refuses a thinking field it does not know.
    expect((calls.at(-1)?.params as { thinking: unknown }).thinking).toEqual({ reasoning_effort: "low" });
    await collect(streamCompletion(ref, msgs, { userId: OWNER }));
    expect(calls.at(-1)?.params).not.toHaveProperty("thinkingBudget");
  });

  it("ends a reply whose call is longer than a finished one may be", async () => {
    const half = "z".repeat(600 * 1024);
    let sent = [0, 1];
    answer = (call, socket) => {
      for (const index of sent) socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "tool_args", index, tool: "fs_write", content: half } }));
      answerHi(call, socket);
    };
    // Two calls of that size are each short enough.
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER, reportToolArgs: true }))).resolves.toBeDefined();
    sent = [0, 0];
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER, reportToolArgs: true }))).rejects.toThrow(/too long/);
  });

  it("asks a device for a call as it is written, and reads it; anything malformed ends the reply", async () => {
    const args = { type: "tool_args", index: 0, tool: "fs_write", content: '{"path"' };
    let sendArgs: unknown = args;
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "chunk", id: call.id, event: sendArgs }));
      answerHi(call, socket);
    };
    const events: unknown[] = [];
    for await (const e of streamCompletion(ref, msgs, { userId: OWNER, reportToolArgs: true })) events.push(e);
    expect(calls.at(-1)?.params).toMatchObject({ reportToolArgs: true });
    expect(events[0]).toEqual(args);
    for (const bad of [{ ...args, tool: 1 }, { ...args, tool: "x".repeat(257) }, { ...args, index: "0" }, { ...args, index: 0.5 }, { ...args, index: 128 }, { ...args, content: null }]) {
      sendArgs = bad;
      await expect(collect(streamCompletion(ref, msgs, { userId: OWNER, reportToolArgs: true }))).rejects.toThrow(/not part of a reply/);
    }
  });

  describe("with a device that is silent for longer than any reply may be", () => {
    const tools = [{ type: "function" as const, function: { name: "fs_write", description: "Write", parameters: {} } }];
    beforeEach(() => {
      process.env.INFERENCE_SILENCE_MS = "150";
      // Half a second without a word, then its whole reply.
      answer = (call, socket) => setTimeout(() => { answerHi(call, socket); }, 500);
    });
    afterEach(() => {
      delete process.env.INFERENCE_SILENCE_MS;
    });
    const ask = (options: object) => collect(streamCompletion(ref, msgs, { userId: OWNER, ...options }));

    it("gives up on one that has no tools to call", async () => {
      await expect(ask({})).rejects.toThrow(/sent nothing for/);
    });
    it("waits longer for one that may be writing a tool call, which an older build says nothing of", async () => {
      expect((await ask({ tools, reportToolArgs: true })).at(-1)?.type).toBe("done");
    });
    it("gives up on that one too, in the end: nothing else would", async () => {
      process.env.INFERENCE_SILENCE_MS = "50";
      await expect(ask({ tools, reportToolArgs: true })).rejects.toThrow(/sent nothing for/);
    });

    /** Its reply as before, with one event over and over until then. */
    const meanwhile = (event: (n: number) => object) => {
      answer = (call, socket) => {
        let n = 0;
        const timer = setInterval(() => { socket.send(JSON.stringify({ type: "chunk", id: call.id, event: event(n++) })); }, 20);
        setTimeout(() => { clearInterval(timer); answerHi(call, socket); }, 500);
      };
    };
    const progress = (processed: number) => ({ type: "progress", progress: { total_tokens: 1000, cached_tokens: 0, processed_tokens: processed, elapsed_ms: 5, remaining_ms: null } });
    it.each([
      ["empty words", () => ({ type: "delta", content: "" })],
      ["empty thinking", () => ({ type: "thinking", content: "" })],
      ["a tool call with nothing more in it", () => ({ type: "tool_args", index: 0, tool: "fs_write", content: "" })],
      ["a prompt that gets no further", () => progress(200)],
    ])("is not kept waiting by %s", async (_, event) => {
      meanwhile(event);
      await expect(ask({ reportToolArgs: true })).rejects.toThrow(/sent nothing for/);
    });
    it.each([
      ["words", () => ({ type: "delta", content: "w" })],
      ["thinking", () => ({ type: "thinking", content: "w" })],
      ["a tool call", () => ({ type: "tool_args", index: 0, tool: "fs_write", content: "w" })],
      ["a prompt being read", (n: number) => progress(n)],
    ])("never gives up on one that is only slow: %s", async (_, event) => {
      meanwhile(event);
      expect((await ask({ reportToolArgs: true })).at(-1)?.type).toBe("done");
    });
  });

  it("ends a reply from a device whose model has gone silent, as the failure it is", async () => {
    process.env.INFERENCE_SILENCE_MS = "200";
    try {
      answer = (call, socket) => {
        socket.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "Let me" } }));
      };
      await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toThrow(/"Owner Laptop" sent nothing for/);
    } finally {
      delete process.env.INFERENCE_SILENCE_MS;
    }
  });

  it("says a device out of memory is the device's, not the host's pinned models", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: false, error: "Pinned models leave no room.", code: "no_room" }));
    };
    await expect(collect(streamCompletion(ref, msgs, { userId: OWNER }))).rejects.toMatchObject({
      code: "device_no_room",
      message: expect.stringContaining("Owner Laptop") as unknown,
    });
  });

  it("runs the auto-mode check on its owner's own device, and never on someone else's", async () => {
    const outcome = await runPermissionCheck({
      model: ref,
      userId: OWNER,
      messages: msgs,
      thinking: {},
      signal: new AbortController().signal,
      maxTokens: 400,
    });
    // It reached the device (its reply has no verdict line), not a refusal.
    expect(outcome).toMatchObject({ allow: false, outcome: "unparseable" });
    expect(await isOnOthersDevice(ref, OWNER)).toBe(false);
    await store.updateDevice(deviceId, { shared: true });
    expect(await isOnOthersDevice(ref, OTHER)).toBe(true);
    expect(await isOnOthersDevice("host/model:Q4", OTHER)).toBe(false);
  });

  it("sizes the device's queue from the slots it reported, and answers model info without asking it", async () => {
    expect(await resolveMaxConcurrent(`device:${deviceId}`)).toBe(3);
    const before = calls.length;
    expect(await getModelInfo(ref)).toMatchObject({ id: ref, context_tokens: 16384 });
    expect(await modelRunInfo(ref)).toMatchObject({ windowTokens: 16384, loaded: true, nativeRuntime: true, hostModel: true });
    expect(await modelSupportsImages(ref)).toBe(true);
    expect(calls.length).toBe(before);
  });
});

describe("a device's queue, model by model", () => {
  const OTHER_MODEL = "e2e/device-other:Q4_K_M";
  const noop = () => undefined;
  const provider = () => `device:${deviceId}`;
  const otherRef = () => `${slug}::${OTHER_MODEL}`;
  const live = () => new AbortController().signal;
  const acquire = (model: string) => acquireRunSlot({ signal: live(), onQueued: noop, providerId: provider(), model });

  /** Sends a `models` message, as a node does when its list changes, and
   * waits for the host to take it in. */
  async function offer(models: Record<string, unknown>[], slots: number | null): Promise<void> {
    ws.send(JSON.stringify({ type: "models", slots, models }));
    const want = JSON.stringify(models.map((m) => [m.id, m.slots]));
    for (let i = 0; i < 200; i++) {
      const node = registry.liveNode(deviceId);
      if (node?.slots === slots && JSON.stringify(node.models.map((m) => [m.id, m.slots])) === want) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("the host never took in the model list");
  }

  async function waiting(count: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if (schedulerState(provider()).waiting === count) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`the queue never had ${String(count)} waiting`);
  }

  /** Lets queued admissions (an async pump) land. */
  const settle = () => new Promise((r) => setTimeout(r, 30));

  beforeEach(() => {
    __resetSchedulerForTest();
  });

  afterEach(() => {
    __resetSchedulerForTest();
  });

  it("admits as many runs on a model as that model has slots, though the device says none for itself", async () => {
    // Pheonix's shape: three models, so no device-wide count; one with two slots.
    await offer([{ ...nodeModel, slots: 2 }, { ...nodeModel, id: OTHER_MODEL }], null);
    const first = await acquire(ref);
    const second = await acquire(ref);
    expect(schedulerState(provider())).toMatchObject({ running: 2, waiting: 0 });
    let third = false;
    const queued = acquire(ref).then((s) => { third = true; return s; });
    await waiting(1);
    await settle();
    expect(third).toBe(false);
    first?.release();
    (await queued)?.release();
    second?.release();
    expect(schedulerState(provider())).toMatchObject({ running: 0, waiting: 0 });
  });

  it("keeps a run on another model off the device until its runs are done, and the line in order", async () => {
    await offer([{ ...nodeModel, slots: 2 }, { ...nodeModel, id: OTHER_MODEL }], null);
    const order: string[] = [];
    const first = await acquire(ref);
    const other = acquire(otherRef()).then((s) => { order.push("other"); return s; });
    await waiting(1);
    // A free slot on the first model, but the run at the front of the line is
    // on the other one: nobody passes it.
    const behind = acquire(ref).then((s) => { order.push("behind"); return s; });
    await waiting(2);
    await settle();
    expect(order).toEqual([]);
    first?.release();
    const otherSlot = await other;
    await settle();
    expect(order).toEqual(["other"]);
    otherSlot?.release();
    (await behind)?.release();
    expect(order).toEqual(["other", "behind"]);
  });

  it("takes a run back after an approval at once when its model has a free slot, though another model's run waits", async () => {
    await offer([{ ...nodeModel, slots: 2 }, { ...nodeModel, id: OTHER_MODEL }], null);
    const first = await acquire(ref);
    const second = await acquire(ref);
    let otherIn = false;
    const other = acquire(otherRef()).then((s) => { otherIn = true; return s; });
    await waiting(1);
    // The first run waits on a person and comes back while the second still
    // holds its slot: the model's other slot is free, so it is in at once,
    // not at the second run's next release.
    let back = false;
    const resumed = first?.yieldWhile(() => Promise.resolve()).then(() => { back = true; });
    await settle();
    expect(back).toBe(true);
    expect(schedulerState(provider())).toMatchObject({ running: 2, waiting: 1 });
    expect(otherIn).toBe(false);
    await resumed;
    first?.release();
    second?.release();
    (await other)?.release();
    expect(schedulerState(provider())).toMatchObject({ running: 0, waiting: 0 });
  });

  it("lets a waiting run in as soon as the device says its model has more slots", async () => {
    await offer([{ ...nodeModel, slots: 1 }], null);
    const first = await acquire(ref);
    let admitted = false;
    const queued = acquire(ref).then((s) => { admitted = true; return s; });
    await waiting(1);
    // The model was reloaded with `parallel = 2`; nothing is released.
    await offer([{ ...nodeModel, slots: 2 }], null);
    await waiting(0);
    await settle();
    expect(admitted).toBe(true);
    (await queued)?.release();
    first?.release();
  });

  it("reads an older node's device-wide count for a model with none of its own, and the floor without either", async () => {
    await offer([nodeModel], 2);
    const a = await acquire(ref);
    const b = await acquire(ref);
    expect(schedulerState(provider()).running).toBe(2);
    a?.release();
    b?.release();
    await offer([nodeModel], null);
    const only = await acquire(ref);
    const queued = acquire(ref);
    await waiting(1);
    only?.release();
    (await queued)?.release();
  });

  it("gives a progress review a spare slot on the run's model only, and no lane beside it", async () => {
    await offer([{ ...nodeModel, slots: 2 }, { ...nodeModel, id: OTHER_MODEL }], null);
    const run = await acquire(ref);
    expect(await tryAcquireRunSlot(provider(), otherRef())).toBeNull();
    const spare = await tryAcquireRunSlot(provider(), ref);
    expect(spare).not.toBeNull();
    expect(schedulerState(provider()).running).toBe(2);
    // The model's slots are all the device has for it: no lane past them.
    expect(await tryAcquireReviewLane(provider(), ref)).toBeNull();
    spare?.release();
    run?.release();
  });
});
