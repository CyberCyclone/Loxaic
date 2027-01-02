import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { v4 as uuid } from "uuid";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { db, eq, ilike, inArray } from "@loxaic/db";
import { devices, retiredModelRefSlugs, user } from "@loxaic/db/schema";
import { NODE_GZIP_MIN_BYTES, NODE_MAX_FRAME_BYTES, NODE_PROTOCOL_VERSION, NODE_STDOUT, type HostToNode } from "../../node/protocol.ts";
import { startTunnel } from "../../node/tunnel-client.ts";
import { startSlowRelay } from "../../node/__tests__/slow-relay.ts";

/**
 * `/ws/node` and `/v1/devices` end to end over a real socket and the real
 * database: this test plays the device node. Only the session lookup is
 * stubbed — a token is the user id it stands for, "bad" is nobody — and the
 * HTTP routes take the caller from an `x-test-user` header.
 */
const run = uuid().slice(0, 8);
const OWNER = `node-ws-owner-${run}`;
const OTHER = `node-ws-other-${run}`;
const ADMIN = `node-ws-admin-${run}`;
const USERS = [OWNER, OTHER, ADMIN];
/** Run-unique, since a forgotten device's slug is retired for good. */
const NAME = `Owner's MacBook ${run}`;

vi.mock("../../auth/middleware", () => {
  const caller = (request: FastifyRequest) => request.headers["x-test-user"] as string;
  return {
    resolveSessionFromToken: (token: string) => Promise.resolve(token === "bad" ? null : { user: { id: token } }),
    authenticate: (request: FastifyRequest) => Promise.resolve(caller(request)),
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => {
      if (caller(request) !== ADMIN) {
        void reply.code(403).send({ error: "Admin access required" });
        return Promise.reject(new Error("Forbidden"));
      }
      return Promise.resolve(ADMIN);
    },
  };
});

/** Seams in the store, so a test can make a device be forgotten at exactly
 * the moment a race would. Everything else is the real store. */
const hooks = vi.hoisted(() => ({
  afterSaveModels: null as ((id: string) => Promise<void>) | null,
  beforeDelete: null as ((id: string) => void) | null,
}));
vi.mock("../../devices/store.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../devices/store.ts")>();
  return {
    ...real,
    saveDeviceModels: async (...args: Parameters<typeof real.saveDeviceModels>) => {
      await real.saveDeviceModels(...args);
      await hooks.afterSaveModels?.(args[0]);
    },
    deleteDevice: async (id: string) => {
      hooks.beforeDelete?.(id);
      return real.deleteDevice(id);
    },
  };
});

process.env.NODE_PING_MS = "300";

const { nodeWsHandler } = await import("../node.ts");
const { deviceRoutes } = await import("../../routes/devices.ts");
const registry = await import("../../devices/registry.ts");
const { __resetDeviceCacheForTest, MAX_DEVICES_PER_USER } = await import("../../devices/store.ts");

