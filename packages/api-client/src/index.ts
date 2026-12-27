let BASE_URL = "http://localhost:4000";
let AUTH_TOKEN: string | null = null;

/** Point the client at a different server (LAN IP, tailnet HTTPS URL, …). */
/**
 * An HTTP response the server actually sent, as opposed to a request that
 * never got one. Callers deciding "is the server down?" must branch on this:
 * `fetch` rejects with a TypeError when the host is unreachable, but a 404 for
 * a deleted row or a 500 for one bad query is a *reachable* server saying no,
 * and flipping an app into offline mode over it locks the user out of a
 * perfectly healthy host.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /** The server's machine-readable reason, when it gave one — better-auth's
     * `INVALID_PASSWORD`, or our own `password_change_required`. */
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * A request that got no answer at all: the network failed, or the host did
 * not accept the connection. Keeps the underlying message ("Failed to fetch",
 * "Network request failed") so a caller matching on it still matches.
 */
export class ServerUnreachableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Could not reach the server");
    this.name = "ServerUnreachableError";
  }
}

/** True when the failure was the network, not the server's answer. Every
 * request goes through `serverFetch`, which is the one place that can tell
 * the two apart; a 404 wrapped in McpApiError or GithubApiError is a server
 * that answered, and used to be counted as unreachable. */
export function isUnreachableError(err: unknown): boolean {
  return err instanceof ServerUnreachableError;
}

/**
 * What a request said about whether the server is there, for the app's
 * connection monitor. Evidence, never a verdict: a 502 from our own server can
 * mean GitHub is down, a rejection can be a file that failed to encode, so the
 * monitor confirms with a health probe before it calls the server down.
 * - `answered`: a response came back (any status but 502-504).
 * - `suspect`: no response, or 502/503/504 (what a reverse proxy such as
 *   Tailscale Serve answers when the server behind it is gone).
 * - `stalled`: still no response after STALL_MS. The request carries on.
 */
export interface ReachabilityEvent {
  kind: "answered" | "suspect" | "stalled";
  status?: number;
}

let reachabilityObserver: ((event: ReachabilityEvent) => void) | null = null;

export function setReachabilityObserver(observer: ((event: ReachabilityEvent) => void) | null): void {
  reachabilityObserver = observer;
}

function report(event: ReachabilityEvent): void {
  try {
    reachabilityObserver?.(event);
  } catch {
    // An observer's failure is never the request's.
  }
}

/** Not a timeout: git push, an upload or a model download can legitimately
 * take longer. Only a hint that something may be wrong. */
const STALL_MS = 10_000;

function isAbort(err: unknown, signal: AbortSignal | null | undefined): boolean {
  return Boolean(signal?.aborted) || (err instanceof Error && err.name === "AbortError");
}

/** Every request to the server goes through here, so every one of them tells
 * the connection monitor what it learned. */
async function serverFetch(url: string, init?: RequestInit): Promise<Response> {
  const stall = setTimeout(() => { report({ kind: "stalled" }); }, STALL_MS);
  try {
    const res = await fetch(url, init);
    report({ kind: res.status >= 502 && res.status <= 504 ? "suspect" : "answered", status: res.status });
    return res;
  } catch (err) {
    if (isAbort(err, init?.signal)) throw err;
    report({ kind: "suspect" });
    throw new ServerUnreachableError(err);
  } finally {
    clearTimeout(stall);
  }
}

export function setApiBaseUrl(url: string) {
  BASE_URL = url.replace(/\/+$/, "");
}

export function getApiBaseUrl(): string {
  return BASE_URL;
}

/**
 * Store the session token for Bearer auth. Native apps have no cookie jar, so
 * they must call this after signIn/signUp (the returned Session carries the
 * token); web can rely on cookies and skip it.
 */
export function setAuthToken(token: string | null) {
  AUTH_TOKEN = token;
}

export interface HealthResponse {
  status: string;
  timestamp: string;
  services: {
    database: "ok" | "error";
    inference: "ok" | "error" | "unavailable";
  };
}

/** The connection monitor's probe. Deliberately plain `fetch`: a probe is how
 * the monitor checks the evidence, so it must not count as evidence itself. */
export async function getHealth(opts: { signal?: AbortSignal } = {}): Promise<HealthResponse> {
  const res = await fetch(`${BASE_URL}/health`, { signal: opts.signal });
  if (!res.ok) throw new Error(`GET /health ${String(res.status)}`);
  return res.json() as Promise<HealthResponse>;
}

export type SandboxMode = "container" | "host" | "off";
export type SandboxEngine = "auto" | "docker" | "podman" | "custom";

/** How long an agent workspace survives. Milliseconds, because that is the one
 * unit that needs no conversion anywhere in the stack; the UI renders hours and
 * days from it. */
export interface SandboxRetention {
  /** Unused for this long and the sandbox is paused — contents kept. */
  idleStopMs: number;
  /** Whether long-unused sandboxes are eventually deleted at all. */
  reapEnabled: boolean;
  /** Unused for this long and the sandbox is deleted, if reaping is on. */
  reapAfterMs: number;
}

/** `off`: only Loxaic's own image. `shared`: also images an admin loaded.
 * `everyone`: also each person's own. */
export type CustomImagesPolicy = "off" | "shared" | "everyone";

export interface ConfigResponse {
  /** False while the server refuses new accounts (Funnel is on). */
  signUpOpen: boolean;
  sandbox: {
    mode: SandboxMode;
    available: boolean;
    /** Whether sandboxes can reach the network. Always true in host mode. */
    allowNetwork: boolean;
    retention: SandboxRetention;
    reason?: string;
    /** Who may use custom images. Absent from a server that predates them. */
    customImages?: CustomImagesPolicy;
    /** Why custom images cannot be used on this server right now (not the
     * container sandbox, or an engine that is not Docker), when they cannot. */
    customImagesBlocked?: string;
  };
  /**
   * How long this deployment keeps a deleted conversation for an admin to
   * audit, or null when deleting erases it outright (the default).
   *
   * Read before the delete, so the confirm dialog can say which of the two is
   * about to happen — a delete that silently leaves a readable copy behind,
   * and one that silently erases what the user thought was recoverable, are
   * the same failure in two directions.
   */
  deletedChatRetentionDays: number | null;
  /** This server's build version, or null when nothing reported one (a bare
   * `node dist/index.js`, a hand-rolled Docker image, an unstamped desktop
   * build) or the call was not signed in — render as "—". */
  version: string | null;
}

/** `GET /v1/cluster`, projected to what a client shows: which host it is
 * talking to, by the name its owner chose. Unauthenticated on the server —
 * the onboarding join screen reads it before an account exists. */
export interface ClusterInfo {
  cluster: { id: string; name: string };
  hosts: { id: string; name: string; online: boolean; self: boolean }[];
}

export async function getCluster(): Promise<ClusterInfo | null> {
  const res = await serverFetch(`${BASE_URL}/v1/cluster`);
  // 503 while identity is still being minted at boot — not an error, just
  // "not yet". A dev server with no LOXAIC_INSTANCE_ID has an empty host list.
  if (!res.ok) return null;
  return res.json() as Promise<ClusterInfo>;
}

export async function getConfig(): Promise<ConfigResponse> {
  // The bearer rides along when there is one: `version` is returned only to
  // a signed-in caller, and the route stays reachable without it.
  const headers = new Headers();
  if (AUTH_TOKEN) headers.set("Authorization", `Bearer ${AUTH_TOKEN}`);
  const res = await serverFetch(`${BASE_URL}/v1/config`, { headers });
  if (!res.ok) throw new Error(`GET /v1/config ${String(res.status)}`);
  const body = (await res.json()) as Partial<ConfigResponse> & Pick<ConfigResponse, "sandbox">;
  // Absent — an older server, or an unauthenticated call — is the same
  // answer as null, and the declared type promises one or the other. For
  // retention that fallback is also the safe one: a server too old to report
  // it is one that cannot keep anything.
  return {
    ...body,
    signUpOpen: body.signUpOpen ?? true,
    deletedChatRetentionDays: body.deletedChatRetentionDays ?? null,
    version: body.version ?? null,
  };
}

// ── Admin: server-level sandbox settings ──────────────────

export interface EngineProbe {
  id: "docker" | "podman";
  available: boolean;
  socketPath?: string;
  detectedAs?: "docker" | "podman";
}

export interface SandboxSettings extends SandboxRetention {
  mode: SandboxMode;
  engine: SandboxEngine;
  customSocket: string | null;
  allowNetwork: boolean;
  /** Who may run sandboxes in an image other than Loxaic's own (#253).
   * Absent from a server that predates them. */
  customImages?: CustomImagesPolicy;
  /** Each user's default sandbox allocation (#254). Absent from a server that
   * predates allocations. */
  allocation?: SandboxAllocation;
  /** Fields pinned by an environment variable — render read-only; PATCHing
   * one returns 409. */
  envOverrides: {
    mode: boolean;
    socket: boolean;
    allowNetwork: boolean;
    idleStop: boolean;
    reapEnabled: boolean;
    reapAfter: boolean;
    customImages?: boolean;
    /** `allocation.maxRunning`, pinned by SANDBOX_MAX_PER_USER. */
    maxRunning?: boolean;
  };
  available: boolean;
  reason?: string;
  /** Why custom images cannot run on this server right now, when they cannot. */
  customImagesBlocked?: string;
  /** Which engines are installed/running, for greying out the picker. Empty
   * outside container mode. */
  engines: EngineProbe[];
}

export type SandboxSettingsPatch = Partial<
  Pick<
    SandboxSettings,
    "mode" | "engine" | "customSocket" | "allowNetwork" | "idleStopMs" | "reapEnabled" | "reapAfterMs" | "customImages"
  > & { allocation: Partial<SandboxAllocation> }
>;

/** What one user's running sandboxes may hold together (#254): their memory
 * and CPU limits summed, and how many there are. Paused ones hold none. */
export interface SandboxAllocation {
  memoryMb: number;
  cpus: number;
  maxRunning: number;
}

/** What a user's running sandboxes hold now. */
export interface SandboxUsage {
  running: number;
  memoryMb: number;
  cpus: number;
}

/** A user's allocation, which parts an admin set for them, and their use. */
export interface UserSandboxAllocation {
  allocation: SandboxAllocation;
  overridden: Record<keyof SandboxAllocation, boolean>;
  used: SandboxUsage;
}

/** Carries the server's error body so the UI can tell "you typed something
 * invalid" apart from "an admin can't change this — it's pinned by an
 * environment variable" (409, `envOverride: true`). */
export class AdminSettingsError extends Error {
  status: number;
  envOverride: boolean;
  /** For a refused list of rows (extra llama.cpp options), the row at fault. */
  index: number | null;
  constructor(message: string, status: number, envOverride: boolean, index: number | null = null) {
    super(message);
    this.status = status;
    this.envOverride = envOverride;
    this.index = index;
  }
}

async function adminFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthToken();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${String(token)}`);
  const res = await serverFetch(`${BASE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; envOverride?: boolean; index?: unknown };
    throw new AdminSettingsError(
      body.error ?? `${init?.method ?? "GET"} ${path} failed: ${String(res.status)}`,
      res.status,
      body.envOverride === true,
      typeof body.index === "number" ? body.index : null,
    );
  }
  return res.json() as Promise<T>;
}

/** Admin: how many runs may hold the inference backend at once. */
export interface InferenceSettings {
  /** null = follow the backend's own slot count. */
  maxConcurrentRuns: number | null;
  envOverrides: { maxConcurrentRuns: boolean };
  /** What `maxConcurrentRuns` actually resolves to right now — the number null
   * stands for. Shown alongside the setting because the two routinely differ
   * and the resolved one is what an admin needs to see. */
  effectiveMaxConcurrentRuns: number;
  /** The model auto mode's permission check runs on; null = the run's own.
   * Absent from a server that predates the check. */
  permissionCheckModel?: string | null;
  /** The effort it is asked for; null = the least the model allows. Absent
   * from a server that predates it. */
  permissionCheckEffort?: import("@loxaic/types").ThinkingLevel | null;
}

export async function getInferenceSettings(): Promise<InferenceSettings> {
  return adminFetch("/v1/admin/settings/inference");
}

