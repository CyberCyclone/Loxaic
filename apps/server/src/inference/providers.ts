import { db, eq } from "@loxaic/db";
import { inferenceProviders } from "@loxaic/db/schema";
import { DEFAULT_PROVIDER_ID, deviceProviderId, parseModelRef } from "@loxaic/types";
import { canUseDevice } from "../devices/policy.ts";
import { liveNode } from "../devices/registry.ts";
import { getDeviceBySlug, storedModels, type DeviceRecord } from "../devices/store.ts";
import { pickSlug, retireSlug, takenSlugs, withSlugLock, type SlugTx } from "./slugs.ts";
import { decryptApiKey, encryptApiKey, ProviderKeyUnreadableError } from "./provider-secrets.ts";
import { listServableModels, rowMmproj } from "../llama/catalog.ts";
import { checkRoom, NoRoomError } from "../llama/room.ts";
import { routerEndpoint, routerUnavailableReason } from "../llama/router.ts";
import { getLlamaMode } from "../llama/settings.ts";

/**
 * Which backends this deployment can reach, and which model reference goes to
 * which one.
 *
 * The built-in provider is **not** a row. It is the llama.cpp router this
 * server manages (or attaches to — see `llama/router.ts`), synthesized here at
 * call time from wherever that router is listening right now, and it serves
 * exactly the local models an admin downloaded and enabled. Everything else is
 * an admin-added row in `inference_providers`. (`INFERENCE_BASE_URL`, which
 * used to name the built-in backend, is converted into one of those rows once
 * at boot — see `legacy-migration.ts`.)
 *
 * Rows are read through a short-lived async cache rather than a boot-loaded
 * synchronous one like `settings.ts`'s. Nothing on this path has a synchronous
 * contract — the run starters, `streamCompletion` and the scheduler are all
 * async already — and a cluster shares one database, so a sync snapshot taken
 * at boot would leave one instance serving a provider another instance had
 * deleted. Resolution happens per *request*, not per run, which is what makes
 * "delete the provider to stop the spend" take effect on a run already in
 * flight rather than at the end of it.
 */

export type ProviderPreset = "openrouter" | "openai" | "anthropic";

export interface ResolvedProvider {
  /** `"default"` for the built-in backend, else the row's uuid. */
  id: string;
  /** Null for the built-in backend — its models are stored unqualified. */
  slug: string | null;
  name: string;
  preset: ProviderPreset | null;
  /** API base *including* the version segment: `${apiBase}/chat/completions`. */
  apiBase: string;
  /** `apiBase` with a trailing `/v1` removed — where llama.cpp's `/props` and
   * LM Studio's `/api/v0/models` live. Only probed for custom providers. */
  nativeRoot: string;
  apiKey: string | null;
  headers: Record<string, string>;
  maxConcurrentRuns: number | null;
  /** Upstream ids a user may pick, or null for "whatever it lists". */
  modelAllowlist: string[] | null;
  /** Context sizes the admin set: by upstream id, and `"*"` for every model
   * the provider reports none for. Null when none are set. */
  contextWindows: Record<string, number> | null;
  enabled: boolean;
  /** True for the synthesized built-in backend (the local llama.cpp router).
   * The mock inference backend and the `host_id` stamp apply to it and to
   * nothing else. */
  isDefault: boolean;
  /** Which kind of backend: the built-in router, an admin-added row, or a
   * user's device (#371), which is reached over its socket, not by URL. */
  kind: "builtin" | "row" | "device";
  /** The device's row id, for `kind: "device"`; null otherwise. */
  deviceId: string | null;
}

/**
 * Who is asking to use a model reference: a person, by id, or the server
 * itself (a deployment-wide setting such as the permission-check model). A
 * device's models are a person's to use or not (devices/policy.ts), so the
 * server alone never may.
 */
export type ModelActor = { userId: string } | "server";

export type ProviderRow = typeof inferenceProviders.$inferSelect;