let app: FastifyInstance;
let port: number;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  await db.insert(user).values(
    USERS.map((id) => ({
      id,
      name: id === OWNER ? "Owner Person" : id,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  );
  app = Fastify();
  await app.register(websocket);
  nodeWsHandler(app);
  deviceRoutes(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  await db.delete(devices).where(inArray(devices.userId, USERS));
  await db.delete(user).where(inArray(user.id, USERS));
  // Forgetting a device retires its slug for good; these are this run's.
  await db.delete(retiredModelRefSlugs).where(ilike(retiredModelRefSlugs.slug, `%${run}%`));
});

afterEach(async () => {
  hooks.afterSaveModels = null;
  hooks.beforeDelete = null;
  for (const s of sockets.splice(0)) s.close();
  await new Promise((r) => setTimeout(r, 30));
  registry.__resetNodeRegistryForTest();
  await db.delete(devices).where(inArray(devices.userId, USERS));
  __resetDeviceCacheForTest();
});

const model = {
  id: "unsloth/Qwen3-0.6B-GGUF:Q8_0",
  display_name: "Qwen3 0.6B",
  quant: "Q8_0",
  format: "gguf",
  context_tokens: 8192,
  max_context_tokens: 40960,
  loaded_context_tokens: null,
  context_source: "max",
  loaded: false,
  loading: false,
  pinned: false,
  thinking: null,
  vision: false,
};

function hello(overrides: Record<string, unknown> = {}) {
  return {
    type: "hello",
    version: NODE_PROTOCOL_VERSION,
    nodeId: `instance-${run}`,
    name: NAME,
    platform: "darwin",
    slots: 2,
    models: [model],
    ...overrides,
  };
}

function open(token: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/node?token=${token}`);
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.once("open", () => { resolve(ws); });
    ws.once("error", reject);
  });
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => { resolve({ code, reason: reason.toString() }); });
  });
}

/** Every frame the host sends, from now on, and a way to wait for one. */
function inbox(ws: WebSocket) {
  const frames: HostToNode[] = [];
  let waiter: (() => void) | null = null;
  ws.on("message", (data) => {
    frames.push(JSON.parse((data as Buffer).toString()) as HostToNode);
    waiter?.();
  });
  return {
    frames,
    async next<T extends HostToNode["type"]>(type: T): Promise<Extract<HostToNode, { type: T }>> {
      for (;;) {
        const i = frames.findIndex((f) => f.type === type);
        if (i >= 0) return frames.splice(i, 1)[0] as Extract<HostToNode, { type: T }>;
        await new Promise<void>((r) => { waiter = r; });
        waiter = null;
      }
    },
  };
}

/** Connects as `token`, says hello, and waits for the welcome. Answers pings
 * unless told not to. */
async function connectedNode(token = OWNER, overrides: Record<string, unknown> = {}, answerPings = true) {
  const ws = await open(token);
  const box = inbox(ws);
  if (answerPings) {
    ws.on("message", (data) => {
      if ((JSON.parse((data as Buffer).toString()) as HostToNode).type === "ping") ws.send(JSON.stringify({ type: "pong" }));
    });
  }
  ws.send(JSON.stringify(hello(overrides)));
  const welcome = await box.next("welcome");
  return { ws, box, welcome };
}

const as = (who: string) => ({ "x-test-user": who });

describe("/ws/node", () => {
  it("refuses a missing or invalid session before reading anything", async () => {
    const missing = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/node`);
    sockets.push(missing);
    expect((await closed(missing)).code).toBe(4001);
    const bad = await open("bad");
    expect((await closed(bad)).code).toBe(4001);
  });

  it("says which side to update when the versions differ", async () => {
    const older = await open(OWNER);
    const olderClosed = closed(older);
    older.send(JSON.stringify(hello({ version: NODE_PROTOCOL_VERSION - 1 })));
    expect(await olderClosed).toEqual({ code: 4004, reason: "Update Loxaic on this device to share its models." });
    const newer = await open(OWNER);
    const newerClosed = closed(newer);
    newer.send(JSON.stringify(hello({ version: NODE_PROTOCOL_VERSION + 1 })));
    expect(await newerClosed).toEqual({ code: 4004, reason: "The host runs an older Loxaic. Update the host." });
  });

  it("closes on a first frame that is not a valid hello", async () => {
    const ws = await open(OWNER);
    const done = closed(ws);
    ws.send(JSON.stringify(hello({ models: "lots" })));
    expect((await done).code).toBe(4002);
  });

  it("registers the device, welcomes it with its slug, and lists it to its owner only", async () => {
    const { welcome } = await connectedNode();
    expect(welcome.slug).toBe(`owner-s-macbook-${run}`);
    expect(welcome.disabled).toBe(false);
    // How often this host pings (NODE_PING_MS above), so the node can tell a
    // socket the host has dropped from a quiet one.
    expect(welcome.pingMs).toBe(300);
    expect(registry.isNodeOnline(welcome.deviceId)).toBe(true);

    const mine = await app.inject({ method: "GET", url: "/v1/devices", headers: as(OWNER) });
    expect(mine.json()).toMatchObject([
      { id: welcome.deviceId, name: NAME, online: true, model_count: 1, shared: false, mine: true, instance_id: `instance-${run}` },
    ]);
    const theirs = await app.inject({ method: "GET", url: "/v1/devices", headers: as(OTHER) });
    expect(theirs.json()).toEqual([]);
    const [row] = await db.select().from(devices).where(eq(devices.id, welcome.deviceId));
    expect(row.lastModels).toEqual([model]);
  });

  it("gives another user claiming the same machine id a device of their own", async () => {
    const a = await connectedNode(OWNER);
    const b = await connectedNode(OTHER);
    expect(b.welcome.deviceId).not.toBe(a.welcome.deviceId);
    expect(b.welcome.slug).not.toBe(a.welcome.slug);
    expect(registry.isNodeOnline(a.welcome.deviceId)).toBe(true);
  });

  it("replaces an older connection from the same machine, failing its calls", async () => {
    const first = await connectedNode();
    // Caught now: it fails while the second connection is still saying hello.
    const failed = registry.callNode(first.welcome.deviceId, "admin", { method: "GET", path: "" }).catch((e: unknown) => e);
    const firstClosed = closed(first.ws);
    const second = await connectedNode();
    expect(second.welcome.deviceId).toBe(first.welcome.deviceId);
    expect((await firstClosed).code).toBe(4000);
    expect(String(await failed)).toMatch(/not connected right now/);
    expect(registry.isNodeOnline(second.welcome.deviceId)).toBe(true);
  });

  it("stops a node that was replaced rather than letting it take the device back", async () => {
    // The node exits on 4000 (tunnel-client.ts); the host's reason says why.
    const first = await connectedNode();
    const firstClosed = closed(first.ws);
    await connectedNode();
    expect(await firstClosed).toEqual({ code: 4000, reason: expect.stringMatching(/Another copy of this device/) as unknown });
  });

  it("refuses a new device past the per-person cap, saying what to forget", async () => {
    await db.insert(devices).values(
      Array.from({ length: MAX_DEVICES_PER_USER }, (_, i) => ({
        userId: OTHER,
        instanceId: `filler-${String(i)}-${run}`,
        name: "Filler",
        platform: "linux",
        slug: `filler-${run}-${String(i)}`,
      })),
    );
    const ws = await open(OTHER);
    const done = closed(ws);
    ws.send(JSON.stringify(hello({ nodeId: `one-too-many-${run}` })));
    const { code, reason } = await done;
    expect(code).toBe(4009);
    expect(reason).toMatch(/Forget one/);
    // An existing machine of theirs still connects.
    const again = await connectedNode(OTHER, { nodeId: `filler-0-${run}` });
    expect(again.welcome.slug).toBe(`filler-${run}-0`);
  });

  it("never gives a new device the slug of one that was forgotten", async () => {
    const name = `Forget Me ${run}`;
    const { ws, welcome } = await connectedNode(OWNER, { name });
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect((await app.inject({ method: "DELETE", url: `/v1/devices/${welcome.deviceId}`, headers: as(OWNER) })).statusCode).toBe(200);
    const next = await connectedNode(OWNER, { nodeId: `another-${run}`, name });
    expect(next.welcome.slug).not.toBe(welcome.slug);
  });

  it("closes a node whose device was forgotten while it was saying hello, so it reconnects as new", async () => {
    hooks.afterSaveModels = async (id) => {
      const { deleteDevice } = await import("../../devices/store.ts");
      await deleteDevice(id);
    };
    const ws = await open(OWNER);
    const done = closed(ws);
    ws.send(JSON.stringify(hello({ name: `Forgotten ${run}` })));
    expect((await done).code).toBe(4010);
    expect((await app.inject({ method: "GET", url: "/v1/devices", headers: as(OWNER) })).json()).toEqual([]);
  });

  it("closes a node that connected between the forget's check and its delete", async () => {
    const { ws, welcome } = await connectedNode(OWNER, { name: `Late ${run}` });
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    let closedWith: number | null = null;
    hooks.beforeDelete = (id) => {
      registry.registerNode(
        { deviceId: id, userId: OWNER, name: "late", sendFrame: () => undefined, close: (code) => { closedWith = code; } },
        { models: [], slots: 1 },
      );
    };
    expect((await app.inject({ method: "DELETE", url: `/v1/devices/${welcome.deviceId}`, headers: as(OWNER) })).statusCode).toBe(200);
    expect(closedWith).toBe(4010);
  });

  it("streams a call's chunks and result back to it, and sends cancel on abort", async () => {
    const { ws, box, welcome } = await connectedNode();
    const controller = new AbortController();
    const chunks: unknown[] = [];
    const stream = registry.streamNodeCall(welcome.deviceId, "complete", { model: model.id }, controller.signal);
    const reading = (async () => {
      for await (const c of stream) chunks.push(c);
    })();
    const call = await box.next("call");
    expect(call.method).toBe("complete");
    ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "Hel" } }));
    ws.send(JSON.stringify({ type: "chunk", id: "someone-else", event: { type: "delta", content: "x" } }));
    ws.send(JSON.stringify({ type: "chunk", id: call.id, event: { type: "delta", content: "lo" } }));
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await expect(reading).rejects.toThrow(/aborted/);
    expect(chunks).toEqual([{ type: "delta", content: "Hel" }, { type: "delta", content: "lo" }]);
    expect(await box.next("cancel")).toEqual({ type: "cancel", id: call.id });
  });

  it("gives a call up when its node has gone silent, though it answers pings, and never one that is only slow", async () => {
    const { ws, box, welcome } = await connectedNode();
    const chunks: unknown[] = [];
    const read = (ms: number) => (async () => {
      let heardAt = Date.now();
      for await (const c of registry.streamNodeCall(welcome.deviceId, "complete", { model: model.id }, undefined, { ms, heardAt: () => heardAt })) {
        chunks.push(c);
        heardAt = Date.now();
      }
    })();
    // A piece at a time, for longer in all than the silence allowed.
    const slow = read(400);
    const first = await box.next("call");
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 150));
      ws.send(JSON.stringify({ type: "chunk", id: first.id, event: { type: "delta", content: String(i) } }));
    }
    ws.send(JSON.stringify({ type: "result", id: first.id, ok: true, value: null }));
    await slow;
    expect(chunks).toHaveLength(5);

    const silent = read(200);
    const second = await box.next("call");
    ws.send(JSON.stringify({ type: "chunk", id: second.id, event: { type: "delta", content: "Let me" } }));
    // Not an AbortError, which the run would take for a person's Stop.
    await expect(silent).rejects.toMatchObject({ name: "NodeCallError", message: expect.stringMatching(/sent nothing for .+ given up on/) as unknown });
    expect(await box.next("cancel")).toEqual({ type: "cancel", id: second.id });
    expect(ws.readyState).toBe(ws.OPEN);
  });

  it("turns a node's failure into an error carrying its code", async () => {
    const { ws, box, welcome } = await connectedNode();
    const pending = registry.callNode(welcome.deviceId, "complete", {});
    const call = await box.next("call");
    ws.send(JSON.stringify({ type: "result", id: call.id, ok: false, error: "Too long.", code: "context_overflow" }));
    await expect(pending).rejects.toMatchObject({ name: "NodeCallError", message: "Too long.", code: "context_overflow" });
  });

  it("fails a call in flight the moment the socket closes", async () => {
    const { ws, box, welcome } = await connectedNode();
    const pending = registry.callNode(welcome.deviceId, "complete", {});
    await box.next("call");
    ws.close();
    await expect(pending).rejects.toThrow(/"Owner's MacBook [0-9a-f]+" is not connected right now/);
    await new Promise((r) => setTimeout(r, 30));
    expect(registry.isNodeOnline(welcome.deviceId)).toBe(false);
    await expect(registry.callNode(welcome.deviceId, "complete", {})).rejects.toThrow(/not connected right now/);
  });

  it("drops a node that stops answering pings, failing its calls", async () => {
    const { ws, welcome } = await connectedNode(OWNER, {}, false);
    const done = closed(ws);
    const started = Date.now();
    const pending = registry.callNode(welcome.deviceId, "complete", {});
    await expect(pending).rejects.toThrow(/not connected right now/);
    // Two missed pings at 300 ms, then the third tick drops it.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await done).code).toBe(4008);
  });

  it("keeps the model list current from the node's updates", async () => {
    const { ws, welcome } = await connectedNode();
    ws.send(JSON.stringify({ type: "models", slots: 4, models: [model, { ...model, id: "other:Q4_K_M" }, { bogus: true }] }));
    await new Promise((r) => setTimeout(r, 100));
    expect(registry.liveNode(welcome.deviceId)?.models.map((m) => m.id)).toEqual([model.id, "other:Q4_K_M"]);
    expect(registry.liveNode(welcome.deviceId)?.slots).toBe(4);
    const [row] = await db.select().from(devices).where(eq(devices.id, welcome.deviceId));
    expect((row.lastModels as unknown[]).length).toBe(2);
  });
});

