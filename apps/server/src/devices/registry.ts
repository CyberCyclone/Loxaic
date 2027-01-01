/**
 * Which device nodes are connected to this host right now, and the call layer
 * over their sockets (#371). Process-local, like the executor registry (#78
 * owns multi-process).
 *
 * Keyed by the device's row id, which is per (user, machine): a second socket
 * for the same device replaces the first — a desktop that restarted before
 * the host noticed its old socket die is the common case.
 *
 * A call has no deadline of its own (a completion runs as long as the model
 * talks); the heartbeat is what bounds it. A device that stops answering pings
 * is dropped and every call on it fails at once, which is the difference
 * between a run that says "the device went away" within half a minute and one
 * that hangs on a half-open TCP connection for an hour.
 */
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import type { NodeModel } from "./policy.ts";
import {
  deviceOfflineMessage,
  NODE_CLOSE,
  NODE_GZIP_MIN_BYTES,
  NODE_MAX_FRAME_BYTES,
  NODE_MISSED_PINGS,
  nodePingMs,
  type HostToNode,
  type NodeErrorCode,
  type NodeMethod,
  type NodeResultMessage,
} from "../node/protocol.ts";

export class DeviceOfflineError extends Error {
  constructor(name: string | null) {
    super(deviceOfflineMessage(name));
    this.name = "DeviceOfflineError";
  }
}

/** The node answered with a failure; `message` is its own, already fit to show. */
export class NodeCallError extends Error {
  readonly code: NodeErrorCode | null;
  constructor(message: string, code: NodeErrorCode | null = null) {
    super(message);
    this.name = "NodeCallError";
    this.code = code;
  }
}

/** What `ws/node.ts` hands over once a hello has been validated. */
export interface NodeConnection {
  deviceId: string;
  userId: string;
  name: string;
  /** A frame already encoded: text is JSON, binary a gzipped call. */
  sendFrame(frame: string | Buffer): void;
  close(code: number, reason: string): void;
  /** Whether the node said in its hello that it reads gzipped frames. */
  gzip?: boolean;
  /** Whether it said there that it passes on a tool call as it is written. */
  toolArgs?: boolean;
}

interface Pending {
  onChunk?: (event: unknown) => void;
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout | null;
}

interface Entry {
  conn: NodeConnection;
  models: NodeModel[];
  slots: number | null;
  pending: Map<string, Pending>;
  heartbeat: NodeJS.Timeout;
  missed: number;
  connectedAt: number;
  /** The frames not yet sent, behind a call still being gzipped; null when
   * nothing waits. */
  outbox: Promise<void> | null;
}

const gzip = promisify(gzipCallback);

/**
 * Sends a frame, or a frame still being made (a gzipped call; null when it is
 * no longer wanted), in the order the frames were issued: a `status` or a
 * later call never reaches the node before the call it followed.
 */
function post(entry: Entry, frame: string | Buffer | Promise<string | Buffer | null>): void {
  if (!entry.outbox && !(frame instanceof Promise)) {
    entry.conn.sendFrame(frame);
    return;
  }
  const mine: Promise<void> = (entry.outbox ?? Promise.resolve())
    .then(() => frame)
    .then((ready) => {
      if (ready !== null) entry.conn.sendFrame(ready);
    })
    .finally(() => {
      if (entry.outbox === mine) entry.outbox = null;
    });
  entry.outbox = mine;
}

const message = (m: HostToNode): string => JSON.stringify(m);

const byId = new Map<string, Entry>();
/** Survives disconnects, so an offline message can still name the device. */
const lastKnownName = new Map<string, string>();
const listeners = new Set<(deviceId: string, online: boolean) => void>();