/** A model reference that cannot be served: an unknown or deleted provider, a
 * disabled one, or a model its admin did not allow. Never a fallthrough to the
 * default backend — llama.cpp ignores the `model` field entirely, so a deleted
 * provider's reference would be answered by the local model with nothing
 * anywhere saying the request had gone somewhere else. */
export class ModelRefError extends Error {
  readonly code:
    | "unknown_provider"
    | "provider_disabled"
    | "model_not_allowed"
    /** A bare reference that is not a downloaded, enabled local model. */
    | "local_model_unavailable"
    /** The client named no model, and there is no local model to default to. */
    | "no_local_model"
    /** A host model that pinned models leave no GPU memory for (llama/room.ts).
     * The client shows it as a modal rather than a toast. */
    | "local_model_no_room"
    /** A device's model the asker may not use: not theirs and not shared, or
     * switched off by an admin (#371). */
    | "device_unavailable"
    /** A device has no memory to load its model (its own pinned models). */
    | "device_no_room"
    /** A device's model while the device is not connected, or one it no
     * longer offers. */
    | "device_offline";

  constructor(message: string, code: ModelRefError["code"]) {
    super(message);
    this.name = "ModelRefError";
    this.code = code;
  }
}

/** Bad input from an admin route — a malformed URL, a refused header. */
export class ProviderInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderInputError";
  }
}

// ── The built-in backend ─────────────────────────────────────────────────────

// Read at call time, not module load — see provider.ts's own closure.
const MOCK_MODE = () => process.env.MOCK_INFERENCE === "true";

/**
 * The built-in provider: the local llama.cpp router, wherever it is listening
 * right now. When there is no router (not installed, starting, off) the
 * address is a dead one on purpose — `streamCompletion` refuses the request
 * with `routerUnavailableReason()` before it would be used, and a listing
 * against it fails fast and contributes nothing.
 */
export function defaultProvider(): ResolvedProvider {
  const ep = routerEndpoint();
  const root = ep?.nativeRoot ?? "http://127.0.0.1:1";
  return {
    id: DEFAULT_PROVIDER_ID,
    slug: null,
    name: "Built-in",
    preset: null,
    apiBase: ep?.apiBase ?? `${root}/v1`,
    nativeRoot: root,
    apiKey: ep?.apiKey ?? null,
    headers: {},
    maxConcurrentRuns: null,
    modelAllowlist: null,
    contextWindows: null,
    enabled: true,
    isDefault: true,
    kind: "builtin",
    deviceId: null,
  };
}

// ── The row cache ────────────────────────────────────────────────────────────

const CACHE_TTL_MS = 5_000;
let cache: { at: number; rows: ProviderRow[] } | null = null;

/** Drop the cached rows. Called after every write in this process; other
 * instances pick the change up within CACHE_TTL_MS. */
export function invalidateProviderCache(): void {
  cache = null;
}