describe("/ws/node on a slow link", () => {
  /** Every frame the host sends a raw socket, decoded: whether it came as a
   * binary (gzipped) frame, and what it says. */
  function rawInbox(ws: WebSocket) {
    const frames: { binary: boolean; msg: HostToNode }[] = [];
    ws.on("message", (data, isBinary) => {
      const bytes = data as Buffer;
      frames.push({ binary: isBinary, msg: JSON.parse((isBinary ? gunzipSync(bytes) : bytes).toString()) as HostToNode });
    });
    return frames;
  }

  const calls = (frames: { binary: boolean; msg: HostToNode }[]) => frames.filter((f) => f.msg.type === "call");
  const big = () => ({ model: model.id, messages: [{ role: "user", content: randomBytes(NODE_GZIP_MIN_BYTES).toString("base64") }] });

  it("gzips a large call for a node that reads gzip, and sends small ones as text", async () => {
    const ws = await open(OWNER);
    const frames = rawInbox(ws);
    ws.send(JSON.stringify(hello({ encodings: ["gzip"] })));
    await vi.waitFor(() => { expect(frames.some((f) => f.msg.type === "welcome")).toBe(true); });
    const { deviceId } = frames.find((f) => f.msg.type === "welcome")?.msg as Extract<HostToNode, { type: "welcome" }>;
    const params = big();
    void registry.callNode(deviceId, "complete", params).catch(() => undefined);
    void registry.callNode(deviceId, "complete", { model: model.id }).catch(() => undefined);
    await vi.waitFor(() => { expect(calls(frames)).toHaveLength(2); });
    const sent = calls(frames).map((f) => ({ binary: f.binary, params: (f.msg as Extract<HostToNode, { type: "call" }>).params }));
    expect(sent).toEqual(expect.arrayContaining([{ binary: true, params }, { binary: false, params: { model: model.id } }]));
  });

  it("sends an older node, which never asked for gzip, every call as text", async () => {
    const ws = await open(OWNER);
    const frames = rawInbox(ws);
    ws.send(JSON.stringify(hello({ encodings: ["brotli"] })));
    await vi.waitFor(() => { expect(frames.some((f) => f.msg.type === "welcome")).toBe(true); });
    const { deviceId } = frames.find((f) => f.msg.type === "welcome")?.msg as Extract<HostToNode, { type: "welcome" }>;
    void registry.callNode(deviceId, "complete", big()).catch(() => undefined);
    await vi.waitFor(() => { expect(calls(frames)).toHaveLength(1); });
    expect(calls(frames)[0].binary).toBe(false);
  });

  it("refuses a call larger than a node accepts at once, and sends nothing, rather than leave it waiting", async () => {
    const ws = await open(OWNER);
    const frames = rawInbox(ws);
    ws.send(JSON.stringify(hello({ encodings: ["gzip"] })));
    await vi.waitFor(() => { expect(frames.some((f) => f.msg.type === "welcome")).toBe(true); });
    const { deviceId } = frames.find((f) => f.msg.type === "welcome")?.msg as Extract<HostToNode, { type: "welcome" }>;
    // Compresses to a fraction of the cap, so gzip alone would let it through.
    const params = { model: model.id, messages: [{ role: "user", content: "x".repeat(NODE_MAX_FRAME_BYTES) }] };
    await expect(registry.callNode(deviceId, "complete", params)).rejects.toMatchObject({
      name: "NodeCallError",
      message: `This conversation is too large to send to "${NAME}".`,
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(calls(frames)).toHaveLength(0);
    expect(registry.isNodeOnline(deviceId)).toBe(true);
  });

  it("sends frames in the order they were issued, a large call's compression included", async () => {
    const ws = await open(OWNER);
    const frames = rawInbox(ws);
    ws.send(JSON.stringify(hello({ encodings: ["gzip"] })));
    await vi.waitFor(() => { expect(frames.some((f) => f.msg.type === "welcome")).toBe(true); });
    const { deviceId } = frames.find((f) => f.msg.type === "welcome")?.msg as Extract<HostToNode, { type: "welcome" }>;
    void registry.callNode(deviceId, "complete", big()).catch(() => undefined);
    registry.setNodeDisabled(deviceId, true);
    void registry.callNode(deviceId, "complete", { model: model.id }).catch(() => undefined);
    await vi.waitFor(() => { expect(frames.filter((f) => f.msg.type !== "welcome" && f.msg.type !== "ping")).toHaveLength(3); });
    const order = frames
      .filter((f) => f.msg.type !== "welcome" && f.msg.type !== "ping")
      .map((f) => (f.msg.type === "call" ? `call:${f.binary ? "big" : "small"}` : f.msg.type));
    expect(order).toEqual(["call:big", "status", "call:small"]);
  });

  it("never sends a call cancelled while it was being compressed", async () => {
    const ws = await open(OWNER);
    const frames = rawInbox(ws);
    ws.send(JSON.stringify(hello({ encodings: ["gzip"] })));
    await vi.waitFor(() => { expect(frames.some((f) => f.msg.type === "welcome")).toBe(true); });
    const { deviceId } = frames.find((f) => f.msg.type === "welcome")?.msg as Extract<HostToNode, { type: "welcome" }>;
    const controller = new AbortController();
    const pending = registry.callNode(deviceId, "complete", big(), { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    await vi.waitFor(() => { expect(frames.some((f) => f.msg.type === "cancel")).toBe(true); });
    await new Promise((r) => setTimeout(r, 200));
    expect(calls(frames)).toHaveLength(0);
  });

  it("keeps a real node whose call takes longer to arrive than the heartbeat allows, and gets its answer", async () => {
    // The host pings every 300 ms and drops a node after two unanswered pings;
    // the relay passes 8 KB every 40 ms (200 KB/s), and the call is about
    // 400 KB once gzipped (random text barely compresses): two seconds.
    const relay = await startSlowRelay({ targetPort: port, bytesPerTick: 8 * 1024, tickMs: 40 });
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const node = startTunnel({
      apiUrl: relay.url,
      nodeId: `slow-${run}`,
      name: `Slow Desktop ${run}`,
      token: OWNER,
      offer: () => Promise.resolve({ models: [model], slots: 1 }),
      service: { handle: (_m: string, params: unknown) => Promise.resolve(JSON.stringify(params).length) },
      onFatal: () => undefined,
      log: (line) => { lines.push(line); },
    });
    try {
      await vi.waitFor(() => { expect(lines).toContain(NODE_STDOUT.connected); }, { timeout: 5_000 });
      const [row] = await db.select().from(devices).where(eq(devices.instanceId, `slow-${run}`));
      const params = { model: model.id, messages: [{ role: "user", content: randomBytes(400 * 1024).toString("base64") }] };
      const started = Date.now();
      const answer = await registry.callNode(row.id, "complete", params);
      expect(answer).toBe(JSON.stringify(params).length);
      // It did take longer than the host's patience with a silent node.
      expect(Date.now() - started).toBeGreaterThan(900);
      expect(registry.isNodeOnline(row.id)).toBe(true);
      expect(relay.connections()).toBe(1);
      expect(lines).not.toContain(NODE_STDOUT.disconnected);
    } finally {
      node.stop();
      await relay.close();
    }
  });
});

describe("/v1/devices", () => {
  it("lets the owner share and unshare; anyone else gets the same 404 as a missing device", async () => {
    const { welcome } = await connectedNode();
    const url = `/v1/devices/${welcome.deviceId}`;
    const shared = await app.inject({ method: "PATCH", url, headers: as(OWNER), payload: { shared: true } });
    expect(shared.json()).toMatchObject({ shared: true });

    const other = await app.inject({ method: "PATCH", url, headers: as(OTHER), payload: { shared: false } });
    const missing = await app.inject({ method: "PATCH", url: `/v1/devices/${uuid()}`, headers: as(OTHER), payload: { shared: false } });
    expect(other.statusCode).toBe(404);
    expect(other.body).toBe(missing.body);

    const bad = await app.inject({ method: "PATCH", url, headers: as(OWNER), payload: { shared: "yes" } });
    expect(bad.statusCode).toBe(400);
  });

  it("refuses to forget a connected device, and forgets one that is gone", async () => {
    const { ws, welcome } = await connectedNode();
    const url = `/v1/devices/${welcome.deviceId}`;
    expect((await app.inject({ method: "DELETE", url, headers: as(OWNER) })).statusCode).toBe(409);
    ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect((await app.inject({ method: "DELETE", url, headers: as(OTHER) })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url, headers: as(OWNER) })).statusCode).toBe(200);
    expect(await db.select().from(devices).where(eq(devices.id, welcome.deviceId))).toEqual([]);
  });

  it("lets an admin see every device, switch one off (telling the node), and stop it being shared — never start", async () => {
    const { box, welcome } = await connectedNode();
    const url = `/v1/admin/devices/${welcome.deviceId}`;
    expect((await app.inject({ method: "GET", url: "/v1/admin/devices", headers: as(OTHER) })).statusCode).toBe(403);
    const all = await app.inject({ method: "GET", url: "/v1/admin/devices", headers: as(ADMIN) });
    expect(all.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: welcome.deviceId, owner_name: "Owner Person", mine: false })]));
    expect(all.json<{ instance_id?: string }[]>().every((d) => d.instance_id === undefined)).toBe(true);

    const share = await app.inject({ method: "PATCH", url, headers: as(ADMIN), payload: { shared: true } });
    expect(share.statusCode).toBe(400);

    const off = await app.inject({ method: "PATCH", url, headers: as(ADMIN), payload: { adminDisabled: true } });
    expect(off.json()).toMatchObject({ admin_disabled: true });
    expect(await box.next("status")).toEqual({ type: "status", disabled: true });
    const [row] = await db.select().from(devices).where(eq(devices.id, welcome.deviceId));
    expect(row.adminDisabled).toBe(true);
  });
});
