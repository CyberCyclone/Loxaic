import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { gzipSync } from "node:zlib";
import { WebSocketServer, type WebSocket } from "ws";
import { frameText, startTunnel, welcomePingMs } from "../tunnel-client.ts";
import { NODE_CLOSE, NODE_MAX_FRAME_BYTES, NODE_PING_MS_DEFAULT, NODE_STDOUT, nodePingMs, nodeSilenceLimitMs } from "../protocol.ts";
import type { NodeService } from "../service.ts";
import { startSlowRelay, type SlowRelay } from "./slow-relay.ts";

/**
 * The node's side of a close (#371): which codes end the process and which it
 * retries. A host here is a bare socket server that closes every connection
 * with the code under test once the node has said hello.
 */
const servers: WebSocketServer[] = [];
const rawServers: { server: Server; sockets: Set<Socket> }[] = [];
const tunnels: { stop(): void }[] = [];
const relays: SlowRelay[] = [];

const pingEnv = process.env.NODE_PING_MS;

afterEach(async () => {
  if (pingEnv === undefined) delete process.env.NODE_PING_MS;
  else process.env.NODE_PING_MS = pingEnv;
  for (const t of tunnels.splice(0)) t.stop();
  await Promise.all(relays.splice(0).map((r) => r.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.close(r); })));
  for (const { server, sockets } of rawServers.splice(0)) {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  vi.restoreAllMocks();
});

async function hostClosingWith(code: number): Promise<{ url: string; connections: () => number }> {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  let connections = 0;
  server.on("connection", (socket) => {
    connections += 1;
    socket.once("message", () => { socket.close(code, "closed by the test host"); });
  });
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, connections: () => connections };
}

/**
 * A host that never closes: it welcomes the node (unless `welcome` is null)
 * and pings it every `pingEveryMs`, or never. A host that has gone quiet
 * behind a relay looks like this from the node: an open socket, and nothing.
 */
async function quietHost(welcome: Record<string, unknown> | null, pingEveryMs?: number): Promise<{ url: string; connections: () => number }> {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  let connections = 0;
  server.on("connection", (socket) => {
    connections += 1;
    socket.once("message", () => {
      if (welcome) socket.send(JSON.stringify({ type: "welcome", deviceId: "d1", slug: "test-node", disabled: false, ...welcome }));
      if (pingEveryMs === undefined) return;
      const timer = setInterval(() => { socket.send(JSON.stringify({ type: "ping" })); }, pingEveryMs);
      socket.once("close", () => { clearInterval(timer); });
    });
  });
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, connections: () => connections };
}

/**
 * A path that has died the way a relay's does: the upgrade completes and the
 * welcome arrives, then nothing is ever read or written again, so not even a
 * close frame is answered. Counts upgrades.
 */
async function deadPathHost(pingMs: number): Promise<{ url: string; connections: () => number }> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("data", (request) => {
      const key = /sec-websocket-key: *(\S+)/i.exec(request.toString())?.[1] ?? "";
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      connections += 1;
      socket.write(
        ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"),
      );
      const welcome = Buffer.from(JSON.stringify({ type: "welcome", deviceId: "d1", slug: "test-node", disabled: false, pingMs }));
      // One unmasked text frame; short enough for a one-byte length.
      socket.write(Buffer.concat([Buffer.from([0x81, welcome.length]), welcome]));
      socket.pause();
    });
  });
  rawServers.push({ server, sockets });
  await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, connections: () => connections };
}

/**
 * A host that behaves like the real one: welcomes the node, pings it every
 * `pingMs`, and records what the node sends back (the hello, each pong's time,
 * results). `send` writes a frame to the node it is talking to now.
 */