export async function updateInferenceSettings(
  patch: Partial<Pick<InferenceSettings, "maxConcurrentRuns" | "permissionCheckModel" | "permissionCheckEffort">>,
): Promise<InferenceSettings> {
  return adminFetch("/v1/admin/settings/inference", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/**
 * An LLM backend an admin added, as the API describes it.
 *
 * `hasApiKey` rather than the key: no route returns one, not even to the admin
 * who typed it, so a client can only ever know whether there is one to
 * replace. Same shape as `McpServer.secretKeys`, for the same reason.
 */
export interface InferenceProvider {
  id: string;
  name: string;
  /** Immutable, derived from the name at creation, and baked into every model
   * reference this provider serves — which is why a rename never moves it. */
  slug: string;
  preset: ProviderPreset | null;
  /** The API base including its version segment. */
  baseUrl: string;
  hasApiKey: boolean;
  headers: Record<string, string>;
  enabled: boolean;
  /** null = follow the backend's own slot count. */
  maxConcurrentRuns: number | null;
  /** Upstream model ids users may pick, or null for "everything it lists". */
  modelAllowlist: string[] | null;
  /** Context sizes in tokens the admin set: by model id, and under "*" for
   * every model the provider reports none for. null when none are set. */
  contextWindows: Record<string, number> | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export type ProviderPreset = "openrouter" | "openai" | "anthropic";

/** The built-in provider — the llama.cpp runtime on the host, managed on the
 * Host models screen. Described on the providers screen so an admin can see it,
 * never editable there. */
export interface BuiltinProvider {
  id: string;
  name: string;
  runtimeState: LocalRuntimeState;
  /** How many local models are downloaded and enabled. */
  models: number;
}

export interface ProviderList {
  builtin: BuiltinProvider;
  providers: InferenceProvider[];
}

export interface ProviderInput {
  name?: string;
  baseUrl?: string;
  preset?: ProviderPreset | null;
  /** A string sets the key, null clears it, absent leaves it alone. Absent has
   * to mean "keep" because the key is never sent back to be round-tripped. */
  apiKey?: string | null;
  headers?: Record<string, string> | null;
  maxConcurrentRuns?: number | null;
  modelAllowlist?: string[] | null;
  /** Replaces every size; null clears them. */
  contextWindows?: Record<string, number> | null;
  enabled?: boolean;
}

export async function getProviders(): Promise<ProviderList> {
  return adminFetch("/v1/admin/providers");
}

export async function createProvider(input: ProviderInput): Promise<InferenceProvider> {
  return adminFetch("/v1/admin/providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function updateProvider(id: string, input: ProviderInput): Promise<InferenceProvider> {
  return adminFetch(`/v1/admin/providers/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function deleteProvider(id: string): Promise<void> {
  await adminFetch(`/v1/admin/providers/${id}`, { method: "DELETE" });
}

/** Ask the provider what it can do, right now. Answers `{ok:false, error}`
 * rather than throwing when the provider is simply unreachable — that is the
 * question being asked, not a failure of the request. */
export async function testProvider(id: string): Promise<{ ok: boolean; models?: number; error?: string }> {
  return adminFetch(`/v1/admin/providers/${id}/test`, { method: "POST" });
}

export interface ProviderModelEntry {
  id: string;
  display_name: string;
  /** The context size the provider itself reports for this model, before any
   * the admin set; null when it reports none (an older server omits it). */
  context_tokens?: number | null;
}

/** Everything the provider lists, before its own allowlist is applied — the
 * allowlist editor needs what is *not* yet allowed. */
export async function getProviderModels(
  id: string,
): Promise<{ models: ProviderModelEntry[]; error?: string }> {
  return adminFetch(`/v1/admin/providers/${id}/models`);
}

// ── Local models (the managed llama.cpp runtime) ─────────────────────────────

export type LocalRuntimeState = "off" | "not-installed" | "needs-gpu" | "installing" | "starting" | "running" | "error";
export type LlamaBackend = "auto" | "metal" | "cuda" | "vulkan" | "rocm" | "cpu";
export type FitLabel = "will-fit" | "might-fit" | "wont-fit" | "unknown";

export interface FitEstimate {
  label: FitLabel;
  requiredBytes: number;
  availableBytes: number | null;
  target: "gpu" | "cpu";
  /** How `availableBytes` is made up on a GPU. Absent for the CPU, before a
   * runtime has listed its devices, and from an older server. */
  breakdown?: MemoryBreakdown | null;
  /** `shape` when priced from the model's own attention layout, `rough` when
   * its file did not describe one. */
  basis?: "shape" | "rough";
  /** `measured` when llama.cpp said where the weights go; `estimate` when the
   * whole file size stood in for them. Absent from an older server, whose
   * labels were all estimates. */
  weightsBasis?: "measured" | "estimate";
  /** A measurement is under way; ask again for the measured label. */
  pending?: boolean;
  /** Why the weights could not be measured, when they could not. */
  weightsReason?: WeightsReason;
  /** For `cannot-load`: llama.cpp's own words, from the model's header in
   * part. Render as text. */
  weightsDetail?: string;
  /** What `requiredBytes` is made of. Absent from an older server. */
  parts?: {
    /** The weights that go where the estimate is measured. */
    weightsBytes: number;
    /** The KV cache, where it is kept on the device measured: the model's,
     * and an MTP head's or drafter's beside it. */
    kvBytes: number;
    /** Recurrent state and compute buffers, a draft's included. */
    otherBytes: number;
    /** Each conversation's context, and how many hold one. */
    context: { perSequence: number; sequences: number };
  };
}

export type WeightsReason =
  | "no-runtime"
  | "no-fit-tool"
  | "cannot-load"
  | "not-sandboxed"
  | "invalid-header"
  | "no-sparse-files"
  | "header-too-large"
  | "measure-failed";

export interface MemoryBreakdown {
  /** Free on the GPUs in use, measured now. */
  freeBytes: number;
  /** Held by loaded, unpinned host models, which would be unloaded for it. */
  reclaimableBytes: number;
  /** Held by pinned host models. */
  pinnedBytes: number;
  /** Held by other programs. */
  otherBytes: number;
  totalBytes: number;
  deviceCount: number;
}

export interface RuntimeDevice {
  name: string;
  description: string;
  totalBytes: number;
  freeBytes: number;
}

export interface LocalRuntimeView {
  mode: "managed" | "attach" | "off";
  state: LocalRuntimeState;
  reason: string | null;
  installProgress: { doneBytes: number; totalBytes: number } | null;
  tag: string;
  backend: LlamaBackend;
  flavour: string | null;
  hardware: {
    platform: string;
    arch: string;
    gpus: { name: string; memoryBytes: number | null; vendor: string }[];
    flavour: string | null;
    reason: string | null;
    ramBytes: number;
  } | null;
  devices: RuntimeDevice[];
  activeDevices: string[] | "none";
  /** Whether this machine has a GPU at all — which CPU warning to show. */
  gpuAvailable: boolean;
  cpuActive: boolean;
  recentErrors: string[];
  /** A restart under way, until its pinned models are back; null when none.
   * Absent from an older server. */
  restart?: LocalRuntimeRestart | null;
  /** This host's RAM. Absent from an older server. */
  hostMemory?: { totalBytes: number; freeBytes: number };
  /** Which llama.cpp is chosen. Absent from a server that predates choosing
   * one, where `tag` is the only version there is. */
  version?: LocalRuntimeVersion;
  /** Versions being downloaded from the picker, and downloads that failed. */
  versionDownloads?: RuntimeVersionDownload[];
  /** Options passed to llama.cpp for every model. Absent from an older
   * server, which has none. */
  extraOptions?: ExtraOption[];
  /** Keys among them the build running now does not accept, and so are not
   * passed. */
  extraOptionsSkipped?: string[];
  /** Why extra options cannot be set right now, or null. */
  optionsUnavailable?: string | null;
  /** How long the GPU driver lets one GPU job run before resetting the GPU
   * (amdgpu on Linux, Vulkan runtime), or null where it cannot be read.
   * Absent from an older server. */
  gpuJobLimit?: GpuJobLimit | null;
  /** The newest reload whose prompt caches were not saved for lack of disk
   * space, until a later save works; null when none. Absent from an older
   * server. */
  slotCacheDisk?: {
    at: number;
    model: string;
    modelName: string;
    needBytes: number;
    freeBytes: number;
    dir: string;
  } | null;
}

/** amdgpu's `lockup_timeout` for compute jobs: `computeMs` null means no
 * limit; `source` says whether an admin set it or it is the module default. */
export interface GpuJobLimit {
  driver: "amdgpu";
  computeMs: number | null;
  source: "set" | "default";
  /** Short enough to cut a long prompt off: the server's call, the same one
   * that decides whether a chat's "GPU stopped responding" blames it. */
  short: boolean;
  /** The `lockup_timeout` value that gives compute jobs a minute. */
  suggestedLockupTimeout: string;
}

/** One option passed to llama.cpp as an admin typed it: `key = value` in the
 * preset, the key without its dashes. */
export interface ExtraOption {
  key: string;
  value: string;
}

/** One option the running llama.cpp lists in its `--help`. */
export interface LlamaOptionInfo {
  /** Every name it answers to, without dashes. */
  names: string[];
  /** False for a switch, whose value is true or false. */
  takesValue: boolean;
  description: string;
  /** Why it may not be set as an extra option, or null. */
  reserved: string | null;
}

export interface LocalRuntimeVersion {
  /** `external`: the server does not run llama.cpp itself (a Compose
   * sidecar), so its version is not this screen's to choose. */
  kind: "bundled" | "official" | "custom" | "external";
  tag: string | null;
  /** A third-party build's name. */
  name: string | null;
  /** What the running binary says its version is. */
  reported: string | null;
  /** The release this version of Loxaic was tested with. */
  bundledTag: string;
  /** An official release is chosen and the bundled one is newer. */
  bundledNewer: boolean;
  /** Something other than the bundled build is chosen and may be undone. */
  canRevert: boolean;
  /** Pinned by `LLAMA_RUNTIME_TAG`. */
  envPinned: boolean;
  customAllowed: boolean;
}

export interface RuntimeVersionDownload {
  key: string;
  kind: "official" | "custom";
  tag: string | null;
  customId: string | null;
  doneBytes: number;
  totalBytes: number;
  active: boolean;
  error: string | null;
}

export type RuntimeSelection =
  | { kind: "bundled" }
  | { kind: "official"; tag: string }
  | { kind: "custom"; id: string };

export type ReleaseAvailability = "ok" | "no-build" | "no-checksum";

export interface RuntimeReleaseRow {
  tag: string;
  publishedAt: string | null;
  prerelease: boolean;
  availability: ReleaseAvailability;
  sizeBytes: number | null;
  bundled: boolean;
  downloaded: boolean;
  inUse: boolean;
}

export type CustomRuntimeBackend = Exclude<LlamaBackend, "auto">;

export interface CustomRuntimeBuild {
  id: string;
  name: string;
  /** Where it was downloaded from — the host only, never the address. */
  host: string;
  backend: CustomRuntimeBackend;
  /** What the downloaded archive hashed to, once it has been downloaded. */
  sha256: string | null;
  sha256Expected: string | null;
  addedAt: string;
  downloaded: boolean;
  inUse: boolean;
}

export interface RuntimeVersionsView {
  selected: RuntimeSelection;
  envPinned: boolean;
  flavour: string | null;
  bundled: { tag: string; downloaded: boolean; inUse: boolean };
  official: {
    releases: RuntimeReleaseRow[];
    hasMore: boolean;
    /** Set when GitHub would not answer and this is an earlier list. */
    stale: { since: string; retryAt: string | null } | null;
    /** Why there is no release list, when there is none. */
    unavailable: string | null;
    downloadedTags: string[];
  };
  customAllowed: boolean;
  custom: CustomRuntimeBuild[];
}

/** `gpu` is a device's own memory (unified memory on Apple Silicon), `ram`
 * the host's, `ssd` the model file read on demand. */
export type PlacementTier = "gpu" | "ram" | "ssd";

export interface ModelPlacement {
  parts: {
    part: "weights" | "table" | "kv" | "recurrent" | "compute" | "output";
    tier: PlacementTier;
    /** The GPU, or null for host memory and the file. */
    device: string | null;
    bytes: number;
  }[];
  offloaded: { done: number; total: number } | null;
  /** How many pieces llama.cpp cut the model's graph into. */
  splits: number | null;
  gpuCount: number;
  /** The process's own GPU memory, where the platform reports it (Linux). */
  measured: { vramBytes: number; gttBytes: number; spillBytes: number } | null;
}

export interface LocalRuntimeRestart {
  phase: "stopping" | "starting" | "loading-pinned";
  /** An admin asked for it, or the router stopped on its own. */
  cause: "requested" | "crashed";
  startedAt: string;
}

export interface LocalModelsSettings {
  mode: "managed" | "attach" | "off";
  backend: LlamaBackend;
  cpuAcknowledged: boolean;
  devices: string[] | null;
  modelsMax: number;
  hasHfToken: boolean;
  envOverrides: { mode: boolean; backend: boolean; modelsMax: boolean; hfToken: boolean; runtime?: boolean };
}

export type LoadSettingValue = number | string | boolean;
export type LoadSettings = Partial<Record<string, LoadSettingValue>>;

/** One control on the model settings sheet, described by the server so the
 * client never has its own copy of the ranges. */
export interface LoadSettingSpec {
  key: string;
  flag: string;
  group: "context" | "offload" | "performance" | "speculative" | "sampling" | "other";
  label: string;
  help: string;
  type: "int" | "float" | "bool" | "enum";
  min?: number;
  max?: number | "nCtxTrain" | "nLayers";
  /** `max` is advice: past it the sheet warns and the server still accepts. */
  softMax?: boolean;
  words?: string[];
  values?: string[];
}

/** One extended (YaRN) context stage an admin defined for a model. */
export interface ContextStage {
  ctxSize: number;
  ropeScale?: number;
  yarnOrigCtx?: number;
  extFactor?: number;
  attnFactor?: number;
  betaSlow?: number;
  betaFast?: number;
  ropeFreqBase?: number;
  cacheTypeK?: string;
  cacheTypeV?: string;
}

export interface ContextStagesConfig {
  enabled: boolean;
  whoMayChange: "everyone" | "admins";
  whenFull: "compact" | "extend";
  stages: ContextStage[];
}

export interface LocalModel {
  /** The model reference users send: `<repo>:<quant>`. */
  id: string;
  repo: string;
  publisher: string;
  displayName: string;
  quant: string;
  sizeBytes: number;
  bytesDone: number;
  status: "queued" | "downloading" | "paused" | "failed" | "ready";
  error: string | null;
  enabled: boolean;
  loadSettings: LoadSettings;
  /** `loadSettings.ctxSize` (and each stage's) is per conversation, given to
   * llama.cpp once for each separate slot. Absent from an older server (a
   * device not yet updated), where it is the whole load's `ctx-size`. */
  contextPerConversation?: true;
  /** Options passed to llama.cpp as typed. Absent from an older server. */
  extraOptions?: ExtraOption[];
  /** Keys among them the build running now does not accept. */
  extraOptionsSkipped?: string[];
  meta: {
    nLayers?: number | null;
    nCtxTrain?: number | null;
    architecture?: string | null;
    expertCount?: number | null;
    /** What the file says about itself; the attention layout is for the fit
     * estimate, the rope scaling suggests how far YaRN can stretch it. */
    shape?: { ropeScaling?: { type: string | null; factor: number | null; originalContext: number | null } | null } | null;
    /** A multi-token-prediction head in the model's own file. Absent until
     * the server has read it; null when there is none. */
    mtp?: { layers: number } | null;
    /** A per-layer token-embedding table (Qwen3.8-Flash-Next's is 27.5 GiB)
     * and its size; null when the model has none. */
    lookupTable?: { tensor: string; bytes: number } | null;
  };
  hasVision: boolean;
  /** Where an MTP head would come from: the model's own file (`embedded`), a
   * downloaded separate head (`head`), one still downloading or refused
   * (`head-pending`), or none. Absent from an older server. */
  mtpSource?: MtpSource;
  /** A separate MTP head and its download, or null. */
  mtpHead?: LocalMtpHead | null;
  fit: FitEstimate;
  runtimeStatus: string | null;
  loadFailed: boolean;
  /** Kept loaded, never unloaded to make room. Absent from an older server. */
  pinned?: boolean;
  /** Why a pinned model is not loaded, or null. */
  pinError?: string | null;
  /** YaRN stages as stored, null until an admin sets them up. Absent from an
   * older server. */
  contextStages?: ContextStagesConfig | null;
  /** The stage the model loads at now; 0 is standard. */
  activeStage?: number;
  createdAt: string;
  /** Why a load an admin asked for, or a reload after a settings change,
   * did not happen. Absent from an older server. */
  loadError?: string | null;
  /** Saved settings are waiting for a reply to end; the model then reloads
   * with them. */
  reloadPending?: boolean;
  /** Where its memory is while loaded, from llama.cpp's own allocation log;
   * null when not loaded (or the server cannot see the log). */
  placement?: ModelPlacement | null;
  /** Present on a PATCH answer: the model is answering someone and picks the
   * change up once that reply ends. */
  appliesOnNextLoad?: boolean;
  /** Present on a PATCH answer: the model was loaded and is being loaded
   * again with the new settings. */
  reloading?: boolean;
}

export type MtpSource = "embedded" | "head" | "head-pending" | null;

export interface LocalMtpHead {
  path: string;
  size: number;
  status: "queued" | "downloading" | "ready" | "failed";
  bytesDone: number;
  error: string | null;
  layers: number | null;
}

/** A repository's separate MTP head. `shared` heads borrow the main model's
 * tensors, which the server's llama.cpp cannot load. */
export interface HfMtpHead {
  path: string;
  size: number;
  sha256: string | null;
  shared: boolean;
}

export interface LocalModelsView {
  runtime: LocalRuntimeView;
  settings: LocalModelsSettings;
  models: LocalModel[];
  freeDiskBytes: number | null;
  settingSpecs: LoadSettingSpec[];
}

export interface HfModelSummary {
  repo: string;
  publisher: string;
  name: string;
  downloads: number | null;
  downloadsAllTime: number | null;
  likes: number | null;
  trendingScore: number | null;
  createdAt: string | null;
  lastModified: string | null;
  license: string | null;
  pipelineTag: string | null;
  vision: boolean;
  gated: boolean;
  params: number | null;
  architecture: string | null;
  contextLength: number | null;
  tags: string[];
}

export interface HfSearchResult extends HfModelSummary {
  /** The best of its quants llama.cpp has measured (`fitBasis: "measured"`),
   * or an estimate for a typical 4-bit quant of a model this size. */
  fit: FitLabel;
  /** Absent from an older server, whose label was always the estimate. */
  fitBasis?: "measured" | "estimate";
  /** Quants of this repo already in the download list. */
  downloaded: string[];
}

export interface HfQuant {
  quant: string;
  files: { path: string; size: number; sha256: string | null }[];
  sizeBytes: number;
  fit: FitEstimate;
  downloadStatus: LocalModel["status"] | null;
}

export interface HfRepoDetails {
  summary: HfModelSummary;
  baseModel: string | null;
  languages: string[];
  /** The model card's markdown. Untrusted: render it as text. */
  card: string | null;
  cardTruncated: boolean;
  files: {
    revision: string;
    quants: HfQuant[];
    mmproj: { path: string; size: number; sha256: string | null }[];
    /** Absent from an older server. */
    mtpHeads?: HfMtpHead[];
  };
  bestFit: FitLabel;
}

export type HfSort = "downloads" | "likes" | "trending" | "recent";

const json = (body: unknown): RequestInit => ({
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * Which machine's local models a call manages: the host's own (an admin's
 * screen), or one of the caller's devices (#371), whose requests the host
 * forwards to the device for its owner only.
 */
export type LocalModelsTarget = { kind: "host" } | { kind: "device"; id: string };

export const HOST_LOCAL_MODELS: LocalModelsTarget = { kind: "host" };

export function localModelsBase(target: LocalModelsTarget): string {
  return target.kind === "device" ? `/v1/devices/${encodeURIComponent(target.id)}/local-models` : "/v1/admin/local-models";
}

/** Every local-model call, aimed at one machine. */
export function localModelsApi(target: LocalModelsTarget = HOST_LOCAL_MODELS) {
  const base = localModelsBase(target);
  async function getLocalModels(): Promise<LocalModelsView> {
    return adminFetch(base);
  }

  async function restartLocalRuntime(): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/restart`, { method: "POST" });
  }

  async function getRuntimeVersions(query: { page?: number; q?: string } = {}): Promise<RuntimeVersionsView> {
    const params = new URLSearchParams();
    if (query.page) params.set("page", String(query.page));
    if (query.q) params.set("q", query.q);
    const qs = params.toString();
    return adminFetch(`${base}/runtime/versions${qs ? `?${qs}` : ""}`);
  }

  async function downloadRuntimeVersion(tag: string): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/versions/download`, { method: "POST", ...json({ tag }) });
  }

  async function deleteRuntimeVersion(tag: string): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/versions?tag=${encodeURIComponent(tag)}`, { method: "DELETE" });
  }

  async function addCustomRuntime(build: {
    name: string;
    url: string;
    sha256?: string | null;
    backend: CustomRuntimeBackend;
    cpuAcknowledged?: boolean;
  }): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/custom`, { method: "POST", ...json(build) });
  }

  async function retryCustomRuntime(id: string): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/custom/${encodeURIComponent(id)}/download`, { method: "POST" });
  }

  async function deleteCustomRuntime(id: string): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/custom/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  /** Switch to a downloaded version. Restarts the runtime. */
  async function selectRuntimeVersion(selection: RuntimeSelection): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/select`, { method: "POST", ...json(selection) });
  }

  /** Back to the version this Loxaic was tested with. Restarts the runtime. */
  async function revertRuntimeVersion(): Promise<LocalModelsView> {
    return adminFetch(`${base}/runtime/revert`, { method: "POST" });
  }

  async function updateLocalModelsSettings(patch: {
    backend?: LlamaBackend;
    cpuAcknowledged?: boolean;
    devices?: string[] | null;
    modelsMax?: number;
    hfToken?: string | null;
    /** Options for every model, replaced whole; [] clears them. Restarts the
     * runtime. */
    extraOptions?: ExtraOption[];
  }): Promise<LocalModelsView> {
    return adminFetch(`${base}/settings`, { method: "PATCH", ...json(patch) });
  }

  /** What the running llama.cpp says it takes (`--help`), or why that is not
   * known. */
  async function getLlamaOptions(): Promise<{ options: LlamaOptionInfo[] | null; unavailable: string | null }> {
    return adminFetch(`${base}/runtime/options`);
  }

  async function searchHfModels(query: {
    q?: string;
    author?: string;
    sort?: HfSort;
    vision?: boolean;
  }): Promise<{ results: HfSearchResult[] }> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.author) params.set("author", query.author);
    if (query.sort) params.set("sort", query.sort);
    if (query.vision) params.set("vision", "1");
    return adminFetch(`${base}/hf/search?${params.toString()}`);
  }

  /** A repository's MTP heads alone, at its current revision — what the
   * settings sheet needs, without the model card the details route fetches. */
  async function getHfMtpHeads(repo: string): Promise<{ revision: string; mtpHeads: HfMtpHead[] }> {
    return adminFetch(`${base}/hf/mtp-heads?repo=${encodeURIComponent(repo)}`);
  }

  async function getHfRepoDetails(repo: string): Promise<HfRepoDetails> {
    return adminFetch(`${base}/hf/details?repo=${encodeURIComponent(repo)}`);
  }

  /** Measure a repo's quants on a machine with no sandbox to do it in
   * unasked (`weightsReason: "not-sandboxed"`). Answers at once; the details
   * then show each quant pending until it is measured. */
  async function measureHfRepo(repo: string): Promise<{ ok: true }> {
    return adminFetch(`${base}/hf/measure`, { method: "POST", ...json({ repo }) });
  }

  async function downloadLocalModel(input: {
    repo: string;
    quant: string;
    mmproj?: string | null;
    /** A separate MTP head to download after the model. */
    mtpHead?: string | null;
    force?: boolean;
  }): Promise<LocalModel> {
    return adminFetch(`${base}/downloads`, { method: "POST", ...json(input) });
  }

  async function pauseLocalModel(id: string): Promise<LocalModel> {
    return adminFetch(`${base}/pause`, { method: "POST", ...json({ id }) });
  }

  async function resumeLocalModel(id: string): Promise<LocalModel> {
    return adminFetch(`${base}/resume`, { method: "POST", ...json({ id }) });
  }

  async function cancelLocalModel(id: string): Promise<void> {
    await adminFetch(`${base}/cancel`, { method: "POST", ...json({ id }) });
  }

  async function updateLocalModel(
    id: string,
    patch: {
      enabled?: boolean;
      pinned?: boolean;
      displayName?: string;
      loadSettings?: LoadSettings;
      /** null clears them. */
      contextStages?: ContextStagesConfig | null;
      /** Replaced whole; null or [] clears them. */
      extraOptions?: ExtraOption[] | null;
    },
  ): Promise<LocalModel> {
    return adminFetch(`${base}/model`, { method: "PATCH", ...json({ id, ...patch }) });
  }

  /** `stages` is each draft stage priced the way it would load. */
  async function estimateLocalModel(
    id: string,
    loadSettings: LoadSettings,
    contextStages?: ContextStagesConfig | null,
  ): Promise<{ fit: FitEstimate; stages?: FitEstimate[] }> {
    return adminFetch(`${base}/estimate`, {
      method: "POST",
      ...json({ id, loadSettings, ...(contextStages ? { contextStages } : {}) }),
    });
  }

  /** Download a separate MTP head for a model in the list. */
  async function downloadMtpHead(id: string, path: string): Promise<LocalModel> {
    return adminFetch(`${base}/model/mtp-head`, { method: "POST", ...json({ id, path }) });
  }

  /** Remove a model's separate MTP head, stopping its download; MTP goes off
   * unless the model carries its own head. */
  async function removeMtpHead(id: string): Promise<LocalModel> {
    return adminFetch(`${base}/model/mtp-head?id=${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  /** Load a host model now. Answers at once with the model loading; a refusal
   * (pinned models leave no room) is an error with the reason. */
  async function loadLocalModel(id: string): Promise<LocalModel> {
    return adminFetch(`${base}/model/load`, { method: "POST", ...json({ id }) });
  }

  /** Unload a host model now. Refused while it is kept loaded, loading, or
   * answering someone. */
  async function unloadLocalModel(id: string): Promise<LocalModel> {
    return adminFetch(`${base}/model/unload`, { method: "POST", ...json({ id }) });
  }

  async function deleteLocalModel(id: string): Promise<void> {
    await adminFetch(`${base}/model?id=${encodeURIComponent(id)}`, { method: "DELETE" });
  }
  return { getLocalModels, restartLocalRuntime, getRuntimeVersions, downloadRuntimeVersion, deleteRuntimeVersion, addCustomRuntime, retryCustomRuntime, deleteCustomRuntime, selectRuntimeVersion, revertRuntimeVersion, updateLocalModelsSettings, getLlamaOptions, searchHfModels, getHfMtpHeads, getHfRepoDetails, measureHfRepo, downloadLocalModel, pauseLocalModel, resumeLocalModel, cancelLocalModel, updateLocalModel, estimateLocalModel, downloadMtpHead, removeMtpHead, loadLocalModel, unloadLocalModel, deleteLocalModel };
}

