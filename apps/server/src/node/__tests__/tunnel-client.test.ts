import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { startTunnel } from "../tunnel-client.ts";
import { NODE_CLOSE } from "../protocol.ts";
import type { NodeService } from "../service.ts";

/**
 * The node's side of a close (#371): which codes end the process and which it
 * retries. A host here is a bare socket server that closes every connection
 * with the code under test once the node has said hello.
 */
const servers: WebSocketServer[] = [];
const tunnels: { stop(): void }[] = [];

afterEach(async () => {
  for (const t of tunnels.splice(0)) t.stop();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.close(r); })));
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

function tunnel(url: string, onFatal: (code: number) => void) {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const t = startTunnel({
    apiUrl: url,
    nodeId: "node-1",
    name: "Test Node",
    token: "t",
    offer: () => Promise.resolve({ models: [], slots: 1 }),
    service: {} as NodeService,
    onFatal,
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
});