/** Called when a device connects, disconnects, or changes its model list. */
export function onDeviceNodeChange(fn: (deviceId: string, online: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(deviceId: string, online: boolean): void {
  for (const fn of listeners) {
    try {
      fn(deviceId, online);
    } catch {
      // A listener's failure is its own.
    }
  }
}

/** A device's row changed (shared, switched off, forgotten): whatever caches
 * what it offers must ask again. */
export function notifyDeviceChange(deviceId: string): void {
  notify(deviceId, byId.has(deviceId));
}

/** Every call in flight on a node that is gone fails as "offline": whether it
 * dropped, missed its heartbeat or was replaced, that process will never
 * answer. */
function failPending(entry: Entry): void {
  for (const [id, p] of entry.pending) {
    if (p.timer) clearTimeout(p.timer);
    entry.pending.delete(id);
    p.reject(new DeviceOfflineError(entry.conn.name));
  }
}

function drop(entry: Entry): void {
  clearInterval(entry.heartbeat);
  failPending(entry);
  if (byId.get(entry.conn.deviceId) === entry) {
    byId.delete(entry.conn.deviceId);
    notify(entry.conn.deviceId, false);
  }
}

/**
 * Registers a freshly connected node. Returns the unregister function its
 * socket's close handler calls; only this connection's own entry is removed by
 * it, never a newer one that replaced it.
 */
export function registerNode(
  conn: NodeConnection,
  initial: { models: NodeModel[]; slots: number | null },
): () => void {
  const existing = byId.get(conn.deviceId);
  if (existing) {
    drop(existing);
    existing.conn.close(NODE_CLOSE.replaced, "Another copy of this device connected to the host in its place.");
  }
  const entry: Entry = {
    conn,
    models: initial.models,
    slots: initial.slots,
    pending: new Map(),
    missed: 0,
    connectedAt: Date.now(),
    outbox: null,
    heartbeat: setInterval(() => {
      if (entry.missed >= NODE_MISSED_PINGS) {
        // Dropped here rather than when the socket's close event comes: a
        // half-open socket may not report its close for minutes.
        drop(entry);
        conn.close(NODE_CLOSE.heartbeat, "Heartbeat timed out");
        return;
      }
      entry.missed += 1;
      post(entry, message({ type: "ping" }));
    }, nodePingMs()),
  };
  entry.heartbeat.unref();
  byId.set(conn.deviceId, entry);
  lastKnownName.set(conn.deviceId, conn.name);
  notify(conn.deviceId, true);
  return () => {
    drop(entry);
  };
}

export function handleNodePong(deviceId: string): void {
  const entry = byId.get(deviceId);
  if (entry) entry.missed = 0;
}

export function updateNodeModels(deviceId: string, models: NodeModel[], slots: number | null): void {
  const entry = byId.get(deviceId);
  if (!entry) return;
  entry.models = models;
  entry.slots = slots;
  notify(deviceId, true);
}

export function handleNodeChunk(deviceId: string, id: string, event: unknown): void {
  byId.get(deviceId)?.pending.get(id)?.onChunk?.(event);
}

export function handleNodeResult(deviceId: string, msg: NodeResultMessage): void {
  const entry = byId.get(deviceId);
  const p = entry?.pending.get(msg.id);
  if (!entry || !p) return; // a late answer to a call already cancelled
  entry.pending.delete(msg.id);
  if (p.timer) clearTimeout(p.timer);
  if (msg.ok) p.resolve(msg.value);
  else p.reject(new NodeCallError(typeof msg.error === "string" ? msg.error.slice(0, 2000) : "The device refused the request.", msg.code ?? null));
}

/** Tell a connected node an admin switched it off or on. */
export function setNodeDisabled(deviceId: string, disabled: boolean): void {
  const entry = byId.get(deviceId);
  if (entry) post(entry, message({ type: "status", disabled }));
}

/** A connected node's live state, or null when it is not connected. */
export function liveNode(deviceId: string): { models: NodeModel[]; slots: number | null; connectedAt: number } | null {
  const entry = byId.get(deviceId);
  return entry ? { models: entry.models, slots: entry.slots, connectedAt: entry.connectedAt } : null;
}

/** Close a device's connection, if it has one. */
export function closeNode(deviceId: string, code: number, reason: string): void {
  byId.get(deviceId)?.conn.close(code, reason);
}

export function isNodeOnline(deviceId: string): boolean {
  return byId.has(deviceId);
}

function abortError(): Error {
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}

/**
 * Send one call and wait for its result. `onChunk` receives every chunk the
 * node streams first. An abort sends `cancel` and rejects at once with an
 * AbortError; the node's late answer is ignored.
 */
export function callNode(
  deviceId: string,
  method: NodeMethod,
  params: unknown,
  opts: { signal?: AbortSignal; onChunk?: (event: unknown) => void; timeoutMs?: number } = {},
): Promise<unknown> {
  const entry = byId.get(deviceId);
  if (!entry) return Promise.reject(new DeviceOfflineError(lastKnownName.get(deviceId) ?? null));
  if (opts.signal?.aborted) return Promise.reject(abortError());
  const id = randomUUID();
  const frame = message({ type: "call", id, method, params });
  // The node would refuse it (its maxPayload, or the cap on what a gzipped
  // frame may inflate to), and a refused frame must never leave a call
  // waiting on an answer that cannot come.
  if (Buffer.byteLength(frame) > NODE_MAX_FRAME_BYTES) {
    return Promise.reject(new NodeCallError(`This conversation is too large to send to "${entry.conn.name}".`));
  }
  return new Promise<unknown>((resolve, reject) => {
    const onAbort = () => {
      if (!entry.pending.delete(id)) return;
      if (pending.timer) clearTimeout(pending.timer);
      post(entry, message({ type: "cancel", id }));
      reject(abortError());
    };
    const pending: Pending = {
      onChunk: opts.onChunk,
      resolve: (v) => {
        opts.signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      reject: (e) => {
        opts.signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
      timer: opts.timeoutMs
        ? setTimeout(() => {
            if (!entry.pending.delete(id)) return;
            post(entry, message({ type: "cancel", id }));
            pending.reject(new NodeCallError(`"${entry.conn.name}" did not answer in time.`));
          }, opts.timeoutMs)
        : null,
    };
    entry.pending.set(id, pending);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (!entry.conn.gzip || Buffer.byteLength(frame) < NODE_GZIP_MIN_BYTES) {
      post(entry, frame);
      return;
    }
    // Pending already, so a drop or an abort while it compresses ends the
    // call as it would any other; it is sent only if still wanted (an abort
    // queues its `cancel` behind it, and a call that no longer waits is not
    // worth the node's time).
    post(
      entry,
      gzip(frame).then(
        (packed) => (entry.pending.get(id) === pending ? packed : null),
        (err: unknown) => {
          if (entry.pending.delete(id)) {
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(err instanceof Error ? err : new Error(String(err)));
          }
          return null;
        },
      ),
    );
  });
}

/** Whether a connected device passes on a tool call as it is written, when
 * asked to: an older one is silent for as long as the call takes. */
export function nodeReportsToolArgs(deviceId: string): boolean {
  return byId.get(deviceId)?.conn.toolArgs === true;
}

function minutesText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? "too long" : minutes === 1 ? "a minute" : minutes === 60 ? "an hour" : `${String(minutes)} minutes`;
}

/**
 * A call whose chunks are consumed as they arrive: yields each chunk, and
 * returns the call's result. Ending the iteration early (a `break`, or the
 * consumer throwing) cancels the call on the node.
 */
export async function* streamNodeCall(
  deviceId: string,
  method: NodeMethod,
  params: unknown,
  signal?: AbortSignal,
  /** Give the call up once nothing has arrived for this long. A connected
   * device answers pings whatever its model is doing, so a call could wait
   * for good on one that had stopped. Any chunk starts it again. None for a
   * call that may have nothing to send for a long while and be well. */
  silenceMs?: number,
): AsyncGenerator<unknown, unknown, unknown> {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let settled: { ok: true; value: unknown } | { ok: false; error: Error } | null = null;
  // Read through a function: an await changes it, and TypeScript would
  // otherwise keep the narrowing from before the await.
  const outcome = () => settled;
  const local = new AbortController();
  const forward = () => { local.abort(); };
  signal?.addEventListener("abort", forward, { once: true });
  if (signal?.aborted) local.abort();
  callNode(deviceId, method, params, {
    signal: local.signal,
    onChunk: (event) => {
      queue.push(event);
      wake?.();
    },
  }).then(
    (value) => {
      settled = { ok: true, value };
      wake?.();
    },
    (error: unknown) => {
      settled = { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
      wake?.();
    },
  );
  try {
    for (;;) {
      while (queue.length > 0) yield queue.shift();
      const done = outcome();
      if (done) {
        if (done.ok) return done.value;
        throw done.error;
      }
      const silent = await new Promise<boolean>((r) => {
        const timer = silenceMs ? setTimeout(() => { r(true); }, silenceMs) : null;
        timer?.unref();
        wake = () => {
          if (timer) clearTimeout(timer);
          r(false);
        };
      });
      wake = null;
      if (silent) throw new NodeCallError(`"${byId.get(deviceId)?.conn.name ?? "The device"}" sent nothing for ${minutesText(silenceMs ?? 0)}, so its reply was given up on.`);
    }
  } finally {
    signal?.removeEventListener("abort", forward);
    // Left before the result: the consumer stopped reading. Cancel on the
    // node rather than let it generate into nowhere.
    if (!outcome()) local.abort();
  }
}

/** Test seam: drop every connection without closing anything. */
export function __resetNodeRegistryForTest(): void {
  for (const entry of byId.values()) clearInterval(entry.heartbeat);
  byId.clear();
  lastKnownName.clear();
}