export type LocalModelsApi = ReturnType<typeof localModelsApi>;

const hostLocalModels = localModelsApi();
export const { getLocalModels, restartLocalRuntime, getRuntimeVersions, downloadRuntimeVersion, deleteRuntimeVersion, addCustomRuntime, retryCustomRuntime, deleteCustomRuntime, selectRuntimeVersion, revertRuntimeVersion, updateLocalModelsSettings, getLlamaOptions, searchHfModels, getHfMtpHeads, getHfRepoDetails, measureHfRepo, downloadLocalModel, pauseLocalModel, resumeLocalModel, cancelLocalModel, updateLocalModel, estimateLocalModel, downloadMtpHead, removeMtpHead, loadLocalModel, unloadLocalModel, deleteLocalModel } = hostLocalModels;

export async function getSandboxSettings(): Promise<SandboxSettings> {
  return adminFetch("/v1/admin/settings/sandbox");
}

export async function updateSandboxSettings(patch: SandboxSettingsPatch): Promise<SandboxSettings> {
  return adminFetch("/v1/admin/settings/sandbox", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/** Admin: web_fetch's browser fallback (#281). */
export interface BrowserSettings {
  enabled: boolean;
  idleMs: number;
  maxBrowsers: number;
  actionTimeoutMs: number;
  envOverrides: { enabled: boolean; idleMs: boolean; maxBrowsers: boolean; actionTimeoutMs: boolean };
  status: {
    install:
      | { state: "missing" }
      | { state: "installing"; percent: number | null }
      | { state: "installed"; source: "managed" | "configured" | "system"; executable: string; name?: string }
      | { state: "failed"; error: string };
    /** The browser the last launch used; absent from older servers. */
    using?: { source: "managed" | "configured" | "system"; executable: string; name?: string } | null;
    running: number;
    lastLaunchError: string | null;
  };
}

export type BrowserSettingsPatch = Partial<Pick<BrowserSettings, "enabled" | "idleMs" | "maxBrowsers" | "actionTimeoutMs">>;

export async function getBrowserSettings(): Promise<BrowserSettings> {
  return adminFetch("/v1/admin/settings/browser");
}

export async function updateBrowserSettings(patch: BrowserSettingsPatch): Promise<BrowserSettings> {
  return adminFetch("/v1/admin/settings/browser", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/** Starts the managed Chromium download; poll `getBrowserSettings` for progress. */
export async function installBrowser(): Promise<BrowserSettings> {
  return adminFetch("/v1/admin/browser/install", { method: "POST" });
}

// ── Notification transports (admin) ───────────────────────
//
// Whether this *deployment* may send notifications at all: each transport is a
// third party the notification travels through, so it is a deployment decision
// rather than one person's preference. Both are off by default.

export interface NotificationTransportSettings {
  /** The Loxaic app, through the Expo Push Service. */
  expoPush: boolean;
  /** Browsers, signed with this server's own VAPID keys. */
  webPush: boolean;
  /** A plain POST to an ntfy the operator runs. No credentials, no Loxaic app. */
  ntfy: boolean;
  /** The contact address pushed to a browser's push service. */
  vapidSubject: string;
  /** The public half, base64url; what a browser subscribes with. Empty until keys exist. */
  vapidPublicKey: string;
  /** Whether keys exist. The private half is never sent to anyone. */
  hasVapidKeys: boolean;
  /** Env-pinned fields answer read-only: the GUI refuses to write them. */
  envOverrides: { expoPush: boolean; webPush: boolean; ntfy: boolean };
}

export async function getNotificationTransports(): Promise<NotificationTransportSettings> {
  return adminFetch("/v1/admin/settings/notifications");
}

export async function updateNotificationTransports(patch: {
  expoPush?: boolean;
  webPush?: boolean;
  ntfy?: boolean;
  vapidSubject?: string;
}): Promise<NotificationTransportSettings> {
  return adminFetch("/v1/admin/settings/notifications", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/** Generate the VAPID keys web push signs with. `regenerate` replaces keys every
 * subscribed browser already holds, so it is refused unless asked for. */
export async function createWebPushKeys(regenerate = false): Promise<{ publicKey: string }> {
  return adminFetch("/v1/admin/settings/notifications/vapid", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ regenerate }),
  });
}

export type { ModelInfo, ModelPref, ProjectInstructionsSummary } from "@loxaic/types";

export async function getModels(): Promise<import("@loxaic/types").ModelInfo[]> {
  // `offline=1`: this client greys a device's models while it is away (#371).
  return (await authedFetch("/v1/models?offline=1")).json() as Promise<import("@loxaic/types").ModelInfo[]>;
}

// ── YaRN context stages ───────────────────────────────────

export interface ContextStageView {
  index: number;
  /** The window one request gets at this stage. */
  context_tokens: number | null;
  load_tokens: number | null;
  yarn: boolean;
  /** 2 = 2×; null for the standard stage. */
  yarn_factor: number | null;
  fit: FitEstimate;
  /** Memory beyond the active stage's. */
  extra_bytes: number;
}

/** Everything the stage modals and Context settings show. */
export interface ContextStageInfo {
  model: string;
  active: number;
  pending: number | null;
  who_may_change: "everyone" | "admins";
  may_change: boolean;
  when_full: "compact" | "extend";
  stages: ContextStageView[];
  /** The smallest stage this conversation fits in; 0 for a new one. */
  recommended: number;
  conversation_tokens: number | null;
  /** Other conversations (never names) that used this model in the last two
   * hours, and how many are replying right now. */
  others: { count: number; last_used_at: string | null; running: number };
  /** A step down below this would shrink the window under another conversation. */
  blocked_down_to: number;
  reread_seconds: number | null;
}

export async function getContextStage(model: string, conversationId?: string | null): Promise<ContextStageInfo> {
  const q = new URLSearchParams({ model });
  if (conversationId) q.set("conversation_id", conversationId);
  return (await authedFetch(`/v1/models/context-stage?${q.toString()}`)).json() as Promise<ContextStageInfo>;
}

/** What a conversation's next turn on `model` will find of its KV cache —
 * for the banner above the composer when a reload took it. */
export async function getPromptCache(conversationId: string, model: string): Promise<PromptCacheView> {
  const q = new URLSearchParams({ model });
  return (await authedFetch(`/v1/conversations/${encodeURIComponent(conversationId)}/prompt-cache?${q.toString()}`)).json() as Promise<PromptCacheView>;
}

export interface RequestContextStageResult {
  started: "stage" | "compaction" | "detached";
  stream_id?: string;
  pending?: number | null;
}

/** Ask for a stage. Refusals throw an `ApiError` whose `code` is one of
 * `not_allowed`, `others_need_stage`, `no_room`, `conversation_too_large`,
 * `busy` — and whose message is the sentence to show. */
export async function requestContextStage(input: {
  model: string;
  stage: number;
  conversationId?: string | null;
  compactFirst?: boolean;
}): Promise<RequestContextStageResult> {
  const res = await authedFetch("/v1/models/context-stage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: input.model,
      stage: input.stage,
      ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
      ...(input.compactFirst ? { compact_first: true } : {}),
    }),
  });
  return res.json() as Promise<RequestContextStageResult>;
}

/** Cancel a switch that is waiting for other replies to finish. */
export async function withdrawContextStage(model: string): Promise<{ withdrawn: boolean }> {
  return (await authedFetch(`/v1/models/context-stage?model=${encodeURIComponent(model)}`, { method: "DELETE" })).json() as Promise<{ withdrawn: boolean }>;
}

// ── Auth ──────────────────────────────────────────────────
export interface Session {
  token: string;
  user: {
    id: string;
    email: string;
    name: string;
    emailVerified: boolean;
    image: string | null;
    createdAt: string;
    updatedAt: string;
    role?: string | null;
    /** Set by a password reset; the client must route to the change-password
     * screen until it is cleared. Absent from an older server: read as false. */
    mustChangePassword?: boolean;
  };
  redirect?: boolean;
}

export async function signUp(email: string, password: string, name?: string): Promise<Session> {
  const res = await serverFetch(`${BASE_URL}/api/auth/sign-up`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ email, password, name }),
  });
  if (!res.ok) throw new Error(`Sign up failed: ${String(res.status)}`);
  return res.json() as Promise<Session>;
}