async function talkingHost(pingMs: number) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  let current: WebSocket | null = null;
  let connections = 0;
  const hellos: Record<string, unknown>[] = [];
  const pongs: number[] = [];
  const results: Record<string, unknown>[] = [];
  let closeListener: ((code: number) => void) | null = null;
  server.on("connection", (socket) => {
    connections += 1;
    current = socket;
    const timer = setInterval(() => { socket.send(JSON.stringify({ type: "ping" })); }, pingMs);
    socket.once("close", (code) => {
      clearInterval(timer);
      closeListener?.(code);
    });
    socket.on("message", (data) => {
      const msg = JSON.parse((data as Buffer).toString()) as Record<string, unknown>;
      if (msg.type === "hello") {
        hellos.push(msg);
        socket.send(JSON.stringify({ type: "welcome", deviceId: "d1", slug: "test-node", disabled: false, pingMs }));
      } else if (msg.type === "pong") {
        pongs.push(Date.now());
      } else if (msg.type === "result") {
        results.push(msg);
      }
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    hellos,
    pongs,
    results,
    send(frame: string | Buffer) {
      current?.send(frame, { binary: Buffer.isBuffer(frame) });
    },
    /** Called with the code each connection closes with. */
    onClose(fn: (code: number) => void) {
      closeListener = fn;
    },
  };
}

/** A call whose params are `bytes` of text that does not compress. */
function bigCall(id: string, bytes: number): string {
  return JSON.stringify({ type: "call", id, method: "complete", params: { model: "m", messages: [{ role: "user", content: randomBytes(bytes * 0.75).toString("base64") }] } });
}

/** A service that answers every call with the size of what it was given. */
const echoService = {
  handle: (_method: string, params: unknown) => Promise.resolve(JSON.stringify(params).length),
} as unknown as NodeService;

/** What the node said on stdout, for the desktop's status line. */
let stdout: string[] = [];

function tunnel(url: string, onFatal: (code: number) => void, service: NodeService = {} as NodeService) {
  // Each tunnel writes to its own list: a stopped tunnel's socket reports its
  // close after the test that started it has ended, into that test's list.
  const lines: string[] = [];
  stdout = lines;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const t = startTunnel({
    apiUrl: url,
    nodeId: "node-1",
    name: "Test Node",
    token: "t",
    offer: () => Promise.resolve({ models: [], slots: 1 }),
    service,
    onFatal,
    log: (line) => { lines.push(line); },
  });
  tunnels.push(t);
}

describe("the node's tunnel", () => {
  it.each([
    ["replaced by another copy of this machine", NODE_CLOSE.replaced],
    ["over the per-person device cap", NODE_CLOSE.limit],
    ["refused its session", NODE_CLOSE.unauthorized],
    ["on another protocol version", NODE_CLOSE.version],
  ])("stops for good when %s", async (_label, code) => {
    const host = await hostClosingWith(code);
    const fatal = vi.fn();
    tunnel(host.url, fatal);
    await vi.waitFor(() => { expect(fatal).toHaveBeenCalledWith(code); });
    // Longer than the first reconnect delay: no second attempt.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(host.connections()).toBe(1);
  });

  it.each([
    ["was forgotten while it connected", NODE_CLOSE.forgotten],
    ["dropped", 1011],
  ])("reconnects when it %s", async (_label, code) => {
    const host = await hostClosingWith(code);
    const fatal = vi.fn();
    tunnel(host.url, fatal);
    await vi.waitFor(() => { expect(host.connections()).toBeGreaterThanOrEqual(2); }, { timeout: 5_000 });
    expect(fatal).not.toHaveBeenCalled();
  });

  it("gives up a socket the host has gone quiet on, says it is disconnected, and dials again", async () => {
    delete process.env.NODE_PING_MS;
    // Welcomed, then nothing: no ping, no close. Three of the host's 100 ms
    // pings missed is a dead path.
    const host = await quietHost({ pingMs: 100 });
    const fatal = vi.fn();
    tunnel(host.url, fatal);
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    await vi.waitFor(() => { expect(host.connections()).toBeGreaterThanOrEqual(2); }, { timeout: 5_000 });
    // The desktop shows "Reconnecting" rather than "Connected" in between.
    expect(stdout.indexOf(NODE_STDOUT.disconnected)).toBeGreaterThan(stdout.indexOf(NODE_STDOUT.connected));
    expect(fatal).not.toHaveBeenCalled();
  });

  it("keeps a socket the host keeps pinging", async () => {
    delete process.env.NODE_PING_MS;
    const host = await quietHost({ pingMs: 100 }, 100);
    tunnel(host.url, vi.fn());
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    // Many times the 300 ms limit.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(host.connections()).toBe(1);
    expect(stdout).not.toContain(NODE_STDOUT.disconnected);
  });

  it("waits as long as the host's welcome says, not its own shorter interval", async () => {
    // This build would give up after 300 ms; the host pings every 400.
    process.env.NODE_PING_MS = "100";
    const host = await quietHost({ pingMs: 400 }, 400);
    tunnel(host.url, vi.fn());
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    await new Promise((r) => setTimeout(r, 2_000));
    expect(host.connections()).toBe(1);
    expect(stdout).not.toContain(NODE_STDOUT.disconnected);
  });

  it("waits on an older host, whose welcome names no interval, as long as the default allows, not its own shorter one", async () => {
    // This build would give up after 300 ms; the older host's welcome has no
    // pingMs and it pings every 400. The default's limit is 45 s.
    process.env.NODE_PING_MS = "100";
    const host = await quietHost({}, 400);
    tunnel(host.url, vi.fn());
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    await new Promise((r) => setTimeout(r, 2_000));
    expect(host.connections()).toBe(1);
    expect(stdout).not.toContain(NODE_STDOUT.disconnected);
  });

  it("drops a dead path at once, without waiting on a close nobody will answer", async () => {
    delete process.env.NODE_PING_MS;
    const host = await deadPathHost(100);
    tunnel(host.url, vi.fn());
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    // Well inside ws's 30 s wait for a close frame's answer.
    await vi.waitFor(() => { expect(host.connections()).toBeGreaterThanOrEqual(2); }, { timeout: 5_000 });
    expect(stdout).toContain(NODE_STDOUT.disconnected);
  });

  it("gives up a host that never welcomes it", async () => {
    process.env.NODE_PING_MS = "100";
    const host = await quietHost(null);
    tunnel(host.url, vi.fn());
    await vi.waitFor(() => { expect(host.connections()).toBeGreaterThanOrEqual(2); }, { timeout: 5_000 });
    expect(stdout).not.toContain(NODE_STDOUT.connected);
  });
});

describe("a call that takes longer to arrive than the heartbeat allows", () => {
  // The host pings every 100 ms: a node gives up after 300 ms of silence and
  // the host after two unanswered pings. The relay passes 8 KB every 40 ms
  // (200 KB/s), so a 300 KB call takes about 1.5 s to arrive.
  const PING_MS = 100;

  async function overSlowRelay() {
    delete process.env.NODE_PING_MS;
    const host = await talkingHost(PING_MS);
    const relay = await startSlowRelay({ targetPort: host.port, bytesPerTick: 8 * 1024, tickMs: 40 });
    relays.push(relay);
    tunnel(relay.url, vi.fn(), echoService);
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    return { host, relay };
  }

  it("keeps the socket while the bytes keep coming, answers the host as they do, and runs the call", async () => {
    const { host } = await overSlowRelay();
    const frame = bigCall("big-1", 300 * 1024);
    const sentAt = Date.now();
    host.send(frame);
    await vi.waitFor(() => { expect(host.results).toHaveLength(1); }, { timeout: 10_000 });
    const took = Date.now() - sentAt;
    // It did take longer than either side's patience.
    expect(took).toBeGreaterThan(nodeSilenceLimitMs(PING_MS));
    expect(host.results[0]).toMatchObject({ type: "result", id: "big-1", ok: true });
    expect(host.connections()).toBe(1);
    expect(stdout).not.toContain(NODE_STDOUT.disconnected);
    // While it arrived, the host never went two pings without a pong.
    const during = [sentAt, ...host.pongs.filter((t) => t > sentAt && t < sentAt + took), sentAt + took];
    const longestGap = Math.max(...during.slice(1).map((t, i) => t - during[i]));
    expect(longestGap).toBeLessThan(2 * PING_MS);
  });

  it("still gives up a path that stops in the middle of the frame", async () => {
    const { host, relay } = await overSlowRelay();
    host.send(bigCall("big-2", 300 * 1024));
    await vi.waitFor(() => { expect(relay.delivered()).toBeGreaterThan(64 * 1024); });
    relay.stallAfter(0);
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.disconnected); }, { timeout: 5_000 });
    expect(host.results).toHaveLength(0);
  });
});

