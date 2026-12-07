import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { __resetExecutorsForTest, callExecutor, getExecutor } from "../../executor/registry.ts";
import { EXECUTOR_PROTOCOL_VERSION, type ServerToExecutor } from "../../executor/protocol.ts";

/**
 * `/ws/executor` end to end over a real socket: this test plays the executor.
 * Only the session lookup is stubbed — "good" is a valid token for user-1,
 * anything else is not — which is the same seam every other WS handler's
 * tests would use, and the one thing a unit test cannot otherwise reach.
 */
const userId = "user-1";
vi.mock("../../auth/middleware", () => ({
  resolveSessionFromToken: (token: string) =>
    Promise.resolve(
      token === "good"
        ? { user: { id: userId }, session: { id: "session-good" } }
        : token === "other"
          ? { user: { id: "user-2" }, session: { id: "session-other" } }
          : null,
    ),
  authenticate: () => Promise.resolve(userId),
}));

const { executorWsHandler } = await import("../executor.ts");
const { executorRoutes } = await import("../../routes/executors.ts");

let app: FastifyInstance;
let port: number;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  app = Fastify();
  await app.register(websocket);
  executorWsHandler(app);
  executorRoutes(app);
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

function hello(overrides: Record<string, unknown> = {}) {
  return {
    type: "hello",
    version: EXECUTOR_PROTOCOL_VERSION,
    executorId: "laptop-1",
    name: "Laptop",
    platform: "darwin",
    capabilities: { direct: true, container: false },
    roots: ["/Users/casey/code"],
    ...overrides,
  };
}