export async function signIn(email: string, password: string): Promise<Session> {
  const res = await serverFetch(`${BASE_URL}/api/auth/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`Sign in failed: ${String(res.status)}`);
  return res.json() as Promise<Session>;
}

/**
 * Change the signed-in user's password. The server always signs out every
 * other device, and this one too — the returned `token` is the replacement
 * session, and the caller must store it or it is signed out by its own
 * password change.
 *
 * Rejects with an {@link ApiError} whose `code` is better-auth's own:
 * `INVALID_PASSWORD` (the current password is wrong), `PASSWORD_TOO_SHORT`,
 * `PASSWORD_TOO_LONG`.
 */
export async function changePassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ token: string; user: Session["user"] }> {
  const res = await authedFetch("/api/auth/change-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  return (await res.json()) as { token: string; user: Session["user"] };
}

/** Shape of `GET /api/auth/session` — distinct from the sign-in/sign-up
 * response (`Session`, above): better-auth's getSession returns the session
 * row alongside the user, not the raw token. */
export interface SessionInfo {
  session: { id: string; expiresAt: string; token: string };
  user: Session["user"];
}

export async function getSession(opts: { signal?: AbortSignal } = {}): Promise<SessionInfo | null> {
  const headers = new Headers();
  if (AUTH_TOKEN) headers.set("Authorization", `Bearer ${AUTH_TOKEN}`);
  const res = await serverFetch(`${BASE_URL}/api/auth/session`, {
    credentials: "include",
    headers,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`Session fetch failed: ${String(res.status)}`);
  return res.json() as Promise<SessionInfo>;
}

export async function getAuthToken(): Promise<string | null> {
  if (AUTH_TOKEN) return AUTH_TOKEN;
  // Web fallback: recover the token from the session cookie round-trip.
  try {
    const res = await serverFetch(`${BASE_URL}/api/auth/token`, {
      credentials: "include",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { token: string | null };
    return data.token;
  } catch {
    return null;
  }
}

// ── Conversations ─────────────────────────────────────────
export type ConversationRole = "viewer" | "editor" | "owner";

export interface Conversation {
  id: string;
  ownerId: string;
  title: string;
  kind: string;
  activeLeafId: string | null;
  modelPref: import("@loxaic/types").ModelPref | null;
  mcpOverrides: import("@loxaic/types").McpOverrides | null;
  /** Where an agent conversation's files live. Null is scratch. Fixed at
   * creation — see `createConversation`. */
  workspace?: import("@loxaic/types").Workspace | null;
  /** The workspace's AGENTS.md as the agent is shown it — which file, how big,
   * whole or as an outline — never the text. Null until it has been looked
   * for, which happens on the conversation's first run; absent on an older
   * server. */
  instructions?: import("@loxaic/types").ProjectInstructionsSummary | null;
  /** Only on the single-conversation read: whether a run is going right now. */
  active_run?: boolean;
  /** The mode its last message was sent in, or last picked on its selector:
   * what the thread opens in (#311). Null until a run or a pick records one;
   * absent on an older server. */
  permissionMode?: import("@loxaic/types").PermissionMode | null;
  /** Whether its owner turned the progress review off for its runs. Absent on
   * an older server, which has no such review. */
  progressReviewOff?: boolean;
  createdAt: string;
  updatedAt: string;
  /** What the caller may do here. Present on list and single-conversation
   * reads; absent on rows returned by create/update, where the caller is the
   * owner by construction. */
  role?: ConversationRole;
  /**
   * Whether this reader has activity here they have not looked at — a dot, not
   * a count: there is no per-message read state in Loxaic.
   *
   * Computed against the reader's own mark, so a shared thread reads
   * differently per person. Absent on an older server, which reads as no.
   */
  unread?: boolean;
}

export interface ConversationShare {
  userId: string;
  role: "viewer" | "editor";
  name: string;
  email: string;
  createdAt: string;
  createdBy: string;
}

export interface AdminConversation {
  id: string;
  title: string;
  kind: string;
  ownerId: string;
  ownerName: string;
  ownerEmail: string;
  updatedAt: string;
  createdAt: string;
  shareCount: number;
  /** Set when the owner deleted it and this deployment keeps deleted
   * conversations. It is gone everywhere else — this list is the only place
   * one appears. */
  deletedAt: string | null;
  /** An admin held it past its window; the sweep leaves it alone. */
  deletedHold: boolean;
  /** When the sweep will erase it: null if it is held (nothing will), the
   * deletion time itself if retention is off (the next sweep takes it).
   * Derived by the server on every read, so shortening the window moves every
   * retained conversation with it. */
  purgeAt: string | null;
}

/** One message of a deleted conversation, as the admin transcript shows it.
 * Content blocks are passed through untouched — the transcript renders text
 * and names attachments, and never fetches their bytes. */
export interface AdminMessage {
  id: string;
  authorType: "user" | "assistant" | "system" | "tool" | "summary";
  authorUserId: string | null;
  model: string | null;
  content: unknown;
  status: string;
  createdAt: string;
  /** When a rewind removed it (#166), on a server that keeps deleted chats
   * for an audit. Null or absent for a message still in the conversation. */
  removedAt?: string | null;
}

export interface DirectoryUser {
  id: string;
  name: string;
  email: string;
}

export async function getShares(conversationId: string): Promise<ConversationShare[]> {
  const res = await authedFetch(`/v1/conversations/${conversationId}/shares`);
  return ((await res.json()) as { shares: ConversationShare[] }).shares;
}

export async function putShare(
  conversationId: string,
  userId: string,
  role: "viewer" | "editor",
): Promise<ConversationShare[]> {
  const res = await authedFetch(`/v1/conversations/${conversationId}/shares`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: userId, role }),
  });
  return ((await res.json()) as { shares: ConversationShare[] }).shares;
}

export async function deleteShare(
  conversationId: string,
  userId: string,
): Promise<ConversationShare[]> {
  const res = await authedFetch(`/v1/conversations/${conversationId}/shares/${userId}`, {
    method: "DELETE",
  });
  return ((await res.json()) as { shares: ConversationShare[] }).shares;
}

export async function searchUsers(q: string): Promise<DirectoryUser[]> {
  const res = await authedFetch(`/v1/users/search?q=${encodeURIComponent(q)}`);
  return ((await res.json()) as { users: DirectoryUser[] }).users;
}

export async function adminListConversations(): Promise<AdminConversation[]> {
  const res = await authedFetch("/v1/admin/conversations");
  return (await res.json()) as AdminConversation[];
}

export async function adminGetShares(conversationId: string): Promise<ConversationShare[]> {
  const res = await authedFetch(`/v1/admin/conversations/${conversationId}/shares`);
  return ((await res.json()) as { shares: ConversationShare[] }).shares;
}

export async function adminPatchShare(
  conversationId: string,
  input: { user_id: string; role?: "viewer" | "editor"; revoke?: boolean },
): Promise<ConversationShare[]> {
  const res = await authedFetch(`/v1/admin/conversations/${conversationId}/shares`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return ((await res.json()) as { shares: ConversationShare[] }).shares;
}

/**
 * A conversation's messages, read-only, for the admin screen — newest page
 * first, the same paging as `getMessages`.
 *
 * The only way to read a conversation this deployment retained after its
 * owner deleted it. Live conversations are readable here too — an admin
 * already resolves to a viewer on those — so the screen does not have to
 * branch on which kind it is showing.
 */
export async function adminGetMessages(
  conversationId: string,
  opts: { before?: string } = {},
): Promise<{ messages: AdminMessage[]; hasMore?: boolean; before?: string | null }> {
  const query = opts.before ? `?before=${encodeURIComponent(opts.before)}` : "";
  const res = await authedFetch(`/v1/admin/conversations/${conversationId}/messages${query}`);
  return (await res.json()) as { messages: AdminMessage[]; hasMore?: boolean; before?: string | null };
}

/**
 * A conversation's sub-agents, for the admin screen — the only way to learn
 * the ids of a retained conversation's children, whose transcripts
 * `adminGetMessages` then reads.
 */
export async function adminGetSubAgents(conversationId: string): Promise<SubAgentLive[]> {
  const res = await authedFetch(`/v1/admin/conversations/${conversationId}/subagents`);
  return ((await res.json()) as { subagents: SubAgentLive[] }).subagents;
}

/** Give a retained conversation back to its owner. Its shares come back with
 * it; its agent workspace does not, having been destroyed at delete time. */
export async function adminRestoreConversation(conversationId: string): Promise<void> {
  await authedFetch(`/v1/admin/conversations/${conversationId}/restore`, { method: "POST" });
}

/** Erase a retained conversation now rather than at the end of its window. */
export async function adminPurgeConversation(conversationId: string): Promise<void> {
  await authedFetch(`/v1/admin/conversations/${conversationId}/purge`, { method: "POST" });
}

/** An account on this deployment, as the admin Users list shows it. */
export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: string | null;
  banned: boolean;
  mustChangePassword: boolean;
  createdAt: string;
  /** Absent from a server that predates allocations (#254). */
  sandbox?: UserSandboxAllocation;
}

/** Newest first, capped server-side; `total` counts every match, so a caller
 * can say when the list is not all of them. `q` matches any part of an email
 * or name. */
export async function adminListUsers(q?: string): Promise<{ users: AdminUser[]; total: number }> {
  const res = await authedFetch(`/v1/admin/users${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  return (await res.json()) as { users: AdminUser[]; total: number };
}

/** Replace a user's password with a temporary one, returned only here. They
 * are signed out everywhere and must choose a new one at next sign-in. */
export async function adminResetUserPassword(userId: string): Promise<{ temporaryPassword: string }> {
  const res = await authedFetch(`/v1/admin/users/${encodeURIComponent(userId)}/reset-password`, { method: "POST" });
  return (await res.json()) as { temporaryPassword: string };
}

/** Override one user's sandbox allocation (#254): a value per part, null to
 * put that part back on the default, absent to leave it. */
export async function adminSetUserSandboxAllocation(
  userId: string,
  patch: Partial<Record<keyof SandboxAllocation, number | null>>,
): Promise<UserSandboxAllocation> {
  return adminFetch(`/v1/admin/users/${encodeURIComponent(userId)}/sandbox-allocation`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/** Put one user back on the default allocation. */
export async function adminClearUserSandboxAllocation(userId: string): Promise<UserSandboxAllocation> {
  return adminFetch(`/v1/admin/users/${encodeURIComponent(userId)}/sandbox-allocation`, { method: "DELETE" });
}

/** Hold a retained conversation past its window, or release it back to it. */
export async function adminSetConversationHold(conversationId: string, hold: boolean): Promise<void> {
  await authedFetch(`/v1/admin/conversations/${conversationId}/hold`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hold }),
  });
}

/** How this deployment treats a deleted conversation. Admin-only, like every
 * other server-level setting. */
export interface ConversationRetentionSettings {
  keepDeleted: boolean;
  keepDeletedDays: number;
  envOverrides: { keepDeleted: boolean; keepDeletedDays: boolean };
}

export async function getConversationRetention(): Promise<ConversationRetentionSettings> {
  return adminFetch("/v1/admin/settings/conversations");
}

export async function updateConversationRetention(
  patch: Partial<Pick<ConversationRetentionSettings, "keepDeleted" | "keepDeletedDays">>,
): Promise<ConversationRetentionSettings> {
  return adminFetch("/v1/admin/settings/conversations", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/** A conversation's workspace as the client sees it. `status` is the lifecycle
 * from the server: "stopped" means paused with its contents intact, not gone. */
export interface SandboxRow {
  id: string;
  conversationId: string | null;
  provider: "container" | "host";
  status: "creating" | "running" | "stopped" | "destroyed";
  lastUsedAt: string;
  createdAt: string;
  stoppedAt: string | null;
  /** Resource and posture facts fixed at creation. `network` is whether this
   * sandbox can reach the internet — recorded then because it cannot change
   * for the sandbox's life; absent on rows that predate it. */
  limits?: { memory?: number; cpu?: number; network?: boolean } | null;
  /** How it differs from what it would be given today, which a restart
   * applies. Only when listed for one conversation, and absent from a server
   * that predates it. */
  pending_changes?: import("@loxaic/types").SandboxChange[];
  /** When this workspace would be deleted, or null when reaping is off (in
   * which case it is kept until the conversation is). Derived server-side from
   * the live policy, so it never advertises a date an admin has since moved. */
  reap_at: string | null;
}

/** One of the caller's sandboxes as the Sandboxes screen lists it (#254). */
export interface AllocatedSandbox {
  id: string;
  conversation_id: string | null;
  title: string | null;
  provider: "container" | "host";
  status: "running" | "stopped";
  /** What it holds while running; 0 for a host sandbox, whose resources
   * nothing enforces. */
  memory_mb: number;
  cpus: number;
  last_used_at: string;
  /** A run is using it (the chat's own, or a sub-agent's); it cannot be
   * paused until that ends. */
  busy: boolean;
}

export interface MySandboxAllocation {
  allocation: SandboxAllocation;
  overridden: Record<keyof SandboxAllocation, boolean>;
  /** The server-wide default, for "set by an admin" next to it. */
  default: SandboxAllocation;
  used: SandboxUsage;
  sandboxes: AllocatedSandbox[];
}

export async function getMySandboxAllocation(): Promise<MySandboxAllocation> {
  const res = await authedFetch("/v1/sandboxes/allocation");
  return (await res.json()) as MySandboxAllocation;
}

/** Pause one of the caller's sandboxes to make room in their allocation:
 * files kept, open terminals and processes ended. Refused (409) while a run
 * uses it. */
export async function pauseSandbox(sandboxId: string): Promise<void> {
  await authedFetch(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/pause`, { method: "POST" });
}

export async function getSandboxes(conversationId?: string): Promise<SandboxRow[]> {
  const query = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : "";
  const res = await authedFetch(`/v1/sandboxes${query}`);
  return res.json() as Promise<SandboxRow[]>;
}

/**
 * Creates a conversation up front, so an agent chat can choose its workspace
 * before its first message. The workspace is immutable afterwards: the agent's
 * system prompt is built from it. A plain send with no conversation still
 * opens a scratch one implicitly, for clients that predate the chooser.
 */
/** What a client may ask for when creating an agent conversation. The server
 * fills in everything it refuses to take on trust: GitHub's clone URL and
 * default branch, and a local machine's name. */
export type WorkspaceRequest =
  | { kind: "scratch"; image?: { id: string } }
  | { kind: "github"; repo: string; baseBranch?: string; branch?: string; image?: { id: string } }
  | { kind: "local"; executorId: string; path: string; isolation?: import("@loxaic/types").WorkspaceIsolation };

export async function createConversation(input: {
  title?: string;
  kind?: "chat" | "agent";
  workspace?: WorkspaceRequest;
  /** MCP choices made before the conversation existed. */
  mcp_overrides?: import("@loxaic/types").McpOverrides;
  /** Run limits turned off before the conversation existed. */
  run_limits?: import("@loxaic/types").RunLimitChoices;
}): Promise<Conversation> {
  const res = await authedFetch("/v1/conversations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return res.json() as Promise<Conversation>;
}

export async function getConversation(id: string): Promise<Conversation> {
  const res = await authedFetch(`/v1/conversations/${id}`);
  return res.json() as Promise<Conversation>;
}

/** The agent's newest todo list, or null when it never wrote one. For a list
 * the history loaded does not hold; see apps/mobile/hooks/useServerTodos.ts. */
export async function getConversationTodos(id: string): Promise<import("@loxaic/types").Todo[] | null> {
  const res = await authedFetch(`/v1/conversations/${id}/todos`);
  return ((await res.json()) as { todos: import("@loxaic/types").Todo[] | null }).todos;
}

export async function getConversations(): Promise<Conversation[]> {
  const token = await getAuthToken();
  const res = await serverFetch(`${BASE_URL}/v1/conversations`, {
    headers: { Authorization: `Bearer ${String(token)}` },
  });
  if (!res.ok) throw new ApiError(`Conversations failed: ${String(res.status)}`, res.status);
  return res.json() as Promise<Conversation[]>;
}

/**
 * Delete a conversation. Owner-only, and deliberately silent about it: the
 * server answers `{ok: true}` whether or not the caller was allowed, so a
 * non-owner's delete is indistinguishable from deleting something already
 * gone. Whether the server erases it or keeps it for an audit window is the
 * deployment's policy — `getConfig().deletedChatRetentionDays` says which.
 */
export async function deleteConversation(id: string, opts?: { removeFolder?: boolean }): Promise<{ ok: true }> {
  const query = opts?.removeFolder ? "?folder=remove" : "";
  return (await authedFetch(`/v1/conversations/${id}${query}`, { method: "DELETE" })).json() as Promise<{ ok: true }>;
}

/** What a folder holds that is nowhere else; anything but `none` keeps it
 * out of a clean-up. `unknown`'s `detail` says why it could not be checked.
 * `unchecked`: not reached in time; a clean-up checks it first. */
export interface FolderWorkAnswer {
  work: "none" | "uncommitted" | "unpushed" | "stashed" | "notGit" | "unknown" | "unchecked";
  detail?: string;
}

/** The folder Loxaic made for a chat on its owner's machine, and whether
 * deleting the chat can take it too. */
export type ConversationFolder = { path: string; kind: "folder" | "worktree"; machine: string } & (
  /** `git`: a clone or worktree, so what git ignores there goes with it. */
  | { state: "removable"; git: boolean }
  | { state: "offline" }
  | { state: "tooOld" }
  | { state: "shared"; chats: number }
  | { state: "work"; work: FolderWorkAnswer }
);

/** For the delete dialog: null when the chat has no folder Loxaic made (a
 * folder the person picked is theirs, and is never asked about). Owner-only. */
export async function getConversationFolder(id: string): Promise<ConversationFolder | null> {
  const body = (await (await authedFetch(`/v1/conversations/${encodeURIComponent(id)}/folder`)).json()) as { folder: ConversationFolder | null };
  return body.folder;
}

/** What a rewind does: the conversation and the files the agent edited, the
 * conversation alone, or the files alone (#166). */
export type RewindScope = "both" | "conversation" | "files";

/** What a rewind to a message would remove, for its confirm dialog. */
export interface RewindPreview {
  /** Messages people typed that would go, the rewound one included. */
  turns: number;
  /** How many of those someone else sent. */
  others: number;
  /** Whether admins keep what is removed (audit retention is on). */
  retained: boolean;
  /** Files the agent's edit tools changed from here on — what "files" can put
   * back. Absent from a server without checkpoints. */
  files?: number;
}

export interface RewindResult {
  /** The message's text, for the composer. */
  text: string;
  /** Its attachments — only for the person who sent them. */
  attachments: import("@loxaic/types").AttachmentRef[];
  /** The message had attachments that are not the caller's to send. */
  attachments_withheld: boolean;
  removed_ids: string[];
  /** What a files restore did; null when files were not asked for. */
  files: import("@loxaic/types").FileRestoreReport | null;
}

export async function previewRewind(conversationId: string, messageId: string): Promise<RewindPreview> {
  return (await authedFetch(`/v1/conversations/${conversationId}/rewind/${messageId}`)).json() as Promise<RewindPreview>;
}

/**
 * Rewinds a conversation to one of its messages: that message and everything
 * after it are removed and its text comes back. A run in progress answers 409
 * (`ApiError.code` "conversation_busy").
 */
export async function rewindConversation(
  conversationId: string,
  messageId: string,
  scope: RewindScope = "both",
): Promise<RewindResult> {
  return (
    await authedFetch(`/v1/conversations/${conversationId}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: messageId, scope }),
    })
  ).json() as Promise<RewindResult>;
}

