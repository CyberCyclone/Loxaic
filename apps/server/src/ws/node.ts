/**
 * `/ws/node?token=` — where a desktop running models of its own connects to
 * offer them to this host (#371). Modelled on `ws/executor.ts`.
 *
 * Authenticated like every other socket (`resolveSessionFromToken`, ban
 * included) and re-checked on a timer: a node holds a long-lived socket, and a
 * user banned mid-session must lose it. The first frame must be a valid
 * `hello` within the deadline. The device row is per (user, machine), so a
 * user who learned another's machine id gets a row of their own, never the
 * other user's.
 *
 * Everything the node sends is a claim: its model list is sanitized before
 * anyone sees it (devices/policy.ts), and chunks and results only ever reach
 * the call that asked for them (devices/registry.ts).
 */
import type { FastifyInstance } from "fastify";
import { deviceProviderId } from "@loxaic/types";
import { resolveSessionFromToken } from "../auth/middleware";
import { cleanLabel, sanitizeNodeModels, slotCount } from "../devices/policy.ts";
import {
  handleNodeChunk,
  handleNodePong,
  handleNodeResult,
  registerNode,
  updateNodeModels,
} from "../devices/registry.ts";
import { DeviceLimitError, deviceExists, saveDeviceModels, touchDevice, upsertDevice } from "../devices/store.ts";
import { kickScheduler } from "../inference/scheduler.ts";
import {
  NODE_CLOSE,
  NODE_HELLO_DEADLINE_MS,
  NODE_MAX_FRAME_BYTES,
  NODE_PROTOCOL_VERSION,
  nodePingMs,
  type HostToNode,
  type NodeHello,
  type NodeResultMessage,
} from "../node/protocol.ts";

interface WsConnection {
  readonly readyState: number;
  readonly OPEN: number;
  pause(): void;
  resume(): void;
  close(code?: number, reason?: string): void;
  send(data: string | Buffer): void;
  on(event: "message", listener: (data: Buffer) => void): void;
  on(event: "close", listener: () => void): void;
}

const SESSION_RECHECK_MS = 60_000;
/** The desktop's instanceId (a UUID); kept to the executor's shape. */
const NODE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** The encodings this host knows, from those a node claims to read. */
function encodingsOf(raw: unknown): string[] {
  return Array.isArray(raw) && raw.includes("gzip") ? ["gzip"] : [];
}

export type HelloVerdict =
  | { ok: true; hello: Omit<NodeHello, "models"> & { models: NonNullable<ReturnType<typeof sanitizeNodeModels>> } }
  | { ok: false; code: number; reason: string };

/** A node's first frame, checked. A version mismatch gets its own close code
 * and a reason the desktop shows its user (WebSocket close reasons are capped
 * at 123 bytes, hence the brevity). */
export function validateNodeHello(raw: Record<string, unknown>): HelloVerdict {
  if (raw.type !== "hello") return { ok: false, code: NODE_CLOSE.protocol, reason: "Expected hello" };
  if (raw.version !== NODE_PROTOCOL_VERSION) {
    const newer = typeof raw.version === "number" && raw.version > NODE_PROTOCOL_VERSION;
    return {
      ok: false,
      code: NODE_CLOSE.version,
      reason: newer ? "The host runs an older Loxaic. Update the host." : "Update Loxaic on this device to share its models.",
    };
  }
  if (typeof raw.nodeId !== "string" || !NODE_ID_RE.test(raw.nodeId)) {
    return { ok: false, code: NODE_CLOSE.protocol, reason: "Invalid node id" };
  }
  const name = cleanLabel(raw.name, 64);
  if (!name) return { ok: false, code: NODE_CLOSE.protocol, reason: "Invalid name" };
  if (typeof raw.platform !== "string" || raw.platform.length === 0 || raw.platform.length > 32) {
    return { ok: false, code: NODE_CLOSE.protocol, reason: "Invalid platform" };
  }
  const models = sanitizeNodeModels(raw.models);
  if (!models) return { ok: false, code: NODE_CLOSE.protocol, reason: "Invalid model list" };
  return {
    ok: true,
    hello: {
      type: "hello",
      version: NODE_PROTOCOL_VERSION,
      nodeId: raw.nodeId,
      name,
      platform: raw.platform,
      slots: slotCount(raw.slots),
      models,
      encodings: encodingsOf(raw.encodings),
      toolArgs: raw.toolArgs === true,
    },
  };
}