function open(token: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/executor?token=${token}`);
  sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.once("open", () => { resolve(ws); });
    ws.once("error", reject);
  });
}

function closeCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => { ws.once("close", (code) => { resolve(code); }); });
}

function nextMessage(ws: WebSocket): Promise<ServerToExecutor> {
  return new Promise((resolve) => {
    ws.once("message", (data) => { resolve(JSON.parse((data as Buffer).toString()) as ServerToExecutor); });
  });
}

/** Connects, says hello, and waits for the welcome. */
async function connectedExecutor(overrides: Record<string, unknown> = {}): Promise<WebSocket> {
  const ws = await open("good");
  const welcome = nextMessage(ws);
  ws.send(JSON.stringify(hello(overrides)));
  expect(await welcome).toEqual({ type: "welcome" });
  return ws;
}

describe("/ws/executor", () => {
  it("rejects a missing or invalid token before reading anything", async () => {
    const missing = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/executor`);
    sockets.push(missing);
    expect(await closeCode(missing)).toBe(4001);
    const bad = await open("bad");
    expect(await closeCode(bad)).toBe(4001);
  });

  it("registers on a valid hello and lists the machine for its user", async () => {
    await connectedExecutor();
    expect(getExecutor("laptop-1")?.userId).toBe(userId);
    const res = await app.inject({ method: "GET", url: "/v1/executors" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject([{ id: "laptop-1", name: "Laptop", roots: ["/Users/casey/code"] }]);
  });

  it("closes the socket when the first frame is not a valid hello", async () => {
    const ws = await open("good");
    ws.send(JSON.stringify({ type: "result", id: "x", ok: true, value: 1 }));
    expect(await closeCode(ws)).toBe(4002);
    expect(getExecutor("laptop-1")).toBeNull();

    const badId = await open("good");
    badId.send(JSON.stringify(hello({ executorId: "has:colon" })));
    expect(await closeCode(badId)).toBe(4002);

    const badRoots = await open("good");
    badRoots.send(JSON.stringify(hello({ roots: "not-a-list" })));
    expect(await closeCode(badRoots)).toBe(4002);
  });

  it("closes on a frame that is valid JSON but not an object, and stays up", async () => {
    // `JSON.parse("null")` succeeds; dereferencing `.type` on it threw inside
    // the listener, which is an uncaughtException — one frame from any
    // authenticated client took the server down. Proven by connecting again
    // afterwards.
    for (const frame of ["null", "123", '"x"']) {
      const ws = await open("good");
      ws.send(frame);
      expect(await closeCode(ws)).toBe(4002);
    }
    await connectedExecutor();
    expect(getExecutor("laptop-1")?.userId).toBe(userId);
  });

  it("refuses a hello claiming an executor id another user is connected under", async () => {
    await connectedExecutor();
    const impostor = await open("other");
    impostor.send(JSON.stringify(hello()));
    expect(await closeCode(impostor)).toBe(4003);
    expect(getExecutor("laptop-1")?.userId).toBe(userId);
  });

  it("keeps what a newer executor says it can do, and reads an older one's silence as unknown", async () => {
    await connectedExecutor({ capabilities: { direct: true, container: false, shell: false, files: true } });
    expect(getExecutor("laptop-1")?.capabilities).toEqual({ direct: true, container: false, shell: false, files: true });
  });

  it("still takes a hello from an executor too old to say whether it has a shell", async () => {
    await connectedExecutor();
    expect(getExecutor("laptop-1")?.capabilities).toEqual({ direct: true, container: false });
  });

  it("drops a malformed optional flag rather than the machine", async () => {
    await connectedExecutor({ capabilities: { direct: true, container: false, shell: "yes", files: 1 } });
    expect(getExecutor("laptop-1")?.capabilities).toEqual({ direct: true, container: false });
  });

  it("strips control characters from the name and caps its length", async () => {
    await connectedExecutor({ name: `  Lap\x00top${"x".repeat(200)}  ` });
    const name = getExecutor("laptop-1")?.name ?? "";
    expect(name.startsWith("Laptop")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(64);
  });

  it("routes a server call to the executor and its result back", async () => {
    const ws = await connectedExecutor();
    ws.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as ServerToExecutor;
      if (msg.type === "call") {
        ws.send(JSON.stringify({ type: "result", id: msg.id, ok: true, value: { method: msg.method, params: msg.params } }));
      }
    });
    const answer = await callExecutor("laptop-1", "readFile", { ref: "/x", path: "a" });
    expect(answer).toEqual({ method: "readFile", params: { ref: "/x", path: "a" } });
  });

  it("takes a roots update after the hello", async () => {
    const ws = await connectedExecutor();
    ws.send(JSON.stringify({ type: "roots", roots: ["/a", "/b"] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(getExecutor("laptop-1")?.roots).toEqual(["/a", "/b"]);
  });

  it("unregisters when the socket closes, and fails the call that was in flight", async () => {
    const ws = await connectedExecutor();
    const pending = callExecutor("laptop-1", "exec", { ref: "/x", command: ["sleep", "9"] }, { timeoutMs: 30_000 });
    ws.close();
    await expect(pending).rejects.toThrow(/disconnected/);
    await new Promise((r) => setTimeout(r, 30));
    expect(getExecutor("laptop-1")).toBeNull();
    const res = await app.inject({ method: "GET", url: "/v1/executors" });
    expect(res.json()).toEqual([]);
  });
});

describe("/ws/executor, the desktop's own folder", () => {
  it("records which root is the Loxaic folder, and the session the desktop signed in with", async () => {
    await connectedExecutor({ roots: ["/Users/casey/code", "/Users/casey/Loxaic"], defaultRoot: "/Users/casey/Loxaic" });
    expect(getExecutor("laptop-1")).toMatchObject({ defaultRoot: "/Users/casey/Loxaic", sessionId: "session-good" });
    // Listed for the owner's chooser; the session never is.
    const listed = (await app.inject({ method: "GET", url: "/v1/executors" })).json<Record<string, unknown>[]>();
    expect(listed[0]).toMatchObject({ defaultRoot: "/Users/casey/Loxaic" });
    expect(listed[0]).not.toHaveProperty("sessionId");
  });

  it("drops a default folder that is not one of the roots it announced", async () => {
    await connectedExecutor({ defaultRoot: "/etc" });
    expect(getExecutor("laptop-1")?.defaultRoot).toBeNull();
  });

  it("drops the default folder when a roots update no longer has it, or names one it lacks", async () => {
    const roots = ["/Users/casey/code", "/Users/casey/Loxaic"];
    const ws = await connectedExecutor({ roots, defaultRoot: "/Users/casey/Loxaic" });
    // Spelled differently from every root: not kept as it was.
    ws.send(JSON.stringify({ type: "roots", roots, defaultRoot: "/Users/casey/Loxaic/" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(getExecutor("laptop-1")?.defaultRoot).toBeNull();

    ws.send(JSON.stringify({ type: "roots", roots, defaultRoot: "/Users/casey/Loxaic" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(getExecutor("laptop-1")?.defaultRoot).toBe("/Users/casey/Loxaic");
    // An older executor's update says nothing of a default, and drops the folder.
    ws.send(JSON.stringify({ type: "roots", roots: ["/Users/casey/code"] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(getExecutor("laptop-1")?.defaultRoot).toBeNull();
  });
});

describe("GET /v1/executors/:id/repos", () => {
  /** A desktop with a Loxaic folder that answers `listRepos` with these clones. */
  async function desktopWithClones(clones: unknown, capabilities: Record<string, unknown> = { repos: true }) {
    const ws = await connectedExecutor({
      roots: ["/Users/casey/code", "/Users/casey/Loxaic"],
      defaultRoot: "/Users/casey/Loxaic",
      capabilities: { direct: true, container: false, makeDir: true, ...capabilities },
    });
    const asked: unknown[] = [];
    ws.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as ServerToExecutor;
      if (msg.type !== "call") return;
      asked.push({ method: msg.method, params: msg.params });
      ws.send(JSON.stringify(
        typeof clones === "string"
          ? { type: "result", id: msg.id, ok: false, error: clones }
          : { type: "result", id: msg.id, ok: true, value: clones },
      ));
    });
    return asked;
  }

  it("asks the machine about its Loxaic folder and names each clone's GitHub repository", async () => {
    const asked = await desktopWithClones([
      { path: "/Users/casey/Loxaic/app", origin: "git@github.com:octo/app.git", branch: "main", changes: 3 },
      { path: "/Users/casey/Loxaic/mine", origin: null, branch: null, changes: 0 },
    ]);
    const res = await app.inject({ method: "GET", url: "/v1/executors/laptop-1/repos" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { path: "/Users/casey/Loxaic/app", origin: "git@github.com:octo/app.git", repo: "octo/app", branch: "main", changes: 3 },
      { path: "/Users/casey/Loxaic/mine", origin: null, repo: null, branch: null, changes: 0 },
    ]);
    expect(asked).toEqual([{ method: "listRepos", params: { ref: "/Users/casey/Loxaic" } }]);
  });

  it("has nothing to offer from a desktop too old to list its clones, and does not ask it", async () => {
    const asked = await desktopWithClones([], {});
    const res = await app.inject({ method: "GET", url: "/v1/executors/laptop-1/repos" });
    expect(res.json()).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("passes on the machine's own refusal as a 502", async () => {
    await desktopWithClones("git is not installed");
    const res = await app.inject({ method: "GET", url: "/v1/executors/laptop-1/repos" });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: "git is not installed" });
  });

  it("is not found for a machine that is not the caller's, or not connected", async () => {
    const ws = await open("other");
    const welcome = nextMessage(ws);
    ws.send(JSON.stringify(hello({ executorId: "their-laptop", capabilities: { direct: true, container: false, repos: true } })));
    expect(await welcome).toEqual({ type: "welcome" });
    expect((await app.inject({ method: "GET", url: "/v1/executors/their-laptop/repos" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/executors/nowhere/repos" })).statusCode).toBe(404);
  });
});
