import type { Stream } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db, eq } from "@loxaic/db";
import { mcpServers } from "@loxaic/db/schema";
import { isAdmin } from "../streams/authz.ts";
import { catalogEntry } from "./catalog.ts";
import { catalogChildSecrets, McpAdminRequiredError, runsHostCommand } from "./host-commands.ts";
import { mcpFetch } from "./http-fetch.ts";
import { decryptSecrets, redact } from "./secrets.ts";
import { MAX_TOOLS_PER_SERVER, sanitizeToolMeta, type SanitizedToolMeta } from "./sanitize.ts";

export type McpServerRow = typeof mcpServers.$inferSelect;

/** How long a connection may sit unused before the reaper closes it. */
const IDLE_TTL_MS = 15 * 60 * 1000;
const REAP_INTERVAL_MS = 5 * 60 * 1000;
export const CONNECT_TIMEOUT_MS = 10_000;
export const CALL_TIMEOUT_MS = 60_000;
/**
 * How long a failed connect is remembered. The registry connects every enabled
 * server at the start of every turn, and without this a server that cannot be
 * reached costs CONNECT_TIMEOUT_MS on every turn. `dropEntry` clears it, so
 * Test always really tries.
 */
export const CONNECT_FAILURE_TTL_MS = 30_000;

interface Entry {
  client: Client;
  /** row.updatedAt at connect time — an edited row invalidates the cache. */
  configStamp: string;
  lastUsedAt: number;
  tools: SanitizedToolMeta[] | null;
  /** Every value to scrub from an error: the row's secrets. */
  redactions: Record<string, string>;
}

// Keyed `${userId}:${serverId}`. Same shape as sandbox-manager: an `active`
// cache plus a `pending` map so concurrent tool calls share one connect.
const active = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry>>();
const recentFailures = new Map<string, { at: number; stamp: string; error: Error }>();

function keyOf(userId: string, serverId: string): string {
  return `${userId}:${serverId}`;
}

function stampOf(row: McpServerRow): string {
  return row.updatedAt.toISOString();
}