export async function updateConversation(
  id: string,
  patch: {
    model_pref?: import("@loxaic/types").ModelPref;
    mcp_overrides?: import("@loxaic/types").McpOverrides;
    progress_review_off?: boolean;
    /** The conversation's own name, as its owner chose it. Refused (400) with
     * the reason when it is empty, too long, or holds characters others should
     * not be shown; a rename on its own does not move the row in the list. */
    title?: string;
  },
): Promise<Conversation> {
  return (
    await authedFetch(`/v1/conversations/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    })
  ).json() as Promise<Conversation>;
}

export interface ApiMessageUsage {
  inputTokens: number;
  /** Tokens the backend reported reusing from its KV cache. **Null means the
   * backend does not report it** — not that nothing was cached. */
  cachedTokens: number | null;
  /** Tokens of the prompt that were a token-identical prefix of the previous
   * request — what the server offered the backend to reuse. Computed
   * server-side, so present on every backend. */
  reusableTokens: number | null;
  outputTokens: number;
  ttftMs: number | null;
  promptMs: number | null;
  predictMs: number | null;
  totalMs: number | null;
  promptTps: number | null;
  predictedTps: number | null;
  /** Speculative decoding: tokens an MTP head drafted, and how many the model
   * accepted. Null when nothing was drafted; absent from an older server. */
  draftTokens?: number | null;
  draftAcceptedTokens?: number | null;
  /** null for rows written before this column existed, and for any backend
   * that reported no usage — the UI must degrade rather than assume. */
  contextBreakdown: import("@loxaic/types").ContextBreakdown | null;
}

export interface ApiMessage {
  id: string;
  conversationId: string;
  parentId: string | null;
  authorType: "user" | "assistant" | "system" | "tool" | "summary";
  authorUserId: string | null;
  origin: "server" | "device";
  deviceId: string | null;
  model: string | null;
  lamport: number;
  content: import("@loxaic/types").ContentBlock[];
  status: "streaming" | "complete" | "error" | "cancelled";
  /** Why an errored turn failed. Null otherwise, and on errored rows that
   * predate the column. */
  error: string | null;
  /** A `StreamErrorCode` beside `error`, when the client offers a way out of
   * it. Absent from an older server. */
  errorCode?: string | null;
  createdAt: string;
  deletedAt: string | null;
  /** Persisted usage/timing for this message — null for user messages or if never recorded. */
  usage: ApiMessageUsage | null;
}

/**
 * One page of a thread's history, oldest first. The first call returns the
 * newest page; pass the page's `before` back to get the one older than it.
 * A page always holds whole turns, so a tool call and its result never
 * straddle two pages (#213).
 *
 * `hasMore`/`before` are absent from a server that predates paging, which
 * returned a single page and nothing older — read absence as "nothing to load",
 * never as a reason to ask again.
 */
export interface MessagePage {
  messages: ApiMessage[];
  forks: unknown;
  hasMore?: boolean;
  before?: string | null;
}

/**
 * The sub-agents a thread's runs have spawned, newest first — what its cards
 * and its Sub-agents list are drawn from after a reload, when the stream that
 * carried them live is no longer being replayed. A server that predates
 * sub-agents answers 404, which the caller reads as "none it can tell us of"
 * (an `ApiError` with that status); any other failure is "could not ask".
 *
 * `serverNow` is the server's clock when it answered, so a child still running
 * can be timed from its real start (`started_at` is on that clock).
 */
export async function getSubAgents(conversationId: string): Promise<{ subagents: SubAgentLive[]; serverNow?: number }> {
  const token = await getAuthToken();
  const res = await serverFetch(`${BASE_URL}/v1/conversations/${conversationId}/subagents`, {
    headers: { Authorization: `Bearer ${String(token)}` },
  });
  if (!res.ok) throw new ApiError(`Sub-agents failed: ${String(res.status)}`, res.status);
  const body = (await res.json()) as { subagents: SubAgentLive[]; server_now?: number };
  return { subagents: body.subagents, ...(typeof body.server_now === "number" ? { serverNow: body.server_now } : {}) };
}

/** A model and effort for the permission check; null for either leaves it to
 * the next setting down. */
export interface PermissionCheckChoice {
  model: string | null;
  effort: import("@loxaic/types").ThinkingLevel | null;
}

/**
 * What this chat's permission checks run on for the person asking: their own
 * choice for it, or null, and the setting it stands in front of.
 */
export async function getPermissionCheckChoice(
  conversationId: string,
): Promise<{ choice: PermissionCheckChoice | null; saved: PermissionCheckChoice }> {
  const res = await authedFetch(`/v1/conversations/${conversationId}/permission-check`);
  return res.json() as Promise<{ choice: PermissionCheckChoice | null; saved: PermissionCheckChoice }>;
}

/** Null goes back to the person's saved setting. */
export async function setPermissionCheckChoice(conversationId: string, choice: PermissionCheckChoice | null): Promise<void> {
  await authedFetch(`/v1/conversations/${conversationId}/permission-check`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ choice }),
  });
}

/**
 * A thread's progress reviews, in thread order: what its review cards are
 * drawn from after a reload. A sub-agent's are read under its own
 * conversation id. A server that predates them answers 404 (an `ApiError`
 * with that status), which the caller reads as "none it can tell us of".
 */
export async function getRunReviews(conversationId: string): Promise<RunReview[]> {
  const token = await getAuthToken();
  const res = await serverFetch(`${BASE_URL}/v1/conversations/${conversationId}/reviews`, {
    headers: { Authorization: `Bearer ${String(token)}` },
  });
  if (!res.ok) throw new ApiError(`Reviews failed: ${String(res.status)}`, res.status);
  return ((await res.json()) as { reviews: RunReview[] }).reviews;
}

/** One progress review in full, with the digest the reviewer read. */
export async function getRunReview(conversationId: string, reviewId: string): Promise<RunReviewDetail> {
  const token = await getAuthToken();
  const res = await serverFetch(`${BASE_URL}/v1/conversations/${conversationId}/reviews/${reviewId}`, {
    headers: { Authorization: `Bearer ${String(token)}` },
  });
  if (!res.ok) throw new ApiError(`Review failed: ${String(res.status)}`, res.status);
  return (await res.json()) as RunReviewDetail;
}

export async function getMessages(
  conversationId: string,
  opts: { before?: string } = {},
): Promise<MessagePage> {
  const token = await getAuthToken();
  const query = opts.before ? `?before=${encodeURIComponent(opts.before)}` : "";
  const res = await serverFetch(`${BASE_URL}/v1/conversations/${conversationId}/messages${query}`, {
    headers: { Authorization: `Bearer ${String(token)}` },
  });
  if (!res.ok) throw new ApiError(`Messages failed: ${String(res.status)}`, res.status);
  return res.json() as Promise<MessagePage>;
}

// ── Routines ──────────────────────────────────────────────
export interface Routine {
  id: string;
  ownerId: string;
  name: string;
  cron: string;
  prompt: string;
  target: unknown;
  enabled: boolean;
  /**
   * The model every run uses — the same opaque reference a conversation's
   * `modelPref` holds. Null only for a routine written before the field
   * existed; those fail every run until someone picks one, rather than being
   * silently run on something else.
   */
  model: string | null;
  /** The mode its runs start in, as a chat's: Auto unless set to Manual.
   * Absent from an older server, whose routines' runs were Manual. */
  permissionMode?: import("@loxaic/types").ChatPermissionMode;
  createdAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  conversationId: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
}

/** One of a routine's chats, as its own history list returns it: an ordinary
 * conversation row plus the run that produced it. */
export interface RoutineConversation extends Conversation {
  active_run: boolean;
  run: {
    id: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
  };
}

async function authedFetch(path: string, init?: RequestInit): Promise<Response> {
  const token = await getAuthToken();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${String(token)}`);
  const res = await serverFetch(`${BASE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const { message, code } = await describeFailure(res, init?.method ?? "GET", path);
    throw new ApiError(message, res.status, code);
  }
  return res;
}

/**
 * The server's own explanation when it gave one, else the status line. Every
 * route that validates spells out *why* — "workspace.repo must be owner/name",
 * "GitHub is not connected", a branch name git would refuse — and all of it
 * used to collapse into `POST /v1/conversations failed: 400` at exactly the
 * moment the user could have acted on the reason.
 */
async function describeFailure(
  res: Response,
  method: string,
  path: string,
): Promise<{ message: string; code?: string }> {
  const fallback = `${method} ${path} failed: ${String(res.status)}`;
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown; code?: unknown };
    const detail = typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : null;
    return {
      message: detail && detail.length > 0 ? detail : fallback,
      code: typeof body.code === "string" ? body.code : undefined,
    };
  } catch {
    return { message: fallback };
  }
}

// ── Attachments ───────────────────────────────────────────
export type { AttachmentRef } from "@loxaic/types";

export interface UploadedAttachment {
  ref: string;
  mime: string;
  size_bytes: number;
  name: string;
  extract_status: "none" | "ok" | "failed" | "unsupported";
}

/** A multipart part `expo/fetch` can encode on native: it reads `name` and
 * `type` for the part headers and `bytes()` for the body. This is the *only*
 * non-Blob shape it accepts — React Native's `{uri, name, type}` recipe throws
 * "Unsupported FormDataPart implementation" now that `expo/fetch` is
 * `globalThis.fetch` (SDK 56+). Built by `nativeAttachmentFile` in
 * apps/mobile/lib/attachmentUpload.ts. */
export interface NativeUploadPart {
  name: string;
  type: string;
  bytes(): Promise<Uint8Array>;
}

/** Upload one file — image or document. `file` is a web File/Blob, or a
 * native `NativeUploadPart`; both work as a FormData entry. `filename`, when
 * given, names the multipart part explicitly — needed when `file` is a plain
 * Blob (a Blob carries no name of its own; a File would, but the web upload
 * path here works from a re-wrapped Blob, not the original File, so the name
 * has to be threaded through separately). */
export async function uploadAttachment(
  file: Blob | NativeUploadPart,
  filename?: string,
): Promise<UploadedAttachment> {
  const token = await getAuthToken();
  const form = new FormData();
  // The DOM lib's FormData types only know Blob, hence the cast on the native
  // part; expo/fetch's encoder duck-types it. The part already carries its own
  // `name`, so `filename` only matters for the Blob branch — FormData.append's
  // 3rd argument is exactly the web mechanism for naming a Blob part.
  if (file instanceof Blob) {
    form.append("file", file, filename);
  } else {
    form.append("file", file as unknown as Blob);
  }
  const res = await serverFetch(`${BASE_URL}/v1/files`, {
    method: "POST",
    headers: { Authorization: `Bearer ${String(token)}` },
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string } & Partial<UploadedAttachment>;
  if (!res.ok || !body.ref) throw new Error(body.error ?? `Upload failed: ${String(res.status)}`);
  return body as UploadedAttachment;
}

/** URL an <img>/Image component, or a plain download link, can load directly
 * — the token rides in the query string since these requests can't carry an
 * Authorization header. Works for any attachment class; the server decides
 * inline vs attachment disposition based on mime. */
export function attachmentUrl(ref: string, token: string): string {
  return `${BASE_URL}/v1/files/${ref}?token=${encodeURIComponent(token)}`;
}

/** Fetches a document's cached extraction — exactly the text the model was
 * given, which for a PDF is not the same thing as the file itself. Used by
 * the document preview modal. Throws with the server's own message on
 * anything other than 200 (e.g. 409 when extraction isn't "ok" — an image,
 * or a document whose extraction failed). */
export async function getAttachmentText(
  ref: string,
): Promise<{ ref: string; name: string; mime: string; text: string }> {
  const token = await getAuthToken();
  const res = await serverFetch(`${BASE_URL}/v1/files/${ref}/text`, {
    headers: { Authorization: `Bearer ${String(token)}` },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string } & Record<string, unknown>;
  if (!res.ok) throw new Error(body.error ?? `Fetching attachment text failed: ${String(res.status)}`);
  return body as { ref: string; name: string; mime: string; text: string };
}

export async function getRoutines(): Promise<Routine[]> {
  return (await authedFetch("/v1/routines")).json() as Promise<Routine[]>;
}

export async function createRoutine(input: {
  name: string;
  cron: string;
  prompt: string;
  model: string;
  permissionMode?: import("@loxaic/types").ChatPermissionMode;
}): Promise<Routine> {
  return (
    await authedFetch("/v1/routines", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
  ).json() as Promise<Routine>;
}

export async function updateRoutine(
  id: string,
  // No `null` for model: it can be changed, never removed — the server
  // refuses it, because a routine that once had one and now does not would
  // start failing its runs for a reason nobody chose.
  patch: Partial<{ name: string; cron: string; prompt: string; enabled: boolean; model: string; permissionMode: import("@loxaic/types").ChatPermissionMode }>,
): Promise<Routine> {
  return (
    await authedFetch(`/v1/routines/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    })
  ).json() as Promise<Routine>;
}

export async function deleteRoutine(id: string): Promise<{ ok: true }> {
  return (await authedFetch(`/v1/routines/${id}`, { method: "DELETE" })).json() as Promise<{ ok: true }>;
}

export async function runRoutineNow(id: string): Promise<RoutineRun> {
  return (await authedFetch(`/v1/routines/${id}/run`, { method: "POST" })).json() as Promise<RoutineRun>;
}

export async function getRoutineRuns(id: string): Promise<RoutineRun[]> {
  return (await authedFetch(`/v1/routines/${id}/runs`)).json() as Promise<RoutineRun[]>;
}

/**
 * This routine's chats, newest run first — the history list behind the routine
 * chat screen, scoped to the one routine by construction rather than by a
 * filter the client applies. Routine chats are absent from
 * `getConversations()` entirely.
 */
/**
 * How many chats deleting this routine takes with it — every one, not the page
 * `getRoutineConversations` stops at. The delete dialog's sentence turns on
 * this number, and counting a 50-row page under-reported a long-lived routine.
 */
export async function getRoutineChatCount(id: string): Promise<number> {
  const body = (await (await authedFetch(`/v1/routines/${id}/conversations/count`)).json()) as { count: number };
  return body.count;
}

export async function getRoutineConversations(id: string): Promise<RoutineConversation[]> {
  return (await authedFetch(`/v1/routines/${id}/conversations`)).json() as Promise<RoutineConversation[]>;
}

// ── MCP servers ───────────────────────────────────────────
export interface McpToolPolicy {
  enabled: boolean;
  approval: "ask" | "allow";
  readOnly: boolean;
  changed?: boolean;
  missing?: boolean;
  /** The allow came from "Allow always" on an approval prompt. */
  grantedFrom?: "prompt";
}

export interface McpServer {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  transport: "stdio" | "http";
  command: string | null;
  args: unknown;
  url: string | null;
  headers: unknown;
  env: unknown;
  builtinKey: string | null;
  enabled: boolean;
  /** Default on in each kind of conversation. Absent from a server that
   * predates them, where every server is on everywhere — read as true. */
  onInChat?: boolean;
  onInAgent?: boolean;
  onInRoutines?: boolean;
  allowPrivateNetwork: boolean;
  toolPolicies: Record<string, McpToolPolicy>;
  knownTools: Record<string, string>;
  lastConnectedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  /** Names of stored secrets; values never leave the server. */
  secretKeys: string[];
  /** Why the server will not start it: a custom stdio server runs a command
   * on the host, which only an administrator may have. Absent from an older
   * server, where nothing is blocked. */
  blocked?: "admin_required" | null;
}

export interface McpDiscoveredTool {
  name: string;
  namespacedName: string;
  description: string;
  /** Server-claimed, display-only — never used for policy decisions. */
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } | null;
  policy: McpToolPolicy;
}

export type McpTestResult =
  | { ok: true; changedTools: string[]; tools: McpDiscoveredTool[] }
  | { ok: false; error: string; code?: "admin_required" };

export interface McpCatalogEntry {
  key: string;
  name: string;
  slug: string;
  description: string;
  transport: "stdio" | "http";
  secretKeys: { env: string; label: string }[];
  configured: boolean;
}