async function providerRows(): Promise<ProviderRow[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  const rows = await db.select().from(inferenceProviders);
  cache = { at: Date.now(), rows };
  return rows;
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function normalizeAllowlist(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out = raw.filter((v): v is string => typeof v === "string" && v.length > 0);
  // An empty array would mean "no models at all", which no admin means by it —
  // the UI writes null for "all models". Treat it as unset.
  return out.length > 0 ? out : null;
}

/** A stored context-size map, tolerating anything that is not one: the
 * column is plain data, and a bad entry must cost only itself. */
function normalizeContextWindows(raw: unknown): Record<string, number> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [id, tokens] of Object.entries(raw as Record<string, unknown>)) {
    if (id && typeof tokens === "number" && Number.isInteger(tokens) && tokens >= CONTEXT_WINDOW_MIN && tokens <= CONTEXT_WINDOW_MAX) {
      out[id] = tokens;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Decrypt a row's key into the shape the rest of the server uses. The one
 * decrypt site outside this module's tests.
 */
export function resolveRow(row: ProviderRow): ResolvedProvider {
  let apiKey: string | null = null;
  if (row.encryptedApiKey) {
    try {
      apiKey = decryptApiKey(row.encryptedApiKey);
    } catch {
      throw new ProviderKeyUnreadableError(row.name);
    }
  }
  const apiBase = row.baseUrl.replace(/\/+$/, "");
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    preset: row.preset,
    apiBase,
    nativeRoot: apiBase.replace(/\/v1$/, ""),
    apiKey,
    headers: normalizeHeaders(row.headers),
    maxConcurrentRuns: row.maxConcurrentRuns,
    modelAllowlist: normalizeAllowlist(row.modelAllowlist),
    contextWindows: normalizeContextWindows(row.contextWindows),
    enabled: row.enabled,
    isDefault: false,
    kind: "row",
    deviceId: null,
  };
}

/** A device as a provider (#371): no address and no key — its requests go
 * over its socket (inference/device-provider.ts). */
export function deviceProvider(device: Pick<DeviceRecord, "id" | "slug" | "name">): ResolvedProvider {
  return {
    id: deviceProviderId(device.id),
    slug: device.slug,
    name: device.name,
    preset: null,
    apiBase: "",
    nativeRoot: "",
    apiKey: null,
    headers: {},
    maxConcurrentRuns: null,
    modelAllowlist: null,
    contextWindows: null,
    enabled: true,
    isDefault: false,
    kind: "device",
    deviceId: device.id,
  };
}

/** Every provider that can currently serve a request, built-in first. The
 * order is what puts the built-in backend's models at the top of the picker,
 * which is what keeps a new user off a paid model by accident. */
export async function listEnabledProviders(): Promise<ResolvedProvider[]> {
  const rows = await providerRows();
  const resolved: ResolvedProvider[] = [defaultProvider()];
  for (const row of rows) {
    if (!row.enabled) continue;
    try {
      resolved.push(resolveRow(row));
    } catch {
      // An unreadable key is a provider that cannot answer anything. Skipping
      // it keeps the picker and the models route working for every other
      // provider; the admin screen reports the same row as broken.
    }
  }
  return resolved;
}

/** Provider rows as stored, for the admin routes. */
export async function listProviderRows(): Promise<ProviderRow[]> {
  return [...(await providerRows())].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

export async function getProviderRow(id: string): Promise<ProviderRow | null> {
  const rows = await providerRows();
  return rows.find((r) => r.id === id) ?? null;
}

export async function getProviderById(id: string): Promise<ResolvedProvider | null> {
  if (id === DEFAULT_PROVIDER_ID) return defaultProvider();
  const row = await getProviderRow(id);
  return row ? resolveRow(row) : null;
}

// ── Reference resolution ─────────────────────────────────────────────────────

export interface ResolvedModelRef {
  provider: ResolvedProvider;
  /** What goes on the wire as the request's `model` field. */
  upstreamModel: string;
}

/**
 * Where a stored model reference should be sent, and under what name.
 *
 * Throws rather than falling back for every failure an added provider can
 * have. The one thing that is *not* an error is a reference with no provider
 * prefix: that is every model this deployment had before providers existed,
 * and it goes to the built-in backend unchanged.
 */
export async function resolveModelRef(ref: string, actor?: ModelActor): Promise<ResolvedModelRef> {
  const { providerSlug, upstreamModel } = parseModelRef(ref);
  if (providerSlug === null) return resolveLocalRef(upstreamModel);

  const rows = await providerRows();
  const row = rows.find((r) => r.slug === providerSlug);
  if (!row) {
    // Not a provider: a user's device, under the same namespace (#371).
    const device = await getDeviceBySlug(providerSlug);
    if (device) return resolveDeviceRef(device, providerSlug, upstreamModel, actor);
    throw unknownProvider(providerSlug);
  }
  if (!row.enabled) {
    throw new ModelRefError(
      `The "${row.name}" provider is switched off. Pick another model, or ask an admin to turn it back on.`,
      "provider_disabled",
    );
  }
  const provider = resolveRow(row);
  if (provider.modelAllowlist && !provider.modelAllowlist.includes(upstreamModel)) {
    throw new ModelRefError(
      `"${upstreamModel}" is not among the models an admin allowed for "${row.name}". Pick another model.`,
      "model_not_allowed",
    );
  }
  return { provider, upstreamModel };
}

function unknownProvider(slug: string): ModelRefError {
  return new ModelRefError(
    `This conversation's model came from a provider that is no longer configured ("${slug}"). Pick another model.`,
    "unknown_provider",
  );
}

/**
 * A device's model reference. With an `actor`, whether they may use it
 * (`canUseDevice`) — the check for a run, a saved choice, and every request a
 * run makes. Without one, only where it goes: the info lookups on the run
 * path (a window, thinking levels) read what a device offers and spend
 * nothing, for a run its starter already checked.
 *
 * Someone else's device they may not use is refused exactly as a slug nothing
 * holds, message and code alike, so a reference says nothing about whether a
 * private device exists to anyone but its owner.
 */
function resolveDeviceRef(device: DeviceRecord, slug: string, upstreamModel: string, actor: ModelActor | undefined): ResolvedModelRef {
  if (actor === "server") {
    throw new ModelRefError("A model on a person's device can't be used for this. Pick one this server runs or a provider's.", "device_unavailable");
  }
  if (actor !== undefined && !canUseDevice(device, actor.userId)) {
    if (device.userId !== actor.userId) throw unknownProvider(slug);
    throw new ModelRefError(`"${device.name}" was switched off by an admin. Pick another model.`, "device_unavailable");
  }
  return { provider: deviceProvider(device), upstreamModel };
}

/**
 * Whether `ref` runs on a device someone other than `userId` owns (#371). The
 * auto-mode permission check is never sent there: that device's owner would
 * be approving, with their own model, actions in this person's sandbox.
 */
export async function isOnOthersDevice(ref: string, userId: string): Promise<boolean> {
  const { providerSlug } = parseModelRef(ref);
  if (providerSlug === null || (await providerRows()).some((r) => r.slug === providerSlug)) return false;
  const device = await getDeviceBySlug(providerSlug);
  return device !== null && device.userId !== userId;
}

/**
 * Refuse a model reference before anything is written.
 *
 * Called by the run starters beside `assertAttachmentsOwned`, and for the same
 * reason: a request that cannot be served must fail before it has created a
 * conversation, a message row and a stream nobody can complete. The allowlist
 * in particular is only a spending limit if it is enforced here — hiding a
 * model in the picker is presentation.
 */
/** Whether `ref` names a model this server can serve at all — the check for
 * saving a choice (a routine's model), where what happens to be loaded right
 * now is beside the point. */
export async function assertModelResolvable(ref: string, actor: ModelActor): Promise<void> {
  await resolveModelRef(ref, actor);
}

/** `assertModelResolvable`, plus whether it can be served *now*: the check for
 * starting a run. */
export async function assertModelUsable(ref: string, actor: ModelActor): Promise<void> {
  const resolved = await resolveModelRef(ref, actor);
  // A device must be connected, and still offer the model, to start a run on
  // it: failing here is a modal before anything is written, rather than a
  // conversation whose first turn fails.
  if (resolved.provider.kind === "device" && resolved.provider.deviceId) {
    const live = liveNode(resolved.provider.deviceId);
    if (!live) {
      throw new ModelRefError(`"${resolved.provider.name}" is not connected right now. Pick another model, or open Loxaic on that machine.`, "device_offline");
    }
    if (!live.models.some((m) => m.id === resolved.upstreamModel)) {
      throw new ModelRefError(`"${resolved.provider.name}" no longer offers "${resolved.upstreamModel}". Pick another model.`, "device_offline");
    }
    return;
  }
  // Before any row is written, like the checks above: a host model that
  // pinned models leave no room for is refused here, as a modal, rather than
  // as a failed turn in the transcript. Only refuses; nothing is unloaded
  // until the run's own request (room.ts).
  if (resolved.provider.isDefault) {
    try {
      await checkRoom(resolved.upstreamModel);
    } catch (err) {
      if (err instanceof NoRoomError) throw new ModelRefError(err.message, "local_model_no_room");
      throw err;
    }
  }
}

/**
 * A bare reference: a local model, served by the built-in router.
 *
 * Only a model that finished downloading *and* that an admin enabled may be
 * used — enforced here, at send time, so "enabled" is a server-side gate and
 * not a picker filter. The literal `"default"` (what a client sends when it
 * names no model) becomes the first servable model rather than reaching the
 * router, which would answer "model not found".
 *
 * The mock backend accepts any bare reference, as it always has: it serves the
 * built-in provider under MOCK_INFERENCE and has no real models to check.
 */
async function resolveLocalRef(upstreamModel: string): Promise<ResolvedModelRef> {
  if (MOCK_MODE()) return { provider: defaultProvider(), upstreamModel };
  // At pre-flight, before any row is written — the same place the enabled
  // check happens — rather than inside `streamCompletion` after the
  // conversation and message exist.
  if (getLlamaMode() === "off") throw new ModelRefError(routerUnavailableReason(), "local_model_unavailable");
  const servable = await listServableModels();
  if (upstreamModel === DEFAULT_PROVIDER_ID) {
    const first = servable.at(0);
    if (!first) {
      throw new ModelRefError(
        "There is no model to answer with yet. Pick a provider's model, or ask an admin to add one under Settings > Host models.",
        "no_local_model",
      );
    }
    return { provider: defaultProvider(), upstreamModel: first.id };
  }
  if (!servable.some((r) => r.id === upstreamModel)) {
    throw new ModelRefError(
      `"${upstreamModel}" is not available on this server. Pick another model.`,
      "local_model_unavailable",
    );
  }
  return { provider: defaultProvider(), upstreamModel };
}

// ── Admin write path ─────────────────────────────────────────────────────────

const NAME_MAX = 60;
const HEADER_COUNT_MAX = 12;
const HEADER_VALUE_MAX = 2048;

/** Headers a caller may not set: ours to build (auth, content), or the
 * transport's to own. An admin who could set `authorization` here would
 * silently defeat the encrypted key column beside it. */
/**
 * Headers that *are* a credential under another name. `x-api-key` is how
 * Anthropic authenticates natively and `api-key` is Azure OpenAI's spelling, so
 * an admin filling in headers for either has an entirely plausible reason to
 * put a live key here — where it would be stored in the clear and returned to
 * every admin by the list route, beside an encrypted column that exists to
 * prevent exactly that. `redactSecrets` already treats header values as worth
 * scrubbing; this is the write path agreeing with it. Refused by name, with a
 * message that says where the key belongs.
 */
const CREDENTIAL_HEADERS = new Set(["x-api-key", "api-key", "proxy-authorization", "x-auth-token"]);

const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "host",
  "content-length",
  "content-type",
  "transfer-encoding",
  "connection",
  "cookie",
]);