function rowSecrets(row: McpServerRow): Record<string, string> {
  return row.secrets ? decryptSecrets(row.secrets) : {};
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * What a stdio server is started with. A catalog server's launch comes from the
 * catalog on every connect and its row's `command` and `args` are ignored, so
 * rows from before they stopped being stored survive a version bump.
 */
export function stdioLaunch(
  row: McpServerRow,
  secrets: Record<string, string>,
): { command: string; args: string[]; env: Record<string, string> } {
  if (row.builtinKey) {
    // Never the row's own launch: older rows hold one that starts Electron
    // without the flag.
    const entry = catalogEntry(row.builtinKey);
    if (!entry) throw new Error(`built-in MCP server "${row.builtinKey}" is not in this version of Loxaic`);
    const launch = entry.resolveLaunch();
    // Never the row's own env either, and only the secrets the entry declares:
    // any user may add a catalog server, and `NODE_OPTIONS` in its env is code
    // run on the host (host-commands.ts). A declared key that an older form
    // saved in the row's env still reaches it, below a stored secret.
    const declared = { ...asStringRecord(row.env), ...secrets };
    const env = childEnv({}, catalogChildSecrets(declared, entry.secretKeys), launch.env);
    return { command: launch.command, args: launch.args, env };
  }
  if (!row.command) throw new Error("stdio MCP server has no command configured");
  const args = Array.isArray(row.args) ? (row.args as unknown[]).map(String) : [];
  return { command: row.command, args, env: childEnv(asStringRecord(row.env), secrets, {}) };
}

/** The declared secret keys an older form saved in a catalog row's plaintext
 * env. They reach the child (`stdioLaunch`), so they are redacted like secrets. */
function legacyCatalogKeys(row: McpServerRow): Record<string, string> {
  const entry = row.builtinKey ? catalogEntry(row.builtinKey) : undefined;
  return entry ? catalogChildSecrets(asStringRecord(row.env), entry.secretKeys) : {};
}

function childEnv(rowEnv: Record<string, string>, secrets: Record<string, string>, launchEnv: Record<string, string>) {
  // Deliberately NOT process.env: the child sees only what it needs, so
  // the server process can never read the host's own secrets. The launch's
  // own env goes last, so a row cannot unset what the catalog needs.
  return {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...rowEnv,
    ...secrets,
    ...launchEnv,
  };
}

/** How much of a stdio child's stderr a failed connect reports. */
const STDERR_TAIL_CHARS = 500;

/**
 * Keep the end of what a stdio child writes to stderr, so a failed connect
 * says why rather than only "Connection closed". Listening also keeps the pipe
 * drained, so a chatty server never blocks on a full buffer.
 */
function keepStderrTail(stream: Stream | null, redactions: Record<string, string>): () => string {
  // Kept well past what is reported, and redacted before the cut: a secret
  // split by the cut would otherwise survive as a fragment.
  let raw = "";
  stream?.on("data", (chunk: Buffer | string) => {
    raw = (raw + chunk.toString()).slice(-STDERR_TAIL_CHARS * 4);
  });
  return () =>
    redact(raw, redactions)
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
      .trim()
      .slice(-STDERR_TAIL_CHARS);
}

async function connect(userId: string, row: McpServerRow): Promise<Entry> {
  const secrets = rowSecrets(row);
  const redactions: Record<string, string> = { ...legacyCatalogKeys(row), ...secrets };
  const client = new Client({ name: "loxaic", version: "1.0.0" });
  let stderrTail = (): string => "";

  try {
    if (row.transport === "stdio") {
      const transport = new StdioClientTransport({ ...stdioLaunch(row, secrets), stderr: "pipe" });
      stderrTail = keepStderrTail(transport.stderr, redactions);
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } else {
      if (!row.url) throw new Error("http MCP server has no URL configured");
      const allowPrivateNetwork = row.allowPrivateNetwork;
      const url = new URL(row.url);
      const headers: Record<string, string> = { ...asStringRecord(row.headers), ...secrets };
      const transport = new StreamableHTTPClientTransport(url, {
        fetch: mcpFetch(allowPrivateNetwork),
        requestInit: { headers },
      });
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    }
  } catch (err) {
    await client.close().catch(() => undefined);
    const stderr = stderrTail();
    const reason = err instanceof Error ? err.message : String(err);
    const message = redact(stderr ? `${reason} (stderr: ${stderr})` : reason, redactions);
    await recordConnectResult(row.id, message);
    throw new Error(`Could not connect to MCP server "${row.name}": ${message}`);
  }

  await recordConnectResult(row.id, null);
  return { client, configStamp: stampOf(row), lastUsedAt: Date.now(), tools: null, redactions };
}

async function recordConnectResult(serverId: string, error: string | null): Promise<void> {
  await db
    .update(mcpServers)
    .set(error === null ? { lastConnectedAt: new Date(), lastError: null } : { lastError: error })
    .where(eq(mcpServers.id, serverId))
    .catch(() => undefined);
}

async function resolveEntry(userId: string, row: McpServerRow): Promise<Entry> {
  const key = keyOf(userId, row.id);
  // Asked on the cached path too, and before it: a live child of an owner who
  // is no longer an admin must stop at its next use, not at its idle reap.
  // Never remembered as a connect failure (nothing was tried) nor written to
  // `lastError`, which describes the server rather than who may run it.
  if (runsHostCommand(row) && !(await isAdmin(row.ownerId))) {
    await dropEntry(userId, row.id);
    throw new McpAdminRequiredError(row.name);
  }
  const existing = active.get(key);
  if (existing?.configStamp === stampOf(row)) {
    existing.lastUsedAt = Date.now();
    return existing;
  }
  if (existing) {
    active.delete(key);
    await existing.client.close().catch(() => undefined);
  }

  const inFlight = pending.get(key);
  if (inFlight) return inFlight;

  // An edited row (new stamp) always gets a fresh attempt.
  const failure = recentFailures.get(key);
  if (failure?.stamp === stampOf(row) && Date.now() - failure.at < CONNECT_FAILURE_TTL_MS) {
    throw failure.error;
  }

  const creation = connect(userId, row)
    .then((entry) => {
      recentFailures.delete(key);
      active.set(key, entry);
      return entry;
    })
    .catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      recentFailures.set(key, { at: Date.now(), stamp: stampOf(row), error });
      throw error;
    })
    .finally(() => pending.delete(key));
  pending.set(key, creation);
  return creation;
}

