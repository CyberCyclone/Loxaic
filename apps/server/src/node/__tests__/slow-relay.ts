/**
 * A slow relay for tests: a TCP proxy that passes what a client sends to its
 * target at once, but hands what the target sends back to the client a few
 * bytes at a time — a device behind Tailscale's DERP relay, where a long
 * conversation's call takes longer to arrive than a heartbeat allows.
 *
 * `stallAfter(n)` lets `n` more bytes through to each client connected now,
 * then none: a path that died in the middle of a frame. Connections made
 * later are not stalled. When the target closes, what it sent first still
 * reaches the client, at the same pace, before the client is closed.
 *
 * Used by the node's own tests and by the e2e device node
 * (apps/e2e/src/helpers/deviceNode.ts).
 */
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

export interface SlowRelay {
  /** `http://127.0.0.1:<port>`, to dial in place of the target. */
  url: string;
  /** Bytes handed to clients so far, across connections. */
  delivered(): number;
  /** Connections accepted so far. */
  connections(): number;
  stallAfter(bytes: number): void;
  close(): Promise<void>;
}

interface Link {
  budget: number;
}

export async function startSlowRelay(opts: { targetPort: number; targetHost?: string; bytesPerTick: number; tickMs: number }): Promise<SlowRelay> {
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const links = new Set<Link>();
  let delivered = 0;
  let connections = 0;

  const server = createServer((client) => {
    connections += 1;
    const upstream = connect(opts.targetPort, opts.targetHost ?? "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    const link: Link = { budget: Infinity };
    links.add(link);
    const queue: Buffer[] = [];
    let upstreamDone = false;
    const end = () => {
      clearInterval(timer);
      timers.delete(timer);
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    client.on("data", (chunk: Buffer) => { upstream.write(chunk); });
    upstream.on("data", (chunk: Buffer) => { queue.push(chunk); });
    const timer = setInterval(() => {
      let room = Math.min(opts.bytesPerTick, link.budget);
      while (room > 0 && queue.length > 0) {
        const head = queue[0];
        const piece = head.subarray(0, room);
        if (piece.length === head.length) queue.shift();
        else queue[0] = head.subarray(piece.length);
        client.write(piece);
        room -= piece.length;
        delivered += piece.length;
        link.budget -= piece.length;
      }
      if (upstreamDone && queue.length === 0) client.end();
    }, opts.tickMs);
    timers.add(timer);
    // The target closing: let what it sent drain first (a close frame
    // included), then close the client from the tick above.
    upstream.on("close", () => { upstreamDone = true; });
    upstream.on("error", () => { upstreamDone = true; });
    client.on("close", end);
    client.on("error", end);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    delivered: () => delivered,
    connections: () => connections,
    stallAfter(bytes) {
      for (const link of links) link.budget = bytes;
    },
    async close() {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}