function isControl(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

export function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") throw new ProviderInputError("A provider needs a name");
  // Control characters strip rather than reject: the realistic source is a
  // paste, and the name is rendered as a group header in every client.
  // Filtered by code point rather than by a regex, which would need the
  // control characters written literally into this file.
  const name = Array.from(raw, (ch) => (isControl(ch) ? "" : ch)).join("").trim();
  if (!name) throw new ProviderInputError("A provider needs a name");
  if (name.length > NAME_MAX) throw new ProviderInputError(`A provider name is at most ${String(NAME_MAX)} characters`);
  return name;
}

/**
 * Normalize an admin-entered base URL into the API base a request is built on.
 *
 * Deliberately *not* behind the SSRF guard that `web_fetch` and http MCP
 * servers use. A llama.cpp host at 192.168.1.50 is the core case this feature
 * exists for, this is admin-only deployment configuration, and the address
 * never reaches a non-admin — network
 * errors are rewritten without host:port before they reach a client.
 */
export function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new ProviderInputError("A provider needs a base URL");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ProviderInputError("That base URL is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderInputError("A provider base URL must be http or https");
  }
  if (url.username || url.password) {
    // Credentials in the URL would be stored in the clear in `base_url` and
    // shown back to every admin, beside an encrypted column that exists to
    // stop exactly that.
    throw new ProviderInputError("Put the credential in the API key field, not in the URL");
  }
  url.hash = "";
  url.search = "";
  const path = url.pathname.replace(/\/+$/, "");
  // An empty path means the admin pasted an origin. Every OpenAI-compatible
  // backend serves the API under /v1 there (llama.cpp, LM Studio, vLLM,
  // Ollama), so appending it is what they meant; OpenRouter's /api/v1 and
  // anything else already-versioned is left exactly as typed.
  return `${url.origin}${path || "/v1"}`;
}