/** Discover (and cache) the server's sanitized tool list. */
export async function listServerTools(userId: string, row: McpServerRow): Promise<SanitizedToolMeta[]> {
  const entry = await resolveEntry(userId, row);
  if (entry.tools) return entry.tools;
  try {
    const listing = await entry.client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
    const tools: SanitizedToolMeta[] = [];
    for (const raw of listing.tools.slice(0, MAX_TOOLS_PER_SERVER)) {
      const meta = sanitizeToolMeta(raw);
      if (meta) tools.push(meta);
    }
    entry.tools = tools;
    return tools;
  } catch (err) {
    await dropEntry(userId, row.id);
    throw new Error(redact(err instanceof Error ? err.message : String(err), entry.redactions));
  }
}

/** Call one tool; rejections (timeout, crash, transport loss) propagate to
 * the caller, which converts them into a failed tool result — never a dead run. */
export async function callServerTool(
  userId: string,
  row: McpServerRow,
  remoteName: string,
  args: Record<string, unknown>,
): Promise<{ content?: unknown; isError?: boolean }> {
  const entry = await resolveEntry(userId, row);
  entry.lastUsedAt = Date.now();
  try {
    return (await entry.client.callTool({ name: remoteName, arguments: args }, undefined, {
      timeout: CALL_TIMEOUT_MS,
    })) as { content?: unknown; isError?: boolean };
  } catch (err) {
    // Drop the cached connection: a timeout usually means a wedged server,
    // and the next call should respawn/reconnect rather than reuse it.
    await dropEntry(userId, row.id);
    throw new Error(redact(err instanceof Error ? err.message : String(err), entry.redactions));
  }
}

/** Every value to scrub from an error about this server: its own secrets.
 * For the outer catches (the `/test` route and the registry's per-run
 * warning), which only have the row. */
export function redactionsFor(row: McpServerRow): Record<string, string> {
  return { ...legacyCatalogKeys(row), ...rowSecrets(row) };
}

export async function dropEntry(userId: string, serverId: string): Promise<void> {
  const key = keyOf(userId, serverId);
  recentFailures.delete(key);
  const entry = active.get(key);
  if (!entry) return;
  active.delete(key);
  await entry.client.close().catch(() => undefined);
}

/** Close every cached connection for a server, regardless of user. Used by
 * the PATCH/DELETE routes so config edits take effect immediately. */
export async function closeServerClients(serverId: string): Promise<void> {
  for (const key of recentFailures.keys()) {
    if (key.endsWith(`:${serverId}`)) recentFailures.delete(key);
  }
  for (const [key, entry] of active) {
    if (key.endsWith(`:${serverId}`)) {
      active.delete(key);
      await entry.client.close().catch(() => undefined);
    }
  }
}

export async function reapIdleMcpClients(now = Date.now()): Promise<number> {
  // A failure is only consulted for CONNECT_FAILURE_TTL_MS; after that the
  // entry is dead weight holding an Error and its stack. Nothing else sweeps
  // it — dropEntry/closeServerClients only fire for a pair someone names — so
  // without this it is one retained Error per (user, server) that ever failed,
  // for the life of the process.
  for (const [key, failure] of recentFailures) {
    if (now - failure.at > CONNECT_FAILURE_TTL_MS) recentFailures.delete(key);
  }
  let reaped = 0;
  for (const [key, entry] of active) {
    if (now - entry.lastUsedAt > IDLE_TTL_MS) {
      active.delete(key);
      await entry.client.close().catch(() => undefined);
      reaped++;
    }
  }
  return reaped;
}

export function startMcpReaper(onReap?: (count: number) => void): NodeJS.Timeout {
  const timer = setInterval(() => {
    void reapIdleMcpClients().then((n) => {
      if (n > 0) onReap?.(n);
    });
  }, REAP_INTERVAL_MS);
  timer.unref();
  return timer;
}
