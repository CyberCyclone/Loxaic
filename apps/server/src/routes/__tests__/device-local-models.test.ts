import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { v4 as uuid } from "uuid";
import { db, inArray } from "@loxaic/db";
import { devices, user } from "@loxaic/db/schema";
import { NODE_PROTOCOL_VERSION, type HostToNode, type NodeCallMessage } from "../../node/protocol.ts";

/**
 * `/v1/devices/:id/local-models/*` forwarded over a real socket to a node this
 * test plays (#371). The session lookup is stubbed: a token, or the
 * `x-test-user` header, is the user id it stands for.
 */
const run = uuid().slice(0, 8);
const OWNER = `dlm-owner-${run}`;
const OTHER = `dlm-other-${run}`;
const USERS = [OWNER, OTHER];

vi.mock("../../auth/middleware", () => ({
  resolveSessionFromToken: (token: string) => Promise.resolve({ user: { id: token } }),
  authenticate: (request: FastifyRequest) => Promise.resolve(request.headers["x-test-user"] as string),
}));

process.env.NODE_PING_MS = "300";

const { nodeWsHandler } = await import("../../ws/node.ts");
const { deviceLocalModelRoutes } = await import("../device-local-models.ts");
const registry = await import("../../devices/registry.ts");
const store = await import("../../devices/store.ts");

let app: FastifyInstance;
let port: number;
let ws: WebSocket | null = null;
let deviceId = "";
const calls: NodeCallMessage[] = [];
let answer: (call: NodeCallMessage, socket: WebSocket) => void = () => undefined;

beforeAll(async () => {
  await db.insert(user).values(
    USERS.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() })),
  );
  app = Fastify();
  await app.register(websocket);
  nodeWsHandler(app);
  deviceLocalModelRoutes(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;

  const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/node?token=${OWNER}`);
  ws = socket;
  await new Promise((r) => socket.once("open", r));
  const welcomed = new Promise<string>((resolve) => {
    socket.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as HostToNode;
      if (msg.type === "welcome") resolve(msg.deviceId);
      else if (msg.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      else if (msg.type === "call") {
        calls.push(msg);
        answer(msg, socket);
      }
    });
  });
  socket.send(JSON.stringify({ type: "hello", version: NODE_PROTOCOL_VERSION, nodeId: `i-${run}`, name: "Laptop", platform: "darwin", slots: 1, models: [] }));
  deviceId = await welcomed;
});

afterAll(async () => {
  ws?.close();
  await new Promise((r) => setTimeout(r, 30));
  registry.__resetNodeRegistryForTest();
  await app.close();
  await db.delete(devices).where(inArray(devices.userId, USERS));
  await db.delete(user).where(inArray(user.id, USERS));
});

afterEach(async () => {
  calls.length = 0;
  answer = () => undefined;
  await store.updateDevice(deviceId, { adminDisabled: false });
});

const as = (who: string) => ({ "x-test-user": who });

describe("/v1/devices/:id/local-models", () => {
  it("forwards the owner's request — method, path, query and body — and answers with the device's status and body", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: { status: 201, body: { id: "m:Q4", status: "queued" } } }));
    };
    const res = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceId}/local-models/downloads?x=1`,
      headers: as(OWNER),
      payload: { repo: "a/b", quant: "Q4" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ id: "m:Q4", status: "queued" });
    expect(calls[0]).toMatchObject({ method: "admin", params: { method: "POST", path: "/downloads", query: { x: "1" }, body: { repo: "a/b", quant: "Q4" } } });
  });

  it("forwards the list itself as the empty path", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: true, value: { status: 200, body: { models: [] } } }));
    };
    const res = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/local-models`, headers: as(OWNER) });
    expect(res.json()).toEqual({ models: [] });
    expect(calls[0]).toMatchObject({ params: { method: "GET", path: "" } });
  });

  it("answers anyone else exactly as a missing device, and forwards nothing", async () => {
    const theirs = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/local-models`, headers: as(OTHER) });
    const missing = await app.inject({ method: "GET", url: `/v1/devices/${uuid()}/local-models`, headers: as(OTHER) });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe(missing.body);
    expect(calls).toHaveLength(0);
  });

  it("has no HEAD route to forward: the device takes only four methods", async () => {
    const res = await app.inject({ method: "HEAD", url: `/v1/devices/${deviceId}/local-models`, headers: as(OWNER) });
    expect(res.statusCode).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("passes on the device's refusal as a 403", async () => {
    answer = (call, socket) => {
      socket.send(JSON.stringify({ type: "result", id: call.id, ok: false, error: "This device does not accept that change from the host.", code: "refused" }));
    };
    const res = await app.inject({ method: "POST", url: `/v1/devices/${deviceId}/local-models/runtime/custom`, headers: as(OWNER), payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "This device does not accept that change from the host." });
  });

  it("refuses while an admin has the device switched off, without asking it", async () => {
    await store.updateDevice(deviceId, { adminDisabled: true });
    const res = await app.inject({ method: "GET", url: `/v1/devices/${deviceId}/local-models`, headers: as(OWNER) });
    expect(res.statusCode).toBe(409);
    expect(calls).toHaveLength(0);
  });
});