export function normalizeHeaderInput(raw: unknown): Record<string, string> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ProviderInputError("Headers must be an object");
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > HEADER_COUNT_MAX) {
    throw new ProviderInputError(`At most ${String(HEADER_COUNT_MAX)} custom headers`);
  }
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (typeof value !== "string") throw new ProviderInputError(`Header "${name}" must be a string`);
    if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(name)) throw new ProviderInputError(`"${name}" is not a header name`);
    if (CREDENTIAL_HEADERS.has(name.toLowerCase())) {
      throw new ProviderInputError(
        `"${name}" carries a credential, and headers are stored unencrypted and shown to every admin. Put the key in the API key field instead — it is sent as a bearer token.`,
      );
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new ProviderInputError(`Loxaic sets the "${name}" header itself`);
    }
    // A CR or LF in a value is header injection, not a typo.
    if (/[\r\n]/.test(value)) throw new ProviderInputError(`Header "${name}" may not contain a line break`);
    if (value.length > HEADER_VALUE_MAX) throw new ProviderInputError(`Header "${name}" is too long`);
    out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeAllowlistInput(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) throw new ProviderInputError("A model allowlist must be an array of model ids");
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string" || !v.trim()) throw new ProviderInputError("Every allowlisted model id must be a string");
    const id = v.trim();
    if (!out.includes(id)) out.push(id);
  }
  return out.length > 0 ? out : null;
}

