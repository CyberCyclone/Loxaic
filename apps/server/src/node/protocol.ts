/**
 * The wire protocol between a host and a device node (#371): a desktop,
 * connected to the host as a client, that runs llama.cpp models of its own and
 * offers them to the host. Shared by both ends — the host's `ws/node.ts` and
 * `devices/registry.ts`, and the node's `node/tunnel-client.ts`.
 *
 * The node dials `/ws/node?token=` with its owner's session token (the host
 * cannot dial a client) and keeps the socket open. Frames are JSON text.
 *
 * Node → host: `hello` first, within the host's deadline; then `models` when
 * its list changes, `chunk`s and one `result` per call, and `pong`.
 * Host → node: `welcome` (or a close), `status`, `call`s, `cancel`s, `ping`.
 *
 * A call is answered by exactly one `result`, and a `complete` call streams
 * `chunk`s before it. A closed socket fails every call in flight at once on
 * both ends, and so does a missed heartbeat — a laptop whose lid closed keeps
 * its socket half-open, and a run on it must fail in seconds, not hang.
 */

/** Bumped on any change a node of the previous version would misread. */
export const NODE_PROTOCOL_VERSION = 1;

export const NODE_CLOSE = {
  /** A newer connection for the same device replaced this one. The node
   * exits rather than retry: two copies of one machine (a copied data
   * directory) would otherwise take the device from each other forever. */
  replaced: 4000,
  /** The session is missing, invalid, expired or banned. The node exits; a
   * retry with the same token cannot succeed. */
  unauthorized: 4001,
  /** A malformed frame, or no valid `hello` in time. */
  protocol: 4002,
  /** Host and node speak different protocol versions. */
  version: 4004,
  /** Two pings went unanswered. */
  heartbeat: 4008,
  /** The user already has as many devices as a host keeps for one person. The
   * node exits; the reason says what to forget. */
  limit: 4009,
  /** The device was forgotten while this connection was being set up. The
   * node reconnects, as a new device. */
  forgotten: 4010,
} as const;

/** How often the host pings, and how many missed pongs close the socket. */
export const NODE_PING_MS_DEFAULT = 15_000;
export const NODE_MISSED_PINGS = 2;

/** The longest ping interval either end uses: past this, a dead socket would
 * go unnoticed for most of an hour. The host caps its own interval here too,
 * so its welcome never names one the node would not honour. */
export const NODE_PING_MS_MAX = 5 * 60_000;

/** Read at call time so a test can shorten the heartbeat. */
export function nodePingMs(): number {
  const raw = Number(process.env.NODE_PING_MS);
  return Number.isFinite(raw) && raw >= 100 ? Math.min(raw, NODE_PING_MS_MAX) : NODE_PING_MS_DEFAULT;
}

/**
 * How long a node waits without a frame from its host before it gives the
 * socket up and dials again: one ping longer than the host waits for pongs.
 * A node whose path to the host died without a close (a relay such as the
 * tsnet proxy keeps its local end open) would otherwise sit on that socket
 * forever, saying it is connected while the host has long since dropped it.
 */
export function nodeSilenceLimitMs(pingMs: number): number {
  return pingMs * (NODE_MISSED_PINGS + 1);
}

/** The largest frame either end accepts. A completion's request carries a
 * whole conversation, images included (as data URLs). */
export const NODE_MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** A gzipped binary frame starts with these bytes; a node reads no other
 * binary frame. */
export const NODE_GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

/** The smallest call the host gzips for a node that reads gzip. A long
 * conversation's call is megabytes of JSON, about a sixth of that gzipped;
 * small frames are not worth the work. */
export const NODE_GZIP_MIN_BYTES = 64 * 1024;

export const NODE_HELLO_DEADLINE_MS = 10_000;

/** What a node prints on stdout, one line each, for the desktop supervisor
 * (the only reader). The socket URL carries the token and is never printed. */
export const NODE_STDOUT = {
  connected: "LOXAIC_NODE_CONNECTED",
  disconnected: "LOXAIC_NODE_DISCONNECTED",
  unauthorized: "LOXAIC_NODE_UNAUTHORIZED",
  /** Followed by a space and the host's reason. */
  refused: "LOXAIC_NODE_REFUSED",
  /** Followed by a space and `on` or `off`: an admin's switch. */
  disabled: "LOXAIC_NODE_DISABLED",
} as const;

// ── Node → host ──────────────────────────────────────────────────────────────

