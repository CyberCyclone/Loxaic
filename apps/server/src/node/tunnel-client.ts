/**
 * The node's end of the socket to its host (#371): dial `/ws/node`, say hello
 * with the models on offer, answer calls, and keep the host's view of the
 * model list current.
 *
 * Reconnects with backoff whenever the socket drops, except when the host
 * refuses the session (4001) or the version (4004): retrying with the same
 * token or the same build cannot succeed, so the process says why on stdout
 * and exits, and the desktop starts a new one when something has changed.
 *
 * It also gives a socket up when the host goes quiet for longer than its
 * heartbeat allows (`nodeSilenceLimitMs`). The host drops a node that stops
 * answering pings, but on a path that died without a close (a relay such as
 * the tsnet proxy keeps its local end open) the node never hears that, and
 * would keep reporting itself connected to a host that no longer lists it.
 */
import { gunzipSync } from "node:zlib";
import WebSocket from "ws";
import {
  NODE_CLOSE,
  NODE_GZIP_MAGIC,
  NODE_MAX_FRAME_BYTES,
  NODE_PING_MS_DEFAULT,
  NODE_PING_MS_MAX,
  NODE_PROTOCOL_VERSION,
  NODE_STDOUT,
  nodePingMs,
  nodeSilenceLimitMs,
  type HostToNode,
  type NodeToHost,
} from "./protocol.ts";
import { toNodeFailure, type NodeService } from "./service.ts";

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** The host's ping interval from its welcome, or null when it gave none
 * usable (an older host, which pings every `NODE_PING_MS_DEFAULT`). */
export function welcomePingMs(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 100 ? Math.min(raw, NODE_PING_MS_MAX) : null;
}

function modelsPollMs(): number {
  const raw = Number(process.env.NODE_MODELS_POLL_MS);
  return Number.isFinite(raw) && raw >= 100 ? raw : 3_000;
}

export interface NodeOffer {
  models: unknown[];
  slots: number | null;
}

export interface TunnelOptions {
  apiUrl: string;
  nodeId: string;
  name: string;
  token: string;
  offer: () => Promise<NodeOffer>;
  service: NodeService;
  /** Called once when the process should end (refused session or version). */
  onFatal: (code: number) => void;
  /** Where the status lines for the desktop go: stdout, unless a test gives
   * each tunnel its own, so a stopped one's last line cannot reach the next. */
  log?: (line: string) => void;
}