describe("gzipped calls", () => {
  it("are asked for in the hello, and run like any other", async () => {
    delete process.env.NODE_PING_MS;
    const host = await talkingHost(100);
    tunnel(`http://127.0.0.1:${String(host.port)}`, vi.fn(), echoService);
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    expect(host.hellos[0]?.encodings).toEqual(["gzip"]);
    expect(host.hellos[0]?.toolArgs).toBe(true);
    const frame = bigCall("gz-1", 100 * 1024);
    host.send(gzipSync(frame));
    await vi.waitFor(() => { expect(host.results).toHaveLength(1); });
    expect(host.results[0]).toMatchObject({ id: "gz-1", ok: true, value: JSON.stringify((JSON.parse(frame) as { params: unknown }).params).length });
  });

  it("are read up to the largest frame a node accepts, and no further", () => {
    const fits = JSON.stringify({ type: "ping", pad: "x".repeat(1024) });
    expect(frameText(gzipSync(fits), true)).toBe(fits);
    // A few hundred kilobytes that inflate past the cap: ignored, not read.
    const bomb = gzipSync(Buffer.alloc(NODE_MAX_FRAME_BYTES + 1));
    expect(bomb.length).toBeLessThan(NODE_MAX_FRAME_BYTES / 64);
    expect(frameText(bomb, true)).toBeNull();
  });

  it("ignore any other binary frame, and read text as text", () => {
    expect(frameText(Buffer.from("not gzip"), true)).toBeNull();
    expect(frameText(Buffer.from([0x1f, 0x8b, 0, 1, 2, 3]), true)).toBeNull();
    expect(frameText(Buffer.from([0x1f]), true)).toBeNull();
    expect(frameText(Buffer.from('{"type":"ping"}'), false)).toBe('{"type":"ping"}');
  });

  it.each([
    ["too large once inflated", () => gzipSync(Buffer.alloc(NODE_MAX_FRAME_BYTES + 1))],
    ["not gzip at all", () => Buffer.from("garbage")],
  ])("close the socket when one cannot be read (%s), so the host fails the call, and dial again", async (_label, frame) => {
    delete process.env.NODE_PING_MS;
    const host = await talkingHost(100);
    const closes: number[] = [];
    host.onClose((code) => { closes.push(code); });
    tunnel(`http://127.0.0.1:${String(host.port)}`, vi.fn(), echoService);
    await vi.waitFor(() => { expect(stdout).toContain(NODE_STDOUT.connected); });
    host.send(frame());
    await vi.waitFor(() => { expect(closes).toEqual([NODE_CLOSE.protocol]); });
    await vi.waitFor(() => { expect(host.connections()).toBe(2); }, { timeout: 5_000 });
    expect(host.results).toHaveLength(0);
  });
});

