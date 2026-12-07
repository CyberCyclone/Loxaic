import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { __resetExecutorsForTest } from "../../executor/registry.ts";
import { EXECUTOR_PROTOCOL_VERSION, type ServerToExecutor } from "../../executor/protocol.ts";

/**
 * The owner's remote "Run models on this device" (#371): `/v1/devices/desktops`
 * over a real `/ws/executor` socket, with this test playing the executor and
 * the desktop behind it. The session lookup is stubbed: a token, or the
 * `x-test-user` header, is the user id it stands for.
 */
const OWNER = "desk-owner";
const OTHER = "desk-other";

vi.mock("../../auth/middleware", () => ({
  resolveSessionFromToken: (token: string) => Promise.resolve({ user: { id: token }, session: { id: `session-${token}` } }),
  authenticate: (request: FastifyRequest) => Promise.resolve(request.headers["x-test-user"] as string),
  requireAdmin: () => Promise.reject(new Error("no admin routes here")),
}));

const { executorWsHandler } = await import("../../ws/executor.ts");
const { deviceRoutes } = await import("../devices.ts");

let app: FastifyInstance;
let port: number;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  app = Fastify();
  await app.register(websocket);
  executorWsHandler(app);
  deviceRoutes(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app.close();
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  await new Promise((r) => setTimeout(r, 20));
  __resetExecutorsForTest();
});

interface Desktop {
  ws: WebSocket;
  /** Every `node.set` the server sent this desktop. */
  sets: boolean[];
  report(state: { available: boolean; enabled: boolean }): void;
}

/**
 * An executor connected as `userId`. `node` is what its hello carries; with
 * `apply`, the desktop behind it turns its switch whenever asked, as the real
 * one does once its config is saved.
 */
async function connectDesktop(
  userId: string,
  opts: { id?: string; name?: string; node?: { available: boolean; enabled: boolean }; apply?: boolean } = {},
): Promise<Desktop> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/executor?token=${userId}`);
  sockets.push(ws);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const sets: boolean[] = [];
  const report = (state: { available: boolean; enabled: boolean }) => { ws.send(JSON.stringify({ type: "node", ...state })); };
  const welcomed = new Promise<void>((resolve) => {
    ws.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as ServerToExecutor;
      if (msg.type === "welcome") resolve();
      if (msg.type === "node.set") {
        sets.push(msg.enabled);
        if (opts.apply) report({ available: true, enabled: msg.enabled });
      }
    });
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      version: EXECUTOR_PROTOCOL_VERSION,
      executorId: opts.id ?? "pc-1",
      name: opts.name ?? "Gaming PC",
      platform: "win32",
      capabilities: { direct: true, container: false },
      roots: [],
      ...(opts.node ? { node: opts.node } : {}),
    }),
  );
  await welcomed;
  return { ws, sets, report };
}

function request(userId: string, method: "GET" | "PATCH", url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: { "x-test-user": userId, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function listed(userId: string) {
  const res = await request(userId, "GET", "/v1/devices/desktops");
  expect(res.statusCode).toBe(200);
  return res.json<{ id: string; name: string; run_models: boolean }[]>();
}

describe("GET /v1/devices/desktops", () => {
  it("lists the owner's connected desktops that can run models for this server, to them alone", async () => {
    await connectDesktop(OWNER, { node: { available: true, enabled: false } });
    expect(await listed(OWNER)).toEqual([{ id: "pc-1", name: "Gaming PC", platform: "win32", run_models: false }]);
    expect(await listed(OTHER)).toEqual([]);
  });

  it("leaves out a desktop that cannot (pointed elsewhere) or never said (an older app)", async () => {
    await connectDesktop(OWNER, { id: "pc-1", node: { available: false, enabled: false } });
    await connectDesktop(OWNER, { id: "pc-2" });
    expect(await listed(OWNER)).toEqual([]);
  });

  it("follows the desktop's own switch as it reports it", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false } });
    desktop.report({ available: true, enabled: true });
    await vi.waitFor(async () => { expect((await listed(OWNER))[0]?.run_models).toBe(true); });
  });

  it("drops a desktop the moment it disconnects", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false } });
    desktop.ws.close();
    await vi.waitFor(async () => { expect(await listed(OWNER)).toEqual([]); });
  });
});

describe("PATCH /v1/devices/desktops/:id", () => {
  it("turns the owner's desktop on and off, answering once the desktop has", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false }, apply: true });
    const on = await request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: true });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ id: "pc-1", run_models: true });
    const off = await request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: false });
    expect(off.json()).toMatchObject({ id: "pc-1", run_models: false });
    expect(desktop.sets).toEqual([true, false]);
  });

  it("answers another user exactly as a missing desktop, and sends that machine nothing", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false }, apply: true });
    const theirs = await request(OTHER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: true });
    const missing = await request(OTHER, "PATCH", "/v1/devices/desktops/nope", { run_models: true });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe(missing.body);
    expect(desktop.sets).toEqual([]);
  });

  it("takes only a boolean", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false }, apply: true });
    for (const body of [{}, { run_models: "true" }, { run_models: 1 }]) {
      expect((await request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", body)).statusCode).toBe(400);
    }
    expect(desktop.sets).toEqual([]);
  });

  it("refuses a desktop that cannot run models for this server, saying why", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: false, enabled: false }, apply: true });
    const res = await request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: true });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/can't run models for this server/);
    expect(desktop.sets).toEqual([]);
  });

  it("lets the last of two quick requests win, sending both in order and refusing the one it replaced", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false } });
    const first = request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: true });
    await vi.waitFor(() => { expect(desktop.sets).toEqual([true]); });
    const second = request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: false });
    await vi.waitFor(() => { expect(desktop.sets).toEqual([true, false]); });
    const replaced = await first;
    expect(replaced.statusCode).toBe(409);
    expect(replaced.json<{ error: string }>().error).toBe('A newer request turned "Run models" off on Gaming PC.');
    // The desktop applies them in the order they came.
    desktop.report({ available: true, enabled: true });
    desktop.report({ available: true, enabled: false });
    const last = await second;
    expect(last.statusCode).toBe(200);
    expect(last.json()).toMatchObject({ id: "pc-1", run_models: false });
  });

  it("answers at once when the desktop reports a refused request, its switch unmoved", async () => {
    // The desktop refuses (mid mode-switch, say) and says where its switch
    // still is; the owner hears that rather than waiting for the timeout.
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false } });
    const pending = request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: true });
    await vi.waitFor(() => { expect(desktop.sets).toEqual([true]); });
    desktop.report({ available: false, enabled: false });
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/can't run models for this server right now/);
  });

  it("says so when the desktop leaves before it answers", async () => {
    const desktop = await connectDesktop(OWNER, { node: { available: true, enabled: false } });
    const pending = request(OWNER, "PATCH", "/v1/devices/desktops/pc-1", { run_models: true });
    await vi.waitFor(() => { expect(desktop.sets).toEqual([true]); });
    desktop.ws.close();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toMatch(/went offline/);
  });
});