export interface McpServerInput {
  name?: string;
  onInChat?: boolean;
  onInAgent?: boolean;
  onInRoutines?: boolean;
  slug?: string;
  transport?: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  /** string sets a secret, null deletes it. */
  secrets?: Record<string, string | null>;
  enabled?: boolean;
  allowPrivateNetwork?: boolean;
  builtinKey?: string;
  toolPolicies?: Record<string, Partial<McpToolPolicy>>;
}

/** Carries the server's error body so the UI can offer the SSRF override. */
export class McpApiError extends Error {
  status: number;
  ssrf: boolean;
  constructor(message: string, status: number, ssrf: boolean) {
    super(message);
    this.status = status;
    this.ssrf = ssrf;
  }
}

async function mcpFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthToken();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${String(token)}`);
  const res = await serverFetch(`${BASE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; ssrf?: boolean };
    throw new McpApiError(
      body.error ?? `${init?.method ?? "GET"} ${path} failed: ${String(res.status)}`,
      res.status,
      body.ssrf === true,
    );
  }
  return res.json() as Promise<T>;
}

export async function getMcpServers(): Promise<McpServer[]> {
  return mcpFetch("/v1/mcp/servers");
}

export async function getMcpCatalog(): Promise<McpCatalogEntry[]> {
  return mcpFetch("/v1/mcp/catalog");
}

export async function createMcpServer(input: McpServerInput): Promise<McpServer> {
  return mcpFetch("/v1/mcp/servers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function updateMcpServer(id: string, patch: McpServerInput): Promise<McpServer> {
  return mcpFetch(`/v1/mcp/servers/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export async function deleteMcpServer(id: string): Promise<{ ok: true }> {
  return mcpFetch(`/v1/mcp/servers/${id}`, { method: "DELETE" });
}

export async function testMcpServer(id: string): Promise<McpTestResult> {
  return mcpFetch(`/v1/mcp/servers/${id}/test`, { method: "POST" });
}

// ── GitHub connection ────────────────────────────────────
export interface GithubConnection {
  login: string;
  name: string | null;
  email: string | null;
  /** Null for a fine-grained PAT — GitHub does not report scopes for those,
   * so null means "unknown", never "no access". */
  scopes: string | null;
  validatedAt: string;
}

export interface GithubRepo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
}

/** Carries the server's error body, same shape as McpApiError — a bad token
 * or an unreachable GitHub both need a message the connection screen can show
 * directly. */
export class GithubApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function githubFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthToken();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${String(token)}`);
  const res = await serverFetch(`${BASE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new GithubApiError(body.error ?? `${init?.method ?? "GET"} ${path} failed: ${String(res.status)}`, res.status);
  }
  return res.json() as Promise<T>;
}

/** Null when nothing is connected. */
export async function getGithubConnection(): Promise<GithubConnection | null> {
  return githubFetch("/v1/github/connection");
}

export async function putGithubConnection(token: string): Promise<GithubConnection> {
  return githubFetch("/v1/github/connection", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

export async function deleteGithubConnection(): Promise<{ ok: true }> {
  return githubFetch("/v1/github/connection", { method: "DELETE" });
}

export async function getGithubRepos(q?: string): Promise<GithubRepo[]> {
  const query = q ? `?q=${encodeURIComponent(q)}` : "";
  return githubFetch(`/v1/github/repos${query}`);
}

export async function getGithubBranches(
  owner: string,
  repo: string,
): Promise<{ default_branch: string; branches: string[] }> {
  return githubFetch(`/v1/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`);
}

// ── Custom sandbox images (#253) ─────────────────────────
/** Whose an image or login is: `personal` is the caller's own (no one else's,
 * admins included); `shared` is the deployment's, managed by admins. */
export type ImageScope = "shared" | "personal";

export interface RegistryLogin {
  id: string;
  registry: string;
  username: string;
  updatedAt: string;
}

export interface ImageCheckResult {
  /** What the image lacks that Loxaic needs; any entry makes it unusable. */
  missing: string[];
  warnings: { code: "git" | "gh" | "rg" | "ca" | "path" | "root"; message: string }[];
}

export interface ImageLimits {
  memoryMb: number;
  cpus: number;
  pids: number;
  /** Shared images: pass the host's /dev/kvm through (#320). Absent from a
   * server that predates it. */
  kvm?: boolean;
}

export interface SandboxImage {
  id: string;
  scope: ImageScope;
  reference: string;
  label: string;
  /** The latest pull. */
  status: "pulling" | "ready" | "failed";
  error: string | null;
  /** Whether a sandbox can be made from it now — from its last good pull,
   * whatever the latest one did. */
  usable: boolean;
  digest: string | null;
  check: ImageCheckResult | null;
  /** Shared images only. */
  limits: ImageLimits | null;
  pulledAt: string | null;
  progress: { current: number; total: number } | null;
}

/** One image the new-chat chooser may offer, from `GET /v1/images`. */
export interface ImageChoice {
  id: string;
  scope: ImageScope;
  label: string;
  reference: string;
  /** GitHub workspaces need git; one without it can't be chosen for one. */
  hasGit: boolean;
}

export class ImageApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function imageFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthToken();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${String(token)}`);
  if (init?.body) headers.set("Content-Type", "application/json");
  const res = await serverFetch(`${BASE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ImageApiError(body.error ?? `${init?.method ?? "GET"} ${path} failed: ${String(res.status)}`, res.status);
  }
  return res.json() as Promise<T>;
}

function imagesBase(scope: ImageScope): string {
  return scope === "shared" ? "/v1/admin/images" : "/v1/images/mine";
}

/** The images the caller may choose when starting an agent conversation. */
export async function getImageChoices(): Promise<ImageChoice[]> {
  return (await imageFetch<{ images: ImageChoice[] }>("/v1/images")).images;
}

export async function getRegistryLogins(scope: ImageScope): Promise<RegistryLogin[]> {
  return (await imageFetch<{ logins: RegistryLogin[] }>(`${imagesBase(scope)}/logins`)).logins;
}

/** Adds a login, or replaces this scope's login for the same registry. */
export async function putRegistryLogin(
  scope: ImageScope,
  input: { registry: string; username: string; password: string },
): Promise<RegistryLogin> {
  return imageFetch(`${imagesBase(scope)}/logins`, { method: "PUT", body: JSON.stringify(input) });
}

export async function deleteRegistryLogin(scope: ImageScope, id: string): Promise<{ ok: true }> {
  return imageFetch(`${imagesBase(scope)}/logins/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function getSandboxImages(scope: ImageScope): Promise<SandboxImage[]> {
  return (await getSandboxImageList(scope)).images;
}

/** The list, and for shared images whether the server can see /dev/kvm
 * (#320; absent from an older server, and for personal images). */
export async function getSandboxImageList(
  scope: ImageScope,
): Promise<{ images: SandboxImage[]; kvm?: { visible: boolean } }> {
  return imageFetch<{ images: SandboxImage[]; kvm?: { visible: boolean } }>(imagesBase(scope));
}

/** Adds an image and starts pulling it; poll the list for the outcome. */
export async function addSandboxImage(
  scope: ImageScope,
  input: { reference: string; label?: string; limits?: Partial<ImageLimits> },
): Promise<SandboxImage> {
  return imageFetch(imagesBase(scope), { method: "POST", body: JSON.stringify(input) });
}

export async function updateSandboxImage(
  scope: ImageScope,
  id: string,
  input: { label?: string; limits?: Partial<ImageLimits> },
): Promise<SandboxImage> {
  return imageFetch(`${imagesBase(scope)}/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) });
}

/** Pulls the image again: a newer build of its tag, or after a failure. */
export async function pullSandboxImage(scope: ImageScope, id: string): Promise<SandboxImage> {
  return imageFetch(`${imagesBase(scope)}/${encodeURIComponent(id)}/pull`, { method: "POST" });
}

export async function deleteSandboxImage(scope: ImageScope, id: string): Promise<{ ok: true }> {
  return imageFetch(`${imagesBase(scope)}/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/**
 * Moves an agent conversation to another image, or back to Loxaic's own
 * (`null`), carrying its workspace's files across. Owner only, and refused
 * (409) while anything runs on it. Resolves to the workspace as it now is.
 */
export async function changeConversationImage(
  conversationId: string,
  image: { id: string } | null,
): Promise<{ workspace: import("@loxaic/types").Workspace | null }> {
  return imageFetch(`/v1/conversations/${encodeURIComponent(conversationId)}/image`, {
    method: "POST",
    body: JSON.stringify({ image }),
  });
}

/**
 * Remakes a conversation's sandbox with today's settings, carrying its files
 * across. Owner only, and refused (409) while anything runs on it, or 429 when
 * the new size doesn't fit the owner's allocation.
 */
export async function restartConversationSandbox(conversationId: string): Promise<{ restarted: boolean }> {
  return imageFetch(`/v1/conversations/${encodeURIComponent(conversationId)}/sandbox/restart`, { method: "POST" });
}

// ── Local executors (the user's own machines, via the desktop app) ────
/** One of the caller's machines with the desktop app open and signed in,
 * from `GET /v1/executors`. `roots` are the folders chosen on it. */
export interface ExecutorView {
  id: string;
  name: string;
  platform: string;
  /** `shell`: false on a Windows machine without Git for Windows, which
   * cannot run commands directly. Absent from an older executor (read as true). */
  capabilities: { direct: boolean; container: boolean; shell?: boolean; makeDir?: boolean; repos?: boolean; storage?: boolean };
  roots: string[];
  /** The machine's own Loxaic folder: where work started from another device
   * goes, and where a new folder can be made. Null when it has none. */
  defaultRoot?: string | null;
  connectedAt: string;
}

/** A git clone already in one of the caller's machines' Loxaic folder. */
export interface DeviceRepo {
  path: string;
  /** `owner/name`, or null when its origin is not on GitHub. */
  repo: string | null;
  origin: string | null;
  branch: string | null;
}

/** The clones in that machine's Loxaic folder; empty when it has none, or cannot say. */
export async function getExecutorRepos(executorId: string): Promise<DeviceRepo[]> {
  return (await authedFetch(`/v1/executors/${encodeURIComponent(executorId)}/repos`)).json() as Promise<DeviceRepo[]>;
}

/** One folder in a machine's Loxaic folder, or a worktree Loxaic made in one. */
export interface StorageEntry {
  name: string;
  path: string;
  kind: "folder" | "worktree";
  git: boolean;
  /** The GitHub repository it is a clone (or worktree) of, `owner/name`; null if none. */
  repo: string | null;
  /** Its origin as written, for one not on GitHub; null without one. */
  origin: string | null;
  /** The branch checked out there; null when detached or not git. */
  branch: string | null;
  /** Only these are ever removed: the person's own folders are listed, never cleaned up. */
  madeByLoxaic: boolean;
  /** Null when it was too big to count in time. */
  sizeBytes: number | null;
  mtimeMs: number;
  usedBy: { conversationId: string; title: string }[];
  /** No chat on this server uses it. */
  abandoned: boolean;
  work: FolderWorkAnswer;
  worktrees: StorageEntry[];
}

export interface ExecutorStorage {
  root: string;
  entries: StorageEntry[];
}

export interface StorageRemoval {
  removed: string[];
  kept: { path: string; reason: string }[];
}

/** What is in that machine's Loxaic folder. Throws an ApiError with code
 * `DESKTOP_TOO_OLD` (409) for a desktop that cannot say. */
export async function getExecutorStorage(executorId: string): Promise<ExecutorStorage> {
  return (await authedFetch(`/v1/executors/${encodeURIComponent(executorId)}/storage`)).json() as Promise<ExecutorStorage>;
}

/** Removes what Loxaic made there and no chat uses (`abandoned`), or all it
 * made (`all`); anything holding work found nowhere else stays either way. */
export async function cleanUpExecutorStorage(executorId: string, mode: "abandoned" | "all"): Promise<StorageRemoval> {
  return (
    await authedFetch(`/v1/executors/${encodeURIComponent(executorId)}/storage/cleanup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    })
  ).json() as Promise<StorageRemoval>;
}

/** "Remove anyway": one folder Loxaic made, with whatever work is in it. */
export async function removeExecutorFolder(executorId: string, path: string): Promise<StorageRemoval> {
  return (
    await authedFetch(`/v1/executors/${encodeURIComponent(executorId)}/storage/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    })
  ).json() as Promise<StorageRemoval>;
}

export async function getExecutors(): Promise<ExecutorView[]> {
  const res = await authedFetch("/v1/executors");
  return res.json() as Promise<ExecutorView[]>;
}

// ── Devices as model providers (#371) ────────────────────────
export type { DeviceView } from "@loxaic/types";

/** The caller's own devices: desktops that run models and offer them here. */
export async function getDevices(): Promise<DeviceView[]> {
  const res = await authedFetch("/v1/devices");
  return res.json() as Promise<DeviceView[]>;
}

/** Offer one of your devices' models to everyone on this server, or stop. */
export async function setDeviceShared(id: string, shared: boolean): Promise<DeviceView> {
  const res = await authedFetch(`/v1/devices/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shared }),
  });
  return res.json() as Promise<DeviceView>;
}

/** Forget a device that is not connected. */
export async function forgetDevice(id: string): Promise<void> {
  await authedFetch(`/v1/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export type { DesktopView } from "@loxaic/types";

/** The caller's desktops signed in to this server now that could run models
 * for it, with their "Run models on this device" switch. */
export async function getDesktops(): Promise<DesktopView[]> {
  const res = await authedFetch("/v1/devices/desktops");
  return res.json() as Promise<DesktopView[]>;
}

/** Turn one of your desktops' "Run models on this device" on or off from
 * here. Resolves once the desktop has done it. */
export async function setDesktopRunModels(id: string, runModels: boolean): Promise<DesktopView> {
  const res = await authedFetch(`/v1/devices/desktops/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ run_models: runModels }),
  });
  return res.json() as Promise<DesktopView>;
}

/** Admin: every device connected to this server, whoever owns it. */
export async function getAdminDevices(): Promise<DeviceView[]> {
  return adminFetch("/v1/admin/devices");
}

/** Admin: switch a device off for everyone, or stop it being shared. An admin
 * can never start sharing someone's device. */
export async function updateAdminDevice(id: string, patch: { adminDisabled?: boolean; shared?: false }): Promise<DeviceView> {
  return adminFetch(`/v1/admin/devices/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

// ── Git actions on an agent conversation's GitHub workspace ────
export interface GitStatus {
  /** Whether the agent has run a tool in this repo yet — false means nothing
   * below is meaningful, only the workspace's own repo/branch names are. */
  cloned: boolean;
  repo: string;
  branch: string;
  baseBranch: string;
  pr: { number: number; url: string } | null;
  changed?: { path: string; status: string }[];
  /** Null when the server could not count — the base ref was never fetched —
   * which the panel shows as unknown rather than as 0. */
  ahead?: number | null;
  behind?: number | null;
}

export class GitActionError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function gitFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAuthToken();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${String(token)}`);
  const res = await serverFetch(`${BASE_URL}${path}`, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new GitActionError(body.error ?? `${init?.method ?? "GET"} ${path} failed: ${String(res.status)}`, res.status);
  }
  return res.json() as Promise<T>;
}

export async function getGitStatus(conversationId: string): Promise<GitStatus> {
  return gitFetch(`/v1/conversations/${conversationId}/git/status`);
}

export async function commitGit(conversationId: string, message: string): Promise<{ ok: true }> {
  return gitFetch(`/v1/conversations/${conversationId}/git/commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  });
}

export async function pushGit(conversationId: string): Promise<{ ok: true }> {
  return gitFetch(`/v1/conversations/${conversationId}/git/push`, { method: "POST" });
}

export async function openPullRequest(
  conversationId: string,
  title: string,
  body?: string,
): Promise<{ number: number; url: string }> {
  return gitFetch(`/v1/conversations/${conversationId}/git/pr`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, ...(body ? { body } : {}) }),
  });
}

// ── User prefs (builtin tool "allow always") ────────────────
export interface UserPrefs {
  /** Builtin tool names allowlisted globally — skip approval anywhere the
   * tool loop runs. MCP tools have their own per-server allowlist instead. */
  toolAllowlist: string[];
  /**
   * Whether runs get a progress review (a second model call that decides
   * whether a run is stuck, and steers or ends it). Default true.
   *
   * Optional, like every field below, because a server that predates a field
   * simply omits it — it does not error — and the client talks to servers it
   * was not shipped with (desktop Client mode, any remote host). Callers must
   * treat absence as "this server has no such setting", not as a value.
   */
  progressReview?: boolean;
  /**
   * Model references this user most recently sent with, newest first.
   * **Read-only** — the server records it when a model is actually used, and
   * `PATCH /v1/prefs` refuses the key. Optional for the same reason as
   * `progressReview`: a server that predates it omits it, and absence means
   * "this server does not track it", never "nothing has been used".
   */
  recentModels?: string[];
  /** Working time between progress reviews, in ms. **Null means the server
   * default** (`serverDefaults.progressCheckMs`) — a choice, not a missing
   * value; PATCH null to go back to it. */
  progressCheckMs?: number | null;
  /** Steps between progress reviews; null means the server default. Whichever
   * of the two comes first starts a review. */
  progressCheckSteps?: number | null;
  /** The user's instructions for the reviewer; null means the built-in ones
   * (`serverDefaults.progressReviewPrompt`). PATCH null to reset. */
  progressReviewPrompt?: string | null;
  /** The model that reviews this person's runs; null means each run's own.
   * Never one on someone else's device. */
  progressReviewModel?: string | null;
  /** The effort it is asked for; null means the least the model allows. */
  progressReviewEffort?: import("@loxaic/types").ThinkingLevel | null;
  /** The model that makes auto mode's permission check for this person; null
   * means the server's default (`serverDefaults.permissionCheckModel`), else
   * each run's own. Never one on someone else's device. */
  permissionCheckModel?: string | null;
  /** The effort it is asked for; null means the server's default for its own
   * choice of model, else the least the model allows. */
  permissionCheckEffort?: import("@loxaic/types").ThinkingLevel | null;
  /** How long a tool approval waits for an answer, in ms. **Null means the
   * server default** (`serverDefaults.approvalTimeoutMs`); PATCH null to go
   * back to it. 5,000-86,400,000. */
  approvalTimeoutMs?: number | null;
  /** Stretch the approval wait to twice this run's slowest model request when
   * that is longer than the setting, so a slow backend is not answered for you. */
  adaptiveTimeout?: boolean;
  /** **Read-only** — what a null setting resolves to on this server. PATCH
   * refuses it. Each field is optional: an older server sends fewer. */
  serverDefaults?: {
    approvalTimeoutMs: number;
    progressCheckMs?: number;
    progressCheckSteps?: number;
    progressReviewPrompt?: string;
    permissionCheckModel?: string | null;
    permissionCheckEffort?: import("@loxaic/types").ThinkingLevel | null;
  };
  /** Which model a sub-agent runs on: the parent's unless the agent picks
   * another it is offered (`choose`), always the parent's (`parent`), or one
   * fixed model (`fixed`). Optional — see `progressReview`. */
  subagentModelMode?: import("@loxaic/types").SubAgentModelMode;
  /** The model `fixed` uses. Null when none was ever picked; kept when the
   * mode moves away from `fixed`. */
  subagentModel?: string | null;
  /** Whether a conversation may learn where this person is (`get_location`):
   * `off`, `ask` each time, or `always`. Optional — see `progressReview`. */
  locationSharing?: import("@loxaic/types").LocationSharing;
  /** **Read-only** — an old "allow always" for every bash command was retired
   * for command rules, and the permissions screen should say so once. */
  bashGrantRetired?: boolean;
  /** Write-only: `true` dismisses the retired-grant notice. */
  bashGrantNoticeSeen?: true;
  /** Whether messages carry this person's time zone; off dates them in UTC.
   * Default true. */
  shareTimeZone?: boolean;
  /** What accepting a plan runs it in, the same on every device. Null until
   * chosen (then manual); absent from an older server, which keeps it on the
   * device instead. */
  /** Whether notifications about this person's runs reach them at all: the
   * master switch. Off and nothing arrives on any trigger. */
  notifyEnabled?: boolean;
  /** A chat or agent run finished answering. */
  notifyRunFinished?: boolean;
  /** A run stopped and is waiting on them — an approval, a location question,
   * or a plan/questions hand-over. */
  notifyNeedsYou?: boolean;
  /** A scheduled routine finished or failed. */
  notifyRoutines?: boolean;
  /**
   * Whether a notification may carry the content itself. **Off by default**: a
   * push leaves the server's network, so a preview is a choice rather than a
   * default. An older server has no such setting.
   */
  notifyPreviews?: boolean;
  planAcceptMode?: "manual" | "auto" | null;
  /** The thinking level a chat with none of its own starts at. Null until
   * chosen (then Medium); absent from an older server. */
  defaultThinkingLevel?: ThinkingLevel | null;
}

// ── Skills ────────────────────────────────────────────────

/**
 * The skills the palette offers, most-used first: the built-ins and, once a
 * conversation is named, everything that conversation can use. The server's
 * order is the palette's; the client only narrows it as the person types.
 */
export async function getSkills(conversationId?: string | null): Promise<PaletteSkill[]> {
  const q = conversationId ? `?conversation_id=${encodeURIComponent(conversationId)}` : "";
  const body = (await (await authedFetch(`/v1/skills${q}`)).json()) as { skills?: PaletteSkill[] };
  return Array.isArray(body.skills) ? body.skills : [];
}

/** The Skills screen: the built-ins, read-only, and the caller's own. */
export async function getMySkills(): Promise<MySkills> {
  return (await authedFetch("/v1/skills/mine")).json() as Promise<MySkills>;
}

/** A name equal to a built-in's supersedes that built-in for the caller. */
export async function createSkill(input: SkillInput): Promise<UserSkill> {
  return (
    await authedFetch("/v1/skills/mine", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
  ).json() as Promise<UserSkill>;
}

export async function updateSkill(id: string, patch: Partial<SkillInput>): Promise<UserSkill> {
  return (
    await authedFetch(`/v1/skills/mine/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    })
  ).json() as Promise<UserSkill>;
}

export async function deleteSkill(id: string): Promise<void> {
  await authedFetch(`/v1/skills/mine/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function getPrefs(): Promise<UserPrefs> {
  return (await authedFetch("/v1/prefs")).json() as Promise<UserPrefs>;
}

export async function updatePrefs(patch: Partial<UserPrefs>): Promise<UserPrefs> {
  return (
    await authedFetch("/v1/prefs", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    })
  ).json() as Promise<UserPrefs>;
}

/** Renames the signed-in account: its display name, the same on every device.
 * Answers with the name as stored (trimmed). */
export async function updateAccountName(name: string): Promise<{ name: string }> {
  return (
    await authedFetch("/v1/account", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    })
  ).json() as Promise<{ name: string }>;
}

// ── Command rules (what bash may run without asking) ─────────
/**
 * One of a person's command rules: `allow` runs a matching command without
 * asking, `ask` always asks, `deny` refuses it. A pattern is words with an
 * optional trailing `*` for "any arguments" (`gh pr view *`).
 */
export interface CommandRule {
  id: string;
  pattern: string;
  action: "allow" | "ask" | "deny";
  /** `prompt`: "Allow always" on an approval; `settings`: added by hand. */
  source: "prompt" | "settings";
  createdAt: string;
}

/** A 404 means a server that predates command rules: no such list. */
export async function getCommandRules(): Promise<CommandRule[]> {
  const res = await authedFetch("/v1/prefs/command-rules");
  return ((await res.json()) as { rules: CommandRule[] }).rules;
}

/** Throws `ApiError` with the server's reason for a pattern it refuses. */
export async function addCommandRule(pattern: string, action: CommandRule["action"]): Promise<CommandRule[]> {
  const res = await authedFetch("/v1/prefs/command-rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pattern, action }),
  });
  return ((await res.json()) as { rules: CommandRule[] }).rules;
}

export async function deleteCommandRule(id: string): Promise<CommandRule[]> {
  const res = await authedFetch(`/v1/prefs/command-rules/${encodeURIComponent(id)}`, { method: "DELETE" });
  return ((await res.json()) as { rules: CommandRule[] }).rules;
}

// ── Favourite questions ───────────────────────────────────
export type { FavouriteQuestion } from "@loxaic/types";

/** This person's favourite questions, oldest first; the server gives the
 * defaults on the first ask. A 404 means a server that predates them. */
export async function getFavouriteQuestions(): Promise<FavouriteQuestion[]> {
  const res = await authedFetch("/v1/prefs/favourite-questions");
  return ((await res.json()) as { questions: FavouriteQuestion[] }).questions;
}

/** Returns the whole list after the add. Throws `ApiError` with the server's
 * reason for a question it refuses (blank, too long, list full). */
export async function addFavouriteQuestion(text: string): Promise<FavouriteQuestion[]> {
  const res = await authedFetch("/v1/prefs/favourite-questions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  return ((await res.json()) as { questions: FavouriteQuestion[] }).questions;
}

export async function deleteFavouriteQuestion(id: string): Promise<FavouriteQuestion[]> {
  const res = await authedFetch(`/v1/prefs/favourite-questions/${encodeURIComponent(id)}`, { method: "DELETE" });
  return ((await res.json()) as { questions: FavouriteQuestion[] }).questions;
}

// ── Stats ─────────────────────────────────────────────────
export type StatsRange = "session" | "today" | "week" | "month" | "year";

export interface UsageStatsSnapshot {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Percentage of prompt tokens that did not need fresh evaluation. Null when
   * nothing in the window carried a reuse figure — render that as "not
   * measured", never as 0%. */
  cacheHitRate: number | null;
  requestCount: number;
  avgTtftMs: number | null;
  avgPromptTps: number | null;
  avgPredictedTps: number | null;
  avgTotalMs: number | null;
}

export interface UsageStatsSpark {
  totalTokens: number[];
  cacheHitRate: (number | null)[];
  avgTtftMs: (number | null)[];
  avgPredictedTps: (number | null)[];
}

export type UsageStats = UsageStatsSnapshot & {
  /** The equivalent-length window immediately before this one — null for a custom from/to range, which has no natural "previous period". */
  previous: UsageStatsSnapshot | null;
  /** Compact per-metric time buckets across the current window, for KPI-card sparklines — null alongside `previous`. */
  spark: UsageStatsSpark | null;
};

export async function getUsageStats(params?: {
  conversation_id?: string;
  model?: string;
  from?: string;
  to?: string;
  range?: StatsRange;
}): Promise<UsageStats> {
  const qs = new URLSearchParams(params).toString();
  return (await authedFetch(`/v1/stats/usage${qs ? `?${qs}` : ""}`)).json() as Promise<UsageStats>;
}

export interface StatsSeriesPoint { bucket: string; values: Record<string, number> }
export interface CacheRatePoint { bucket: string; cacheHitRate: number | null }
export interface StatsSeries { range: StatsRange; points: StatsSeriesPoint[]; cachePoints: CacheRatePoint[] }

export async function getStatsSeries(range?: StatsRange): Promise<StatsSeries> {
  const qs = range ? `?range=${range}` : "";
  return (await authedFetch(`/v1/stats/series${qs}`)).json() as Promise<StatsSeries>;
}

export interface ModelStats {
  model: string;
  conversations: number;
  tokens: number;
  cachePct: number | null;
  ppSpeed: number | null;
  tgSpeed: number | null;
  ttftP50: number | null;
  ttftP95: number | null;
  ttftP99: number | null;
  /** Share of MTP-drafted tokens the model accepted, in percent. Null when
   * nothing was drafted; absent from an older server. */
  mtpAcceptPct?: number | null;
  mtpDraftTokens?: number | null;
}

export async function getModelStats(range?: StatsRange): Promise<ModelStats[]> {
  const qs = range ? `?range=${range}` : "";
  return (await authedFetch(`/v1/stats/models${qs}`)).json() as Promise<ModelStats[]>;
}

export interface ConversationStats {
  conversationId: string;
  title: string;
  kind: "chat" | "agent" | "routine" | "subagent";
  model: string;
  tokens: number;
  cachePct: number | null;
  avgTtftMs: number | null;
  lastUsedAt: string;
}

export async function getConversationStats(range?: StatsRange, limit?: number): Promise<ConversationStats[]> {
  const params = new URLSearchParams();
  if (range) params.set("range", range);
  if (limit) params.set("limit", String(limit));
  const qs = params.toString();
  return (await authedFetch(`/v1/stats/conversations${qs ? `?${qs}` : ""}`)).json() as Promise<ConversationStats[]>;
}

// ── Streaming protocol (shared by chat + agent WebSockets) ─
// The envelope is owned by @loxaic/types (the server emits it from the
// same definitions) and re-exported here so UI code has a single import.
export type {
  DeviceAnswer,
  DeviceUnavailableReason,
  LocationOutcome,
  LocationSharing,
  ToolDeviceInfo,
  ServerMessage,
  ClientMessage,
  RunActivity,
  StreamEventKind,
  StreamSnapshot,
  StreamSnapshotMessage,
  StreamStatus,
  TurnUsage,
  ContextBreakdown,
  ContextCategory,
  ContextPart,
  PermissionMode,
  ChatPermissionMode,
  Todo,
  WaitDeadlineFields,
  PromptStats,
  PromptProgress,
  ContextStageStatus,
  ContextStageStep,
  ContextStageReason,
  ModelContextStage,
  PromptCacheStatus,
  PromptCacheStep,
  PromptCacheView,
  PromptCacheLossReason,
  TimeoutBasis,
  ReviewVerdict,
  ReviewAction,
  ReviewMode,
  ReviewTrigger,
  RunReview,
  RunReviewDetail,
  CompactionStats,
  PaletteSkill,
  SkillSource,
  SkillAction,
  UserSkill,
  BuiltinSkillView,
  MySkills,
  SkillInput,
  SubAgentLive,
  SubAgentEvent,
  SubAgentApproval,
  SubAgentStatus,
  SubAgentState,
  SubAgentModelMode,
  FileRestoreReport,
  PermissionCheckNote,
  PermissionChecking,
  PermissionCheckScript,
  PermissionCheckRecommendation,
  ToolPermission,
  NotificationTrigger,
} from "@loxaic/types";

// ── Notifications ───────────────────────────────────────────
// A push token is an address, not a credential: it is stored in the clear and
// carries nothing a session can be forged from. Re-registering is idempotent
// and safe to do on every launch.

/** Which of the two transports a token belongs to. `expo` is an Expo push
 * token (the app relays to APNs or FCM); `webpush` is a browser subscription. */
export type NotificationTokenKind = "expo" | "webpush";

export interface NotificationSummary {
  counts: NotificationCounts;
}

// Imported here rather than taken from the re-export block below, which the
// module has not evaluated yet at this point in the file.
import type { NotificationCounts } from "@loxaic/types";

/** Register this install's push token. `deviceId` is the install's own stable
 * id: it is what the server tracks a device's focus with, and the same value
 * must be sent when the token is removed. */
export async function registerPushToken(input: {
  kind: NotificationTokenKind;
  token: string;
  deviceId: string;
}): Promise<{ ok: true; channels: { expoPush: boolean; webPush: boolean } }> {
  return (
    await authedFetch("/v1/notifications/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // `device_id`, not `deviceId`: the wire is snake_case like the rest of this
      // API, and the route refuses a registration with no device.
      body: JSON.stringify({ kind: input.kind, token: input.token, device_id: input.deviceId }),
    })
  ).json() as Promise<{ ok: true; channels: { expoPush: boolean; webPush: boolean } }>;
}

export async function unregisterPushToken(input: {
  kind: NotificationTokenKind;
  token?: string;
  deviceId?: string;
}): Promise<void> {
  await authedFetch("/v1/notifications/tokens", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: input.kind, ...(input.token ? { token: input.token } : {}), ...(input.deviceId ? { device_id: input.deviceId } : {}) }),
  });
}