/** The smallest and largest context size an admin may set. Below the floor
 * nothing useful fits; the ceiling is far above any model and well inside
 * llama.cpp's 32-bit one. */
export const CONTEXT_WINDOW_MIN = 1024;
export const CONTEXT_WINDOW_MAX = 100_000_000;
const CONTEXT_WINDOW_ENTRIES_MAX = 500;

/**
 * Context sizes from a request body: `{ "<model id>" | "*": tokens }`, or null
 * to clear them all. Refused rather than clamped, so an admin who typed a size
 * is told it was not taken.
 */
export function normalizeContextWindowsInput(raw: unknown): Record<string, number> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProviderInputError('Context sizes must be an object of model id (or "*") to tokens');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > CONTEXT_WINDOW_ENTRIES_MAX) {
    throw new ProviderInputError(`At most ${String(CONTEXT_WINDOW_ENTRIES_MAX)} context sizes`);
  }
  const out: Record<string, number> = {};
  for (const [rawId, tokens] of entries) {
    const id = rawId.trim();
    if (!id || id.length > 300) throw new ProviderInputError("Every context size needs a model id");
    const label = id === "*" ? "models that report no size" : id;
    if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < CONTEXT_WINDOW_MIN || tokens > CONTEXT_WINDOW_MAX) {
      throw new ProviderInputError(
        `The context size for ${label} must be a whole number of tokens from ${String(CONTEXT_WINDOW_MIN)} to ${String(CONTEXT_WINDOW_MAX)}`,
      );
    }
    out[id] = tokens;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeMaxConcurrent(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 64) {
    throw new ProviderInputError("Concurrent runs must be a whole number between 1 and 64");
  }
  return raw;
}

function normalizePreset(raw: unknown): ProviderPreset | null {
  if (raw === null || raw === undefined) return null;
  if (raw === "openrouter" || raw === "openai" || raw === "anthropic") return raw;
  throw new ProviderInputError("Unknown provider preset");
}