function frameBytes(data: WebSocket.RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

/**
 * A frame's text, or null for one this node will not read. A binary frame is
 * a gzipped call (`NODE_GZIP_MAGIC`), inflated to at most
 * `NODE_MAX_FRAME_BYTES`: the host is not trusted with this node's memory.
 * Inflated synchronously so frames are still handled in the order they came
 * (a `cancel` must never overtake its call).
 */
export function frameText(data: WebSocket.RawData, isBinary: boolean): string | null {
  const bytes = frameBytes(data);
  if (!isBinary) return bytes.toString("utf8");
  if (bytes.length < NODE_GZIP_MAGIC.length || !bytes.subarray(0, NODE_GZIP_MAGIC.length).equals(NODE_GZIP_MAGIC)) return null;
  try {
    return gunzipSync(bytes, { maxOutputLength: NODE_MAX_FRAME_BYTES }).toString("utf8");
  } catch {
    return null;
  }
}

export function startTunnel(opts: TunnelOptions): { stop(): void } {
  let ws: WebSocket | null = null;
  let attempt = 0;
  let stopped = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let lastOffer = "";
  const inFlight = new Map<string, AbortController>();
  const log = opts.log ?? ((line: string) => { console.log(line); });

  const send = (message: NodeToHost) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  const poll = () => {
    void opts
      .offer()
      .then((offer) => {
        const text = JSON.stringify(offer);
        if (text === lastOffer) return;
        lastOffer = text;
        send({ type: "models", models: offer.models, slots: offer.slots });
      })
      .catch(() => undefined);
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  function connect(): void {
    if (stopped) return;
    const wsBase = opts.apiUrl.replace(/\/+$/, "").replace(/^http/, "ws");
    const socket = new WebSocket(`${wsBase}/ws/node?token=${encodeURIComponent(opts.token)}`, { maxPayload: NODE_MAX_FRAME_BYTES });
    ws = socket;

    // Any frame from the host shows the path is alive. Armed from the dial,
    // so a handshake that never completes is given up too; until the welcome
    // says how often this host pings, this build's own interval is assumed.
    let pingMs = nodePingMs();
    let silence: NodeJS.Timeout | null = null;
    const heard = () => {
      if (silence) clearTimeout(silence);
      const limit = nodeSilenceLimitMs(pingMs);
      silence = setTimeout(() => {
        console.error(`[node] nothing from the server for ${String(Math.round(limit / 1000))}s; reconnecting`);
        // Not close(): its handshake cannot finish on a dead path. The close
        // event that follows reports the disconnect and schedules the retry.
        socket.terminate();
      }, limit);
    };
    heard();

    // Bytes count as hearing from the host, not only whole frames: a frame is
    // reported once all of it has arrived, and a long conversation's call
    // (megabytes) over a slow relay can take longer than the silence limit,
    // with the host's pings queued behind it. Answering with a pong as the
    // bytes come tells the host the same thing, so it does not drop a node
    // that is busy receiving. A path that carries nothing is still given up.
    // Pongs only after the welcome: the host reads the first frame as the hello.
    let welcomed = false;
    let lastPongAt = 0;
    // Taken on upgrade, listened to on open: a `data` listener added before
    // ws has added its own would take the bytes that came with the handshake.
    let transport: NodeJS.ReadableStream | null = null;
    socket.on("upgrade", (response) => { transport = response.socket; });

    socket.on("open", () => {
      transport?.on("data", () => {
        if (ws !== socket) return;
        heard();
        const now = Date.now();
        if (welcomed && now - lastPongAt >= pingMs / 3) {
          lastPongAt = now;
          send({ type: "pong" });
        }
      });
      void opts
        .offer()
        .catch((): NodeOffer => ({ models: [], slots: null }))
        .then((offer) => {
          lastOffer = JSON.stringify(offer);
          send({
            type: "hello",
            version: NODE_PROTOCOL_VERSION,
            nodeId: opts.nodeId,
            name: opts.name,
            platform: process.platform,
            slots: offer.slots,
            models: offer.models,
            encodings: ["gzip"],
            toolArgs: true,
          });
        });
    });

    socket.on("message", (data, isBinary) => {
      heard();
      const text = frameText(data, isBinary);
      if (text === null) {
        // Only a call comes binary: dropping it in silence would leave the
        // host waiting on it for good, with this socket's pongs still saying
        // all is well. Closing fails it there at once.
        socket.close(NODE_CLOSE.protocol, "Unreadable frame");
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof raw !== "object" || raw === null) return;
      const msg = raw as HostToNode;
      if (msg.type === "welcome") {
        welcomed = true;
        attempt = 0;
        // An older host pings at the default, whatever this process's own
        // environment says.
        pingMs = welcomePingMs(msg.pingMs) ?? NODE_PING_MS_DEFAULT;
        heard();
        log(NODE_STDOUT.connected);
        log(`${NODE_STDOUT.disabled} ${msg.disabled ? "on" : "off"}`);
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(poll, modelsPollMs());
        return;
      }
      if (msg.type === "status") {
        log(`${NODE_STDOUT.disabled} ${msg.disabled ? "on" : "off"}`);
        return;
      }
      if (msg.type === "ping") {
        lastPongAt = Date.now();
        send({ type: "pong" });
        return;
      }
      if (msg.type === "cancel") {
        inFlight.get(msg.id)?.abort();
        return;
      }
      // The host's frame is a claim: only a call with a string id runs.
      if ((msg.type as string) !== "call" || typeof (msg as { id?: unknown }).id !== "string") return;
      const { id, method, params } = msg;
      const controller = new AbortController();
      inFlight.set(id, controller);
      void opts.service
        .handle(method, params, controller.signal, (event) => { send({ type: "chunk", id, event }); })
        .then((value) => { send({ type: "result", id, ok: true, value }); })
        .catch((err: unknown) => {
          const failure = toNodeFailure(err, controller.signal);
          send({ type: "result", id, ok: false, error: failure.message, ...(failure.code ? { code: failure.code } : {}) });
        })
        .finally(() => inFlight.delete(id));
    });

    socket.on("error", (err) => {
      console.error(`[node] socket error: ${err.message}`);
    });

    socket.on("close", (code, reason) => {
      if (silence) clearTimeout(silence);
      silence = null;
      if (ws === socket) ws = null;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      log(NODE_STDOUT.disconnected);
      if (stopped) return;
      if (code === NODE_CLOSE.unauthorized) {
        log(NODE_STDOUT.unauthorized);
        stopped = true;
        opts.onFatal(code);
        return;
      }
      if (code === NODE_CLOSE.version || code === NODE_CLOSE.replaced || code === NODE_CLOSE.limit) {
        log(`${NODE_STDOUT.refused} ${reason.toString("utf8")}`);
        stopped = true;
        opts.onFatal(code);
        return;
      }
      scheduleReconnect();
    });
  }

  connect();
  return {
    stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
      for (const controller of inFlight.values()) controller.abort();
      ws?.close(1000, "Stopping");
    },
  };
}