/** The VAPID public key to subscribe with, or null when this server has web
 * push off. */
export async function getWebPushKey(): Promise<{ publicKey: string | null }> {
  return (await authedFetch("/v1/notifications/webpush/key")).json() as Promise<{ publicKey: string | null }>;
}

/** What a test notification did. `sent` means handed to the push services,
 * not delivered: they queue. `retry_after_seconds` is when the next test is
 * allowed. A press too soon after the last throws `ApiError` 429 with code
 * `RATE_LIMITED`, whose message is the sentence to show. */
export type TestNotificationResult =
  | { outcome: "sent"; devices: number; accepted: number; ntfy: boolean; retry_after_seconds: number }
  | { outcome: "no_channel" }
  | { outcome: "no_device" };

/** Send yourself a test notification on your own devices. */
export async function sendTestNotification(): Promise<TestNotificationResult> {
  return (await authedFetch("/v1/notifications/test", { method: "POST" })).json() as Promise<TestNotificationResult>;
}

/** Unread counts per surface — the sidebar's badges. */
export async function getNotificationSummary(): Promise<NotificationSummary> {
  return (await authedFetch("/v1/notifications/summary")).json() as Promise<NotificationSummary>;
}

/** Mark a conversation read: what opening a thread does. */
export async function markConversationRead(conversationId: string): Promise<void> {
  await authedFetch(`/v1/conversations/${encodeURIComponent(conversationId)}/read`, { method: "POST" });
}