/**
 * A free, slug-shaped identifier derived from the name.
 *
 * Derived rather than typed because it is immutable and invisible in ordinary
 * use — it exists to prefix stored model references, and asking an admin to
 * choose one would be asking them to care about something they can never
 * change. `default` is reserved: `ws/chat.ts` sends the literal string
 * "default" when a client names no model. A provider deleted and re-added
 * under the same name gets the same slug back, which rebinds every stored
 * reference to the new row. Devices' slugs (#371) share the namespace
 * (slugs.ts), so they are taken too.
 *
 * `tx` is the transaction `withSlugLock` opened, and the row must be inserted
 * in it: the lock is only held that long.
 */
export async function allocateSlug(name: string, tx: SlugTx): Promise<string> {
  return pickSlug(name, await takenSlugs(tx), "provider");
}

export interface CreateProviderInput {
  // Every field is `unknown` and optional: this is a request body, so nothing
  // about it is established until the normalizers below say so. `name` and
  // `baseUrl` are required in the sense that their normalizers refuse
  // `undefined` — enforced there rather than by the type, which a client
  // cannot be held to.
  name?: unknown;
  baseUrl?: unknown;
  preset?: unknown;
  apiKey?: unknown;
  headers?: unknown;
  maxConcurrentRuns?: unknown;
  modelAllowlist?: unknown;
  contextWindows?: unknown;
  enabled?: unknown;
}

export async function createProvider(input: CreateProviderInput, createdBy: string): Promise<ProviderRow> {
  const name = normalizeName(input.name);
  const row = {
    name,
    preset: normalizePreset(input.preset),
    baseUrl: normalizeBaseUrl(input.baseUrl),
    encryptedApiKey: typeof input.apiKey === "string" && input.apiKey ? encryptApiKey(input.apiKey) : null,
    headers: normalizeHeaderInput(input.headers),
    maxConcurrentRuns: normalizeMaxConcurrent(input.maxConcurrentRuns),
    modelAllowlist: normalizeAllowlistInput(input.modelAllowlist),
    contextWindows: normalizeContextWindowsInput(input.contextWindows),
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
    createdBy,
  };
  const created = await withSlugLock(async (tx) => {
    const slug = await allocateSlug(name, tx);
    const [inserted] = await tx.insert(inferenceProviders).values({ ...row, slug }).returning();
    return inserted;
  });
  invalidateProviderCache();
  return created;
}

export interface UpdateProviderInput {
  name?: unknown;
  baseUrl?: unknown;
  preset?: unknown;
  /** A string sets the key, null clears it, absent leaves it alone — the same
   * three-way shape `routes/mcp.ts` uses for MCP secrets. Absent has to mean
   * "keep" because the key is never sent back to the client to round-trip. */
  apiKey?: unknown;
  headers?: unknown;
  maxConcurrentRuns?: unknown;
  modelAllowlist?: unknown;
  contextWindows?: unknown;
  enabled?: unknown;
  slug?: unknown;
}

export async function updateProvider(id: string, input: UpdateProviderInput): Promise<ProviderRow | null> {
  if (input.slug !== undefined) {
    throw new ProviderInputError(
      "A provider's id cannot be changed — it is stored in every message that used one of its models. Delete it and add a new one instead.",
    );
  }
  const existing = await getProviderRow(id);
  if (!existing) return null;

  const patch: Partial<typeof inferenceProviders.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = normalizeName(input.name);
  if (input.baseUrl !== undefined) patch.baseUrl = normalizeBaseUrl(input.baseUrl);
  if (input.preset !== undefined) patch.preset = normalizePreset(input.preset);
  if (input.headers !== undefined) patch.headers = normalizeHeaderInput(input.headers);
  if (input.maxConcurrentRuns !== undefined) patch.maxConcurrentRuns = normalizeMaxConcurrent(input.maxConcurrentRuns);
  if (input.modelAllowlist !== undefined) patch.modelAllowlist = normalizeAllowlistInput(input.modelAllowlist);
  if (input.contextWindows !== undefined) patch.contextWindows = normalizeContextWindowsInput(input.contextWindows);
  if (input.enabled !== undefined) patch.enabled = Boolean(input.enabled);
  if (input.apiKey !== undefined) {
    if (input.apiKey === null) patch.encryptedApiKey = null;
    else if (typeof input.apiKey === "string" && input.apiKey) patch.encryptedApiKey = encryptApiKey(input.apiKey);
    else if (input.apiKey !== "") throw new ProviderInputError("An API key must be a string, or null to clear it");
  }

  const [updated] = await db
    .update(inferenceProviders)
    .set(patch)
    .where(eq(inferenceProviders.id, id))
    .returning();
  invalidateProviderCache();
  return updated;
}

