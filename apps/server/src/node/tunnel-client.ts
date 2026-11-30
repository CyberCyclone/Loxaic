/**
 * The node's end of the socket to its host (#371): dial `/ws/node`, say hello
 * with the models on offer, answer calls, and keep the host's view of the
 * model list current.
 *
 * Reconnects with backoff whenever the socket drops, except when the host
 * refuses the session (4001) or the version (4004): retrying with the same
 * token or the same build cannot succeed, so the process says why on stdout
 * and exits, and the desktop starts a new one when something has changed.
 */
import WebSocket from "ws";
import {
  NODE_CLOSE,
  NODE_MAX_FRAME_BYTES,
  NODE_PROTOCOL_VERSION,
  NODE_STDOUT,
  type HostToNode,
  type NodeToHost,
} from "./protocol.ts";
import { toNodeFailure, type NodeService } from "./service.ts";

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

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
}

function frameText(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export function startTunnel(opts: TunnelOptions): { stop(): void } {
  let ws: WebSocket | null = null;
  let attempt = 0;
  let stopped = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let lastOffer = "";
  const inFlight = new Map<string, AbortController>();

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

    socket.on("open", () => {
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
          });
        });
    });

    socket.on("message", (data) => {
      let raw: unknown;
      try {
        raw = JSON.parse(frameText(data));
      } catch {
        return;
      }
      if (typeof raw !== "object" || raw === null) return;
      const msg = raw as HostToNode;
      if (msg.type === "welcome") {
        attempt = 0;
        console.log(NODE_STDOUT.connected);
        console.log(`${NODE_STDOUT.disabled} ${msg.disabled ? "on" : "off"}`);
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(poll, modelsPollMs());
        return;
      }
      if (msg.type === "status") {
        console.log(`${NODE_STDOUT.disabled} ${msg.disabled ? "on" : "off"}`);
        return;
      }
      if (msg.type === "ping") {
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
      if (ws === socket) ws = null;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      console.log(NODE_STDOUT.disconnected);
      if (stopped) return;
      if (code === NODE_CLOSE.unauthorized) {
        console.log(NODE_STDOUT.unauthorized);
        stopped = true;
        opts.onFatal(code);
        return;
      }
      if (code === NODE_CLOSE.version || code === NODE_CLOSE.replaced || code === NODE_CLOSE.limit) {
        console.log(`${NODE_STDOUT.refused} ${reason.toString("utf8")}`);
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