describe("how long a node waits on a quiet host", () => {
  it("is one ping longer than the host waits for pongs", () => {
    // The host drops a node after two missed pings, at 45 s by default.
    expect(nodeSilenceLimitMs(15_000)).toBe(45_000);
  });
});

describe("the host's own ping interval", () => {
  it.each([
    ["unset", undefined, NODE_PING_MS_DEFAULT],
    ["set shorter, for a test", "2000", 2_000],
    ["set past five minutes, which is capped as the node caps a welcome", "1200000", 300_000],
  ])("when %s", (_label, env, expected) => {
    if (env === undefined) delete process.env.NODE_PING_MS;
    else process.env.NODE_PING_MS = env;
    expect(nodePingMs()).toBe(expected);
    // Never more than a node would take from the welcome.
    expect(welcomePingMs(nodePingMs())).toBe(nodePingMs());
  });
});

describe("the ping interval in a host's welcome", () => {
  it.each([
    ["absent (an older host)", undefined, null],
    ["not a number", "15000", null],
    ["not finite", Number.NaN, null],
    ["shorter than any host pings", 50, null],
    ["a host's own interval", 2_000, 2_000],
    ["longer than five minutes, which is capped", 1e12, 300_000],
  ])("is %s", (_label, raw, expected) => {
    expect(welcomePingMs(raw)).toBe(expected);
  });
});