export interface NodeHello {
  type: "hello";
  version: number;
  /** The desktop's `instanceId`. Not a secret; the host keys a device by
   * (user, instanceId), never by this alone. */
  nodeId: string;
  name: string;
  platform: string;
  /** How many requests the node serves at once across its models, or null
   * when it cannot say. Kept for hosts that predate each model's own `slots`;
   * a newer host reads it only for a model that has none. */
  slots: number | null;
  /** `NodeModel`s (devices/policy.ts) — a claim; the host sanitizes it. Each
   * may carry `slots`, that model's own count; absent means not told, never
   * 0 (`deviceModelSlots`). */
  models: unknown[];
  /** Frame encodings this node reads besides JSON text. With "gzip", the
   * host may send a large call as a gzipped binary frame. Absent from an
   * older node, which is only ever sent text. */
  encodings?: string[];
  /** That this node sends `tool_args` events when a call asks for them
   * (`reportToolArgs`). Absent from an older node, which sends nothing while
   * a tool call is being written. */
  toolArgs?: boolean;
}

export interface NodeModelsMessage {
  type: "models";
  /** As on `NodeHello`. */
  slots: number | null;
  models: unknown[];
}

export interface NodeChunkMessage {
  type: "chunk";
  id: string;
  /** A `StreamEvent` (inference/provider.ts). */
  event: unknown;
}

/** Why a call failed, where the host does something other than show the text. */
export type NodeErrorCode =
  /** The prompt does not fit the model's window: the host compacts. */
  | "context_overflow"
  /** The model is not a downloaded, enabled model on this device. */
  | "unavailable"
  /** Pinned models leave no memory for it. */
  | "no_room"
  /** The node is serving as many requests as it will. */
  | "busy"
  /** The call was cancelled. */
  | "aborted"
  /** The node, or its llama.cpp, refused the call's shape or its target. */
  | "refused"
  /** The device's own llama.cpp is not running; the message says why. */
  | "runtime_down";

export type NodeResultMessage =
  | { type: "result"; id: string; ok: true; value?: unknown }
  | { type: "result"; id: string; ok: false; error: string; code?: NodeErrorCode };

export interface NodePongMessage {
  type: "pong";
}

export type NodeToHost = NodeHello | NodeModelsMessage | NodeChunkMessage | NodeResultMessage | NodePongMessage;

// ── Host → node ──────────────────────────────────────────────────────────────

export interface NodeWelcome {
  type: "welcome";
  deviceId: string;
  slug: string;
  /** Whether an admin has switched this device off; `status` updates it. */
  disabled: boolean;
  /** How often this host pings, so the node knows how long a silence means
   * the socket is dead (`nodeSilenceLimitMs`). Absent from an older host,
   * which pings every `NODE_PING_MS_DEFAULT`. */
  pingMs?: number;
}

export interface NodeStatusMessage {
  type: "status";
  disabled: boolean;
}

export type NodeMethod = "complete" | "admin";

export interface NodeCallMessage {
  type: "call";
  id: string;
  method: NodeMethod;
  params: unknown;
}

export interface NodeCancelMessage {
  type: "cancel";
  id: string;
}

export interface NodePingMessage {
  type: "ping";
}

export type HostToNode = NodeWelcome | NodeStatusMessage | NodeCallMessage | NodeCancelMessage | NodePingMessage;

// ── Call parameters ──────────────────────────────────────────────────────────

/** `complete`: one model request, run by the node's own `streamCompletion`.
 * Everything here is checked again on the node (node/complete.ts). */
export interface CompleteParams {
  /** The model's bare id on the node — never a `slug::` reference. */
  model: string;
  messages: unknown[];
  tools?: unknown[];
  toolChoice?: "auto" | "none" | "required" | { name: string };
  reportProgress?: boolean;
  /** Send `tool_args` events: only a host that asks for them can read them. */
  reportToolArgs?: boolean;
  maxTokens?: number;
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  /** A field of its own, never inside `thinking`: a node from before it
   * ignores a top-level field and refuses an unknown thinking one. */
  thinkingBudget?: { tokens: number; message?: string };
  thinking?: Record<string, unknown>;
}

/** `admin`: one of the node's local-model admin requests, forwarded by the
 * host for the device's owner. The node checks it against its own allowlist
 * (node/admin-allowlist.ts) before it reaches a route. */
export interface AdminParams {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Path below `/v1/admin/local-models`, e.g. `/downloads`; "" for the list. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface AdminResult {
  status: number;
  body: unknown;
}

export function deviceOfflineMessage(name: string | null): string {
  return `${name ? `"${name}"` : "The device this model runs on"} is not connected right now. Pick another model, or open Loxaic on that machine.`;
}