export async function markAllConversationsRead(): Promise<{ ok: true; marked: number }> {
  return (await authedFetch("/v1/conversations/read-all", { method: "POST" })).json() as Promise<{
    ok: true;
    marked: number;
  }>;
}
import { DEVICE_CAP_LOCATION, deviceLocalTime, type DeviceAnswer, type ThinkingLevel } from "@loxaic/types";
import type { DesktopView, DeviceView, FavouriteQuestion, MySkills, PaletteSkill, PromptCacheView, RunReview, RunReviewDetail, ServerMessage, SkillInput, SubAgentLive, UserSkill } from "@loxaic/types";
export {
  commandQuery, parseCommand, isValidSkillName, SKILL_NAME_MAX,
  MAX_ATTACHMENTS, ATTACHMENT_MIMES, MAX_ATTACHMENT_BYTES, MAX_DOCUMENT_BYTES,
  IMAGE_MIMES, TEXT_MIMES, DOCUMENT_MIMES,
  attachmentClass, maxBytesForMime, resolveAttachmentMime, sanitizeFilename,
  CHECKIN_ANSWER_NUDGE, isNudgeText, isServerNote,
  DEFAULT_WAIT_TIMEOUT_MS, MIN_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS,
  PROGRESS_NOTE_PREFIX, progressNoteText, parseProgressNote,
  DEFAULT_PROGRESS_CHECK_MS, MIN_PROGRESS_CHECK_MS, MAX_PROGRESS_CHECK_MS,
  DEFAULT_PROGRESS_CHECK_STEPS, MIN_PROGRESS_CHECK_STEPS, MAX_PROGRESS_CHECK_STEPS,
  MAX_PROGRESS_REVIEW_PROMPT_CHARS,
  SUBAGENT_TOOL_NAME, SUBAGENT_MODEL_MODES, DEFAULT_SUBAGENT_MODEL_MODE,
  foldSubAgentEvent, endStaleSubAgents, sortSubAgents, withRunReview, settledRunReviews,
} from "@loxaic/types";

/** True if the send was actually written to the socket — false (never
 * throws) if the connection isn't open, so callers can decide whether to
 * queue, drop, or surface that to the user. */
function trySend(ws: WebSocket, payload: unknown): boolean {
  if (ws.readyState !== ws.OPEN) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

/** Extra query parameters a stream socket is opened with. */
export interface StreamSocketOptions {
  /** What this install may answer (e.g. a location request). */
  caps?: string;
  /**
   * This install's stable id, which is the server's only handle on it for
   * notification suppression (`apps/server/src/notifications/focus.ts`).
   * Without it the server cannot tell which of a person's devices is looking at
   * a thread, `notifications.focus` is dropped on arrival, and every device of
   * theirs is woken for news one of them is already showing.
   */
  deviceId?: string | null;
}

/**
 * The query string a stream socket is opened with. Split from the constructor so
 * it can be tested without a WebSocket: `device_id` is what makes notification
 * suppression possible at all, and a socket that quietly omitted it would break
 * suppression for every user of this build with nothing to see.
 */
export function streamSocketQuery(token: string, options: StreamSocketOptions = {}): string {
  const caps = options.caps ?? "";
  const deviceId = options.deviceId?.trim();
  // All encoded: a device id is generated from `Date.now()` and `Math.random()`
  // so it is URL-safe today, but it is client-supplied and lands in a query
  // string beside the session token, where an unencoded value could append
  // parameters of the caller's choosing.
  let query = `token=${encodeURIComponent(token)}`;
  if (caps) query += `&caps=${encodeURIComponent(caps)}`;
  if (deviceId) query += `&device_id=${encodeURIComponent(deviceId)}`;
  return query;
}

function createStreamSocket(path: string, token: string, onEvent: (event: ServerMessage) => void, options: StreamSocketOptions = {}): WebSocket {
  const wsBase = BASE_URL.replace("http", "ws");
  const ws = new WebSocket(`${wsBase}${path}?${streamSocketQuery(token, options)}`);
  ws.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data as string) as ServerMessage);
    } catch {
      // ignore
    }
  };
  return ws;
}

/**
 * This device's answer to a location request of the run `streamId`
 * (`device.request`). False when the socket is not open: nothing was sent.
 */
export function answerDeviceRequest(ws: WebSocket, streamId: string, callId: string, answer: DeviceAnswer): boolean {
  return trySend(ws, { type: "device.answer", stream_id: streamId, call_id: callId, ...answer });
}

/**
 * What this device is looking at, which is the server's only input to
 * notification suppression (`apps/server/src/notifications/focus.ts`).
 *
 * `conversation_id` null means nothing: a screen that closed, or a thread with no
 * open one. The socket is nullable too, because a screen's thread can change
 * before its socket exists; false then, so the caller re-sends on the open rather
 * than leaving the server holding a focus for a thread nobody is on.
 */
export function sendNotificationFocus(ws: WebSocket | null, conversationId: string | null): boolean {
  return ws ? trySend(ws, { type: "notifications.focus", conversation_id: conversationId }) : false;
}

export function createChatSocket(token: string, onEvent: (event: ServerMessage) => void, deviceId?: string | null): WebSocket {
  // Every current app's chat screen answers a location request, with a
  // position or with why it cannot (lib/deviceLocation.ts), so its socket
  // says so and the server never waits on an app too old to reply. The agent
  // screen answers none, so its socket claims nothing.
  return createStreamSocket("/ws/chat", token, onEvent, { caps: DEVICE_CAP_LOCATION, deviceId });
}

export function createAgentSocket(token: string, onEvent: (event: ServerMessage) => void, deviceId?: string | null): WebSocket {
  return createStreamSocket("/ws/agent", token, onEvent, { deviceId });
}

// ── Sandbox terminal (`/ws/sandbox/:id`) ──────────────────
// Its own small protocol rather than the chat/agent envelope: this carries
// raw keystrokes and terminal bytes, which have nothing to do with runs.

/** Sent once, before anything else. `tty` is the one thing a client cannot
 * work out for itself: a container sandbox gets a real PTY (prompt, echo,
 * colour, a size worth resizing), a host or local-machine one is bash over
 * pipes and has none of that. Render accordingly rather than guessing. */
export interface TerminalReadyEvent {
  type: "terminal.ready";
  tty: boolean;
  /** Where the shell opened — the same directory the agent's own commands
   * land in, whichever provider this is. */
  workdir: string;
}
export interface TerminalOutputEvent {
  type: "terminal.output";
  data: string;
}
/** The shell ended. Distinct from the socket dropping, which is why it is
 * said before the close rather than left to be inferred from it. */
export interface TerminalExitEvent {
  type: "terminal.exit";
}
/** Why the terminal could not be opened, in words worth showing. Rides as a
 * message because a WebSocket close reason is capped at 123 bytes. */
export interface TerminalErrorEvent {
  type: "terminal.error";
  message: string;
}

export type TerminalServerEvent =
  | TerminalReadyEvent
  | TerminalOutputEvent
  | TerminalExitEvent
  | TerminalErrorEvent;

export function createSandboxTerminalSocket(
  sandboxId: string,
  token: string,
  onEvent: (event: TerminalServerEvent) => void,
): WebSocket {
  const wsBase = BASE_URL.replace("http", "ws");
  const ws = new WebSocket(`${wsBase}/ws/sandbox/${encodeURIComponent(sandboxId)}?token=${token}`);
  ws.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data as string) as TerminalServerEvent);
    } catch {
      // ignore
    }
  };
  return ws;
}

/** Raw — no newline is added at either end. Enter is `\r` from a real
 * terminal and `\n` from a line input, and both mean what they say. */
export function sendTerminalInput(ws: WebSocket, data: string): boolean {
  return trySend(ws, { type: "terminal.input", data });
}

export function sendTerminalResize(ws: WebSocket, cols: number, rows: number): boolean {
  return trySend(ws, { type: "terminal.resize", cols, rows });
}

export function sendChatMessage(
  ws: WebSocket,
  content: string,
  model?: string,
  conversationId?: string,
  parentId?: string,
  attachments?: string[],
  /** Echoed on an `error` refusing this send — see `client_ref`. */
  clientRef?: string,
  /** MCP choices made before the conversation existed; the server applies
   * them only when this send creates it. */
  mcpOverrides?: import("@loxaic/types").McpOverrides,
  /** The context stage chosen before the conversation existed; read only by
   * the send that opens it. */
  contextStage?: number,
  /** How hard to think, from the composer's `+` menu. Every send carries it. */
  thinkingLevel?: import("@loxaic/types").ThinkingLevel,
  /** Run limits turned off before the conversation existed; as `mcpOverrides`. */
  runLimits?: import("@loxaic/types").RunLimitChoices,
  /** The chat's Manual/Auto switch. Absent: Manual, as an older client gets. */
  mode?: import("@loxaic/types").ChatPermissionMode,
): boolean {
  return trySend(ws, {
    type: "chat.send",
    content,
    model: model ?? "default",
    conversation_id: conversationId,
    parent_id: parentId,
    attachments,
    ...(clientRef ? { client_ref: clientRef } : {}),
    ...(mcpOverrides ? { mcp_overrides: mcpOverrides } : {}),
    ...(contextStage !== undefined ? { context_stage: contextStage } : {}),
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    ...(runLimits ? { run_limits: runLimits } : {}),
    ...(mode ? { mode } : {}),
    // This device's zone, read now: the model is told the local date and time
    // with every message (the server's clock, this zone).
    local_time: deviceLocalTime(),
  });
}

export function sendAgentMessage(
  ws: WebSocket,
  content: string,
  mode: import("@loxaic/types").PermissionMode,
  convId?: string,
  parentId?: string,
  model?: string,
  attachments?: string[],
  /** Echoed on an `error` refusing this send — see `client_ref`. */
  clientRef?: string,
  /** As on `sendChatMessage`. */
  mcpOverrides?: import("@loxaic/types").McpOverrides,
  /** As on `sendChatMessage`. */
  contextStage?: number,
  /** As on `sendChatMessage`. */
  thinkingLevel?: import("@loxaic/types").ThinkingLevel,
  /** As on `sendChatMessage`. */
  runLimits?: import("@loxaic/types").RunLimitChoices,
): boolean {
  return trySend(ws, {
    type: "agent.send",
    content,
    mode,
    conversation_id: convId,
    parent_id: parentId,
    model: model ?? "default",
    attachments,
    ...(clientRef ? { client_ref: clientRef } : {}),
    ...(mcpOverrides ? { mcp_overrides: mcpOverrides } : {}),
    ...(contextStage !== undefined ? { context_stage: contextStage } : {}),
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    ...(runLimits ? { run_limits: runLimits } : {}),
    // This device's zone, read now: the model is told the local date and time
    // with every message (the server's clock, this zone).
    local_time: deviceLocalTime(),
  });
}

/**
 * Answer the conversation's newest message again (#166): its reply goes and a
 * new run answers the same stored message, on `model`. The socket decides the
 * surface; `mode` matters only on the agent socket.
 */
export function sendRetry(
  ws: WebSocket,
  surface: "chat" | "agent",
  input: {
    conversationId: string;
    model?: string;
    mode?: import("@loxaic/types").PermissionMode;
    clientRef?: string;
    thinkingLevel?: import("@loxaic/types").ThinkingLevel;
    /** Put back the files the reply's turn edited first. A current server
     * refuses it once a step has finished: those steps, and their files, stay. */
    restoreFiles?: boolean;
  },
): boolean {
  return trySend(ws, {
    type: `${surface}.retry`,
    conversation_id: input.conversationId,
    model: input.model ?? "default",
    // A chat has no Planning; the server would take it as Manual anyway.
    ...(input.mode && (surface === "agent" || input.mode !== "planning") ? { mode: input.mode } : {}),
    ...(input.clientRef ? { client_ref: input.clientRef } : {}),
    ...(input.thinkingLevel ? { thinking_level: input.thinkingLevel } : {}),
    ...(input.restoreFiles ? { restore_files: true } : {}),
  });
}

/** Retry a failed newest reply as `chat.continue` / `agent.continue`. A
 * current server answers it as a retry that puts no files back. One from
 * before Retry kept a reply's steps carries on after the failed reply, where
 * its retry would remove them all, and refuses it anywhere else. */
export function sendContinue(
  ws: WebSocket,
  surface: "chat" | "agent",
  input: {
    conversationId: string;
    model?: string;
    mode?: import("@loxaic/types").PermissionMode;
    clientRef?: string;
    thinkingLevel?: import("@loxaic/types").ThinkingLevel;
  },
): boolean {
  return trySend(ws, {
    type: `${surface}.continue`,
    conversation_id: input.conversationId,
    model: input.model ?? "default",
    // A chat has no Planning; the server would take it as Manual anyway.
    ...(input.mode && (surface === "agent" || input.mode !== "planning") ? { mode: input.mode } : {}),
    ...(input.clientRef ? { client_ref: input.clientRef } : {}),
    ...(input.thinkingLevel ? { thinking_level: input.thinkingLevel } : {}),
  });
}

/** Ask what became of a send whose answer may have been lost with the socket
 * it went out on — the server replays `turn.started` (or the refusal) for it,
 * or answers `send.unknown`. */
export function askSendStatus(ws: WebSocket, clientRef: string): boolean {
  return trySend(ws, { type: "send.status", client_ref: clientRef });
}

/** Run a built-in slash command (currently just "compact") against an
 * existing conversation. Surface is implied by which socket this rides on. */
export function sendCommand(
  ws: WebSocket,
  command: string,
  conversationId: string,
  model?: string,
  args?: string,
): boolean {
  return trySend(ws, {
    type: "command.run",
    command,
    conversation_id: conversationId,
    model: model ?? "default",
    args,
  });
}

/** cursors = last seq the client has already applied, keyed by stream_id. */
export function subscribeStreams(ws: WebSocket, conversationId: string, cursors?: Record<string, number>): boolean {
  return trySend(ws, { type: "stream.subscribe", conversation_id: conversationId, cursors });
}

/**
 * Ask to be told when a run starts, changes state, or ends on any of these
 * conversations (#282) — the thread list's liveness watch, answered with
 * `conversation.run` notices. A replacement set: re-send the whole visible
 * list whenever it changes, and again on every socket open. An older server
 * ignores it, and the rows simply never badge.
 */
export function watchConversationRuns(ws: WebSocket, conversationIds: string[]): boolean {
  return trySend(ws, { type: "conversations.watch", conversation_ids: conversationIds });
}

export function stopStream(ws: WebSocket, streamId: string): boolean {
  return trySend(ws, { type: "stream.stop", stream_id: streamId });
}

/** A chat's (or a routine's chat's) Manual/Auto switch, as `setAgentMode`
 * is the agent's. An older server ignores it. */
export function setChatMode(ws: WebSocket, mode: import("@loxaic/types").ChatPermissionMode, conversationId?: string): boolean {
  return trySend(ws, { type: "chat.mode", mode, ...(conversationId ? { conversation_id: conversationId } : {}) });
}

/** `conversationId` makes it the thread's mode, and switches a run going
 * there (#311); absent, the pick is only the next new thread's. */
export function setAgentMode(ws: WebSocket, mode: import("@loxaic/types").PermissionMode, conversationId?: string): boolean {
  return trySend(ws, { type: "agent.mode", mode, ...(conversationId ? { conversation_id: conversationId } : {}) });
}

/**
 * `streamId` names the run being answered. A model's call ids repeat
 * (`call_0`), and a thread can have its own run and its sub-agents each
 * waiting on one, so an answer for a sub-agent always says which. Absent, the
 * server answers whichever run the caller may act on that holds the call id —
 * what every client did before sub-agents, and what an older server does with
 * the field regardless.
 *
 * `always` is "Allow always": approve this call and stop asking for the tool.
 * The server records it only from the approval's `granter_user_id`.
 */
export function approveTool(ws: WebSocket, callId: string, streamId?: string, always = false): boolean {
  return trySend(ws, {
    type: "agent.approve",
    call_id: callId,
    ...(streamId ? { stream_id: streamId } : {}),
    ...(always ? { always: true } : {}),
  });
}

/**
 * Has a call checked again: the permission check under way is dropped, or the
 * question left by one that gave no verdict is withdrawn. Always names the
 * run, as an answer for a sub-agent does. An older server ignores it.
 */
export function retryCheck(ws: WebSocket, streamId: string, callId: string): boolean {
  return trySend(ws, { type: "check.retry", stream_id: streamId, call_id: callId });
}

export function denyTool(ws: WebSocket, callId: string, streamId?: string): boolean {
  return trySend(ws, { type: "agent.deny", call_id: callId, ...(streamId ? { stream_id: streamId } : {}) });
}