export function nodeWsHandler(app: FastifyInstance) {
  app.get("/ws/node", { websocket: true }, async (socket: WsConnection, request) => {
    // See ws/chat.ts for why this must happen before the async auth check.
    socket.pause();
    // A close on a paused socket never completes its handshake; resume first.
    const reject = (code: number, reason: string) => {
      socket.resume();
      socket.close(code, reason);
    };

    const url = new URL(request.url, `http://${request.headers.host ?? ""}`);
    const token = url.searchParams.get("token");
    if (!token) {
      reject(NODE_CLOSE.unauthorized, "Missing token");
      return;
    }
    const session = await resolveSessionFromToken(token);
    if (!session) {
      reject(NODE_CLOSE.unauthorized, "Invalid session");
      return;
    }
    const userId = session.user.id;

    let deviceId: string | null = null;
    let unregister: (() => void) | null = null;
    let helloing = false;
    let closed = false;
    // Read through a function: the awaits below change it, and TypeScript
    // keeps the narrowing from before them.
    const isClosed = () => closed;
    const sendFrame = (frame: string | Buffer) => {
      if (socket.readyState === socket.OPEN) socket.send(frame);
    };
    const send = (message: HostToNode) => { sendFrame(JSON.stringify(message)); };

    const helloTimer = setTimeout(() => {
      if (!deviceId) socket.close(NODE_CLOSE.protocol, "Expected hello");
    }, NODE_HELLO_DEADLINE_MS);

    const recheck = setInterval(() => {
      void resolveSessionFromToken(token)
        .then((fresh) => {
          if (fresh?.user.id !== userId) socket.close(NODE_CLOSE.unauthorized, "Session expired");
        })
        // Failing to ask is not evidence the session is gone; ask again next tick.
        .catch(() => undefined);
    }, SESSION_RECHECK_MS);

    socket.on("message", (raw: Buffer) => {
      if (raw.length > NODE_MAX_FRAME_BYTES) {
        socket.close(NODE_CLOSE.protocol, "Frame too large");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        socket.close(NODE_CLOSE.protocol, "Invalid JSON");
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        socket.close(NODE_CLOSE.protocol, "Invalid message");
        return;
      }
      const msg = parsed as Record<string, unknown>;

      if (!deviceId) {
        if (helloing) return; // frames before the welcome are not ours to read
        const verdict = validateNodeHello(msg);
        if (!verdict.ok) {
          socket.close(verdict.code, verdict.reason);
          return;
        }
        helloing = true;
        clearTimeout(helloTimer);
        const { hello } = verdict;
        void upsertDevice({ userId, instanceId: hello.nodeId, name: hello.name, platform: hello.platform })
          .then(async (device) => {
            if (isClosed()) return;
            await saveDeviceModels(device.id, hello.models);
            if (isClosed()) return;
            deviceId = device.id;
            unregister = registerNode(
              {
                deviceId: device.id,
                userId,
                name: device.name,
                sendFrame,
                close: (code, reason) => { socket.close(code, reason); },
                gzip: hello.encodings?.includes("gzip") ?? false,
                toolArgs: hello.toolArgs === true,
              },
              { models: hello.models, slots: hello.slots },
            );
            // Forgotten between upsertDevice and now: it must not stay
            // connected under a row nobody can see. It reconnects as new.
            if (!(await deviceExists(device.id))) {
              socket.close(NODE_CLOSE.forgotten, "This device was forgotten");
              return;
            }
            send({ type: "welcome", deviceId: device.id, slug: device.slug, disabled: device.adminDisabled, pingMs: nodePingMs() });
          })
          .catch((err: unknown) => {
            if (err instanceof DeviceLimitError) {
              socket.close(NODE_CLOSE.limit, err.message);
              return;
            }
            request.log.error({ err }, "device node registration failed");
            socket.close(1011, "Could not register this device");
          });
        return;
      }

      if (msg.type === "pong") {
        handleNodePong(deviceId);
      } else if (msg.type === "chunk") {
        if (typeof msg.id === "string") handleNodeChunk(deviceId, msg.id, msg.event);
      } else if (msg.type === "result") {
        if (typeof msg.id === "string" && typeof msg.ok === "boolean") handleNodeResult(deviceId, msg as unknown as NodeResultMessage);
      } else if (msg.type === "models") {
        const models = sanitizeNodeModels(msg.models);
        if (!models) return;
        const id = deviceId;
        updateNodeModels(id, models, slotCount(msg.slots));
        // A model that just loaded can say it has more slots than the floor
        // it was queued under: let its waiting runs in now, not at the next
        // release.
        kickScheduler(deviceProviderId(id));
        void saveDeviceModels(id, models).catch((err: unknown) => {
          request.log.warn({ err }, "could not store a device's model list");
        });
      }
      // Anything else is ignored rather than fatal.
    });

    socket.on("close", () => {
      closed = true;
      clearTimeout(helloTimer);
      clearInterval(recheck);
      unregister?.();
      // When it was last here, for "last seen" while it is away.
      if (deviceId) void touchDevice(deviceId).catch(() => undefined);
    });

    socket.resume();
  });
}