/** Hard delete, matching MCP servers and the GitHub connection: a stored
 * credential must not outlive the intent to remove it. Conversations that
 * named one of its models keep the reference and report it as unconfigured,
 * which is the honest answer. */
export async function deleteProvider(id: string): Promise<boolean> {
  const deleted = await db.transaction(async (tx) => {
    const rows = await tx.delete(inferenceProviders).where(eq(inferenceProviders.id, id)).returning();
    for (const row of rows) await retireSlug(tx, row.slug);
    return rows;
  });
  invalidateProviderCache();
  return deleted.length > 0;
}

export async function recordProviderCheck(id: string, error: string | null): Promise<void> {
  await db
    .update(inferenceProviders)
    .set({ lastCheckedAt: new Date(), lastError: error })
    .where(eq(inferenceProviders.id, id));
  invalidateProviderCache();
}

/** What the API exposes about a provider. Never the key: `hasApiKey` is the
 * whole of what a client is told, the same way `secretKeys` names MCP secrets
 * without their values. */
export function toApi(row: ProviderRow) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    preset: row.preset,
    baseUrl: row.baseUrl,
    hasApiKey: row.encryptedApiKey !== null,
    headers: normalizeHeaders(row.headers),
    enabled: row.enabled,
    maxConcurrentRuns: row.maxConcurrentRuns,
    modelAllowlist: normalizeAllowlist(row.modelAllowlist),
    contextWindows: normalizeContextWindows(row.contextWindows),
    lastCheckedAt: row.lastCheckedAt ? row.lastCheckedAt.toISOString() : null,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Test seam: the cache is process-global and vitest shares one process. */
export function __resetProviderCacheForTest(): void {
  cache = null;
}

/**
 * Whether the model a run is about to use can be shown an image (#281).
 *
 * Yes only where the server knows: a built-in llama.cpp model loaded with an
 * `--mmproj` projector and not with vision switched off. A configured provider
 * row records nothing about its models' inputs, so a provider model answers no:
 * a screenshot sent to a text-only model would fail every later turn of the
 * conversation, because the answer is stored with the result and replayed.
 * The person still sees the screenshot on the tool card either way.
 *
 * The answer is written into `images_sent_to_model` once, when the result is
 * stored; nothing re-derives it, so a model switch never rewrites an older part
 * of the prompt (the prefix rule in streams/AGENTS.md).
 */
export async function modelSupportsImages(ref: string): Promise<boolean> {
  if (MOCK_MODE()) return true;
  const { providerSlug, upstreamModel } = parseModelRef(ref);
  if (providerSlug !== null) {
    // A device says, per model, what its own catalog says (#371).
    const device = await getDeviceBySlug(providerSlug).catch(() => null);
    if (!device) return false;
    const models = liveNode(device.id)?.models ?? storedModels(device);
    return models.find((m) => m.id === upstreamModel)?.vision === true;
  }
  try {
    const servable = await listServableModels();
    // "default" names the first servable model, which may or may not be a
    // vision one: answer for what would actually be loaded.
    const row = upstreamModel === "default" ? servable.at(0) : servable.find((m) => m.id === upstreamModel);
    if (!row) return false;
    const settings = row.loadSettings as { vision?: boolean } | null;
    if (settings && typeof settings === "object" && settings.vision === false) return false;
    return rowMmproj(row) !== null;
  } catch {
    // An unreadable catalog must not spend image tokens on a model that may not
    // read them, and must not fail the turn. Text-only is the safe answer.
    return false;
  }
}
