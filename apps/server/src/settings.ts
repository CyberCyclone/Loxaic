/**
 * Server-level settings: values that configure the whole deployment rather
 * than one user, persisted in the `server_settings` table and editable by an
 * admin through the GUI.
 *
 * Precedence is always **env > persisted > default**. An environment variable
 * pins its field: the API refuses to write it and the GUI renders it
 * read-only. That keeps the packaged desktop supervisor, Docker Compose, and
 * a systemd unit authoritative when they set something explicitly, while a
 * deployment that sets nothing is fully configurable from the UI.
 *
 * Reads are synchronous against an in-memory cache loaded once at boot
 * (`loadServerSettings()`), because `getSandboxMode()` is called on every
 * sandbox operation and is sync by contract. Before the cache loads — and in
 * tests that never load it — resolution falls back to env > default, which is
 * exactly the behaviour that existed before this table.
 */
import { db, eq, sql } from "@loxaic/db";
import { serverSettings } from "@loxaic/db/schema";
import type { SandboxKind, SandboxMode } from "./sandbox/provider.ts";
import { __resetLocalModelsSettingsForTest, loadLocalModelsSettings } from "./llama/settings.ts";
import { THINKING_LEVELS, isThinkingLevel, type ThinkingLevel } from "@loxaic/types";

/** Which container engine to talk to. "auto" is the historical discovery
 * behaviour (try the default Docker socket, then Podman's, then Colima's);
 * the rest pin a specific one. */
export type SandboxEngine = "auto" | "docker" | "podman" | "custom";

/**
 * Who may run agent sandboxes in an image other than Loxaic's own (#253).
 * "off" (the default): nobody. "shared": images an admin loads, for everyone.
 * "everyone": those, plus each person's own. Checked when a container is
 * created, never when a paused one resumes — see apps/server/src/images/.
 */
export type CustomImagesPolicy = "off" | "shared" | "everyone";

/**
 * What one user's *running* sandboxes may hold together (#254): their memory
 * and CPU limits summed, and how many there are. Paused sandboxes hold none of
 * it. This is the server-wide default; an admin can override any part of it
 * for one user (`user_sandbox_allocations`, agent/allocation.ts).
 */
export interface SandboxAllocation {
  memoryMb: number;
  cpus: number;
  maxRunning: number;
}

/** What an admin may set an allocation to, the default and a user's own alike. */
export const ALLOCATION_BOUNDS = {
  memoryMb: { min: 256, max: 1_048_576 },
  cpus: { min: 0.25, max: 256 },
  maxRunning: { min: 1, max: 100 },
} as const;

export interface SandboxSettings {
  mode: SandboxMode;
  engine: SandboxEngine;
  /** Socket path used when `engine` is "custom" (Colima, OrbStack, a remote
   * socket, or a CONTAINER_SOCKET pin). */
  customSocket: string | null;
  /** Give sandbox containers network access. Off by default: everything the
   * model produces runs in there, so an outbound network is an exfiltration
   * path. Host-mode sandboxes always have the host's network regardless. */
  allowNetwork: boolean;
  /**
   * How long a conversation's sandbox may sit unused before it is **stopped**
   * — paused with its filesystem intact, resumed by the next tool call.
   *
   * Generous by default (4h) because stopping is the cheap half of the
   * lifecycle: a stopped container costs disk, not memory or CPU, and the cost
   * of stopping too eagerly is a container start on the user's next message.
   */
  idleStopMs: number;
  /**
   * Whether long-unused sandboxes are eventually **destroyed**.
   *
   * This is the only timer in the system that can delete someone's work, so it
   * is separately switchable: an admin who would rather buy disks than lose a
   * checkout turns it off, and nothing else changes.
   */
  reapEnabled: boolean;
  /** How long a sandbox may go unused before {@link reapEnabled} destroys it. */
  reapAfterMs: number;
  customImages: CustomImagesPolicy;
  /** Each user's default allocation; see {@link SandboxAllocation}. */
  allocation: SandboxAllocation;
}

export interface SandboxSettingsView extends SandboxSettings {
  /** Fields pinned by an environment variable. The GUI shows these as
   * "set by environment" and disables their controls; PATCH rejects them. */
  envOverrides: {
    mode: boolean;
    socket: boolean;
    allowNetwork: boolean;
    idleStop: boolean;
    reapEnabled: boolean;
    reapAfter: boolean;
    customImages: boolean;
    /** `allocation.maxRunning`, pinned by SANDBOX_MAX_PER_USER. */
    maxRunning: boolean;
  };
}

export type SandboxSettingsPatch = Partial<{
  mode: SandboxMode;
  engine: SandboxEngine;
  customSocket: string | null;
  allowNetwork: boolean;
  idleStopMs: number;
  reapEnabled: boolean;
  reapAfterMs: number;
  customImages: CustomImagesPolicy;
  /** Merged over the stored allocation: a patch may name one field. */
  allocation: Partial<SandboxAllocation>;
}>;

/**
 * How many agent/chat runs may hold the inference backend at once.
 *
 * Its own settings group rather than a field on the sandbox one: it is about
 * the model server, not about where tool calls execute, and the two are
 * routinely different machines.
 */
export interface InferenceSettings {
  /**
   * Null means "follow the backend" — ask llama.cpp how many slots it has and
   * assume one when it will not say. A number pins it.
   *
   * Null is the default because the right answer is a property of the backend
   * rather than a preference: it is exactly `--parallel`, and claiming more
   * slots than the backend has restores the prompt-cache thrashing the queue
   * exists to prevent — invisibly, as "everything is slow" rather than as an
   * error.
   */
  maxConcurrentRuns: number | null;
  /**
   * The model the auto-mode permission check runs on (apps/server/src/
   * permissions/check.ts) for people who have not chosen their own. Null
   * means the run's own model. On a single-GPU llama.cpp host, loading
   * another can unload the run's.
   */
  permissionCheckModel: string | null;
  /** That default's thinking level; null means the least the model allows. */
  permissionCheckEffort: ThinkingLevel | null;
  /** How long a permission check may take before the command asks instead. */
  permissionCheckTimeoutMs: number;
}

export interface InferenceSettingsView extends InferenceSettings {
  envOverrides: { maxConcurrentRuns: boolean; permissionCheckTimeoutMs: boolean };
}

export const DEFAULT_PERMISSION_CHECK_TIMEOUT_MS = 90_000;
const PERMISSION_CHECK_TIMEOUT_RANGE = { min: 5_000, max: 600_000 };

/**
 * What happens to a conversation its owner deletes.
 *
 * Off by default, and that default is the honest one: "Delete chat" says the
 * chat is deleted, and on a personal install it is — row, messages and all.
 * Retention exists for a deployment that carries other people's work and has
 * to be able to answer a question about something after the fact, so it is a
 * deliberate, deployment-wide choice by an admin rather than a default nobody
 * was told about. The client reads the resolved window from `/v1/config` and
 * says which of the two it is *before* the delete, in the confirm dialog.
 */
export interface ConversationSettings {
  /** Keep deleted conversations, readable by an admin, instead of erasing them. */
  keepDeleted: boolean;
  /** For how long, when `keepDeleted`. Days rather than ms: unlike the sandbox
   * timers, nothing here needs a sub-day window, and a retention policy is
   * written down in days by whoever has to justify it. */
  keepDeletedDays: number;
}

export interface ConversationSettingsView extends ConversationSettings {
  envOverrides: { keepDeleted: boolean; keepDeletedDays: boolean };
}

/**
 * web_fetch's browser fallback (#281).
 *
 * **Off by default.** Turning it on lets model-chosen pages run script on this
 * host, inside Chromium's own sandbox with every request fetched and checked
 * by the server (browser/intercept.ts). It also needs a browser build, which an
 * admin installs from the same screen. A deployment opts in deliberately.
 */
export interface BrowserSettings {
  enabled: boolean;
  /** How long a conversation's browser may sit unused before it is closed,
   * and its cookies and storage with it. Nothing is kept to resume. */
  idleMs: number;
  /** Browsers running at once, across every conversation on this server. Each
   * is its own Chromium process, so this is the memory dial. */
  maxBrowsers: number;
  /** How long one page may take to load and be read before the fetch gives up
   * and the conversation's browser is closed. */
  actionTimeoutMs: number;
}

export interface BrowserSettingsView extends BrowserSettings {
  envOverrides: { enabled: boolean; idleMs: boolean; maxBrowsers: boolean; actionTimeoutMs: boolean };
}

export const BROWSER_DEFAULTS: BrowserSettings = {
  enabled: false,
  idleMs: 5 * 60_000,
  maxBrowsers: 3,
  actionTimeoutMs: 30_000,
};

const BROWSER_IDLE_RANGE = { min: 60_000, max: 24 * 60 * 60_000 };
const BROWSER_COUNT_RANGE = { min: 1, max: 16 };
const BROWSER_ACTION_RANGE = { min: 5_000, max: 2 * 60_000 };

/**
 * Resolved browser settings: env > persisted > default (off). An unreadable
 * row reads as off: "could not read the switch" must not turn on a feature that
 * runs strangers' pages here.
 */
export function getBrowserSettings(): BrowserSettingsView {
  const enabled = envBool("BROWSER_ENABLED");
  const idleMs = envPositiveInt("BROWSER_IDLE_MS");
  const maxBrowsers = envPositiveInt("BROWSER_MAX");
  const actionTimeoutMs = envPositiveInt("BROWSER_ACTION_TIMEOUT_MS");
  const stored = browserLoadFailed ? {} : persistedBrowser;
  return {
    enabled: enabled ?? (browserLoadFailed ? false : (stored.enabled ?? BROWSER_DEFAULTS.enabled)),
    idleMs: idleMs ?? stored.idleMs ?? BROWSER_DEFAULTS.idleMs,
    maxBrowsers: maxBrowsers ?? stored.maxBrowsers ?? BROWSER_DEFAULTS.maxBrowsers,
    actionTimeoutMs: actionTimeoutMs ?? stored.actionTimeoutMs ?? BROWSER_DEFAULTS.actionTimeoutMs,
    envOverrides: {
      enabled: enabled !== null,
      idleMs: idleMs !== null,
      maxBrowsers: maxBrowsers !== null,
      actionTimeoutMs: actionTimeoutMs !== null,
    },
  };
}

function coerceBrowser(raw: unknown): Partial<BrowserSettings> {
  if (typeof raw !== "object" || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const out: Partial<BrowserSettings> = {};
  const inRange = (v: unknown, r: { min: number; max: number }): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= r.min && v <= r.max;
  if (typeof value.enabled === "boolean") out.enabled = value.enabled;
  if (inRange(value.idleMs, BROWSER_IDLE_RANGE)) out.idleMs = value.idleMs;
  if (inRange(value.maxBrowsers, BROWSER_COUNT_RANGE)) out.maxBrowsers = value.maxBrowsers;
  if (inRange(value.actionTimeoutMs, BROWSER_ACTION_RANGE)) out.actionTimeoutMs = value.actionTimeoutMs;
  return out;
}

/** Validates and persists a browser change. Partial, like the others; turning
 * it off closes every browser, launches still in flight included. */
export async function updateBrowserSettings(input: unknown): Promise<BrowserSettingsView> {
  if (typeof input !== "object" || input === null) throw new SettingsError("body must be an object", "invalid");
  const raw = input as Record<string, unknown>;
  const env = getBrowserSettings().envOverrides;
  const patch: Partial<BrowserSettings> = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new SettingsError("enabled must be a boolean", "invalid");
    if (env.enabled) throw new SettingsError("enabled is pinned by the BROWSER_ENABLED environment variable", "envOverride");
    patch.enabled = raw.enabled;
  }
  if (raw.idleMs !== undefined) patch.idleMs = duration(raw.idleMs, "idleMs", BROWSER_IDLE_RANGE, env.idleMs, "BROWSER_IDLE_MS");
  if (raw.maxBrowsers !== undefined) {
    const n = raw.maxBrowsers;
    if (typeof n !== "number" || !Number.isInteger(n)) throw new SettingsError("maxBrowsers must be an integer", "invalid");
    if (n < BROWSER_COUNT_RANGE.min || n > BROWSER_COUNT_RANGE.max) {
      throw new SettingsError(`maxBrowsers must be between ${String(BROWSER_COUNT_RANGE.min)} and ${String(BROWSER_COUNT_RANGE.max)}`, "invalid");
    }
    if (env.maxBrowsers) throw new SettingsError("maxBrowsers is pinned by the BROWSER_MAX environment variable", "envOverride");
    patch.maxBrowsers = n;
  }
  if (raw.actionTimeoutMs !== undefined) {
    patch.actionTimeoutMs = duration(raw.actionTimeoutMs, "actionTimeoutMs", BROWSER_ACTION_RANGE, env.actionTimeoutMs, "BROWSER_ACTION_TIMEOUT_MS");
  }
  if (Object.keys(patch).length === 0) throw new SettingsError("nothing to update", "invalid");
  const [row] = await db
    .insert(serverSettings)
    .values({ key: BROWSER_KEY, value: patch, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: serverSettings.key,
      set: { value: sql`${serverSettings.value} || excluded.value`, updatedAt: new Date() },
    })
    .returning({ value: serverSettings.value });
  persistedBrowser = coerceBrowser(row.value);
  browserLoadFailed = false;
  if (!getBrowserSettings().enabled) {
    const { closeAllBrowsers } = await import("./browser/manager.ts");
    await closeAllBrowsers();
  }
  return getBrowserSettings();
}

/** Row keys for the settings groups. */
const SANDBOX_KEY = "sandbox";
const INFERENCE_KEY = "inference";
const CONVERSATIONS_KEY = "conversations";
const BROWSER_KEY = "browser";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Accepted range for `idleStopMs` through the API. A minute is the floor
 * because anything shorter would stop a sandbox mid-task on a slow model;
 * a month is the ceiling, which is "effectively never" without giving the
 * field an unbounded value to store. Env pins are not bounded — a harness
 * that wants an immediate stop is the reason they exist. */
const IDLE_STOP_RANGE = { min: 60_000, max: 30 * DAY_MS };
/** Accepted range for `reapAfterMs`: an hour to ten years. */
const REAP_AFTER_RANGE = { min: HOUR_MS, max: 3650 * DAY_MS };

const DEFAULTS: SandboxSettings = {
  mode: "container",
  engine: "auto",
  customSocket: null,
  allowNetwork: false,
  idleStopMs: 4 * HOUR_MS,
  reapEnabled: true,
  reapAfterMs: 30 * DAY_MS,
  customImages: "off",
  // Five sandboxes of Loxaic's own image (512 MB and one CPU each): the same
  // room the count-only cap of five gave before allocations existed, so an
  // upgrade refuses nothing it used to allow.
  allocation: { memoryMb: 2560, cpus: 5, maxRunning: 5 },
};

export class SettingsError extends Error {
  // Assigned in the body rather than as a constructor parameter property:
  // those are erasable-syntax-incompatible, and this repo runs raw TS under
  // Node's strip-only mode in some paths (see the root AGENTS.md).
  readonly code: "invalid" | "envOverride";

  constructor(message: string, code: "invalid" | "envOverride") {
    super(message);
    this.name = "SettingsError";
    this.code = code;
  }
}

let persisted: Partial<SandboxSettings> = {};
let persistedBrowser: Partial<BrowserSettings> = {};
let browserLoadFailed = false;
let persistedInference: Partial<InferenceSettings> = {};
let persistedConversations: Partial<ConversationSettings> = {};
/**
 * True when this server is hosting for other users (the desktop supervisor
 * sets `LOXAIC_HOSTING=1` for Host mode).
 *
 * Read at call time, never at module load, matching every other env reader
 * here — the supervisor builds its child env late.
 */
export function isHosting(): boolean {
  return process.env.LOXAIC_HOSTING === "1";
}

/**
 * Hosting for other users requires **container** sandbox isolation.
 *
 * Host mode (`SANDBOX_MODE=host`) runs model-directed commands directly on
 * the machine with the host's own filesystem and network; `off` disables
 * tools but leaves no isolation story for a future switch. Neither is
 * defensible once someone else's chats execute here, so a hosting server
 * refuses to start rather than serving strangers from an unisolated box.
 *
 * Returns the reason it must not start, or null when it may. Solo installs
 * keep the full off/host/container flexibility — the requirement lands on
 * exactly the deployments that carry other people's work.
 */
export function hostingBlockedReason(): string | null {
  if (!isHosting()) return null;
  // Read through getSandboxSettings() rather than provider.ts's
  // getSandboxMode(): that module imports this one, and this is the same
  // resolved value it would return.
  const { mode } = getSandboxSettings();
  if (mode === "container") return null;
  return (
    `Host mode requires the container sandbox, but SANDBOX_MODE resolves to "${mode}". ` +
    `Hosting runs other users' agent commands on this machine, and neither "host" ` +
    `(no isolation) nor "off" is safe for that. Install Docker or Podman and set the ` +
    `sandbox mode to "container", or run this instance in Solo mode.`
  );
}

/** Set when loadServerSettings() couldn't read the row — see there. */
let loadFailed = false;
/** The same, for the conversation-retention row. Separate because the two fail
 * in opposite directions: an unreadable sandbox row disables execution, an
 * unreadable retention row keeps conversations. Separate *reads*, too — each
 * has its own try — so a failure of one says nothing about the other, and
 * neither flag may stand in for the other. */
let conversationLoadFailed = false;

/**
 * Whether the retention policy is genuinely unknown.
 *
 * A failed read is not enough on its own: `DELETED_CHAT_RETENTION_ENABLED`
 * outranks the row, so a deployment that pins it has told us the decisive
 * fact without the database — the same reason `SANDBOX_MODE` still wins over
 * the sandbox read's fail-closed branch. Only when nothing pins it does an
 * unreadable row leave us guessing, and that is the state everything below
 * answers by keeping.
 */
function retentionUnknown(): boolean {
  if (envBool("DELETED_CHAT_RETENTION_ENABLED") !== null) return false;
  // Deliberately not `|| loadFailed`. The retention row has its own read and
  // its own try in `loadServerSettings`, so a sandbox read that failed while
  // this one succeeded leaves the policy perfectly well known — and treating
  // it as unknown would keep every deleted conversation, and stand the sweep
  // down, over a failure in an unrelated row. A failure broad enough to affect
  // both (a missing table, an unreachable database) sets this flag itself.
  return conversationLoadFailed;
}

// ── Environment reads ─────────────────────────────────────
// All at call time, never cached at module load, so a supervisor can set the
// child's env before the first sandbox use without an import-order trap.

/** `FOO=` in a .env file yields "", which must read as unset, not as a value. */
function envStr(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

let badModeWarned = false;

function envMode(): SandboxMode | null {
  const value = envStr("SANDBOX_MODE");
  if (value === undefined) return null;
  if (value === "host" || value === "off" || value === "container") return value;
  if (!badModeWarned) {
    badModeWarned = true;
    console.warn(`[settings] ignoring unrecognized SANDBOX_MODE="${value}" (expected container|host|off)`);
  }
  return null;
}

function envSocket(): string | null {
  return envStr("CONTAINER_SOCKET") ?? null;
}

function envAllowNetwork(): boolean | null {
  const value = envStr("SANDBOX_ALLOW_NETWORK")?.toLowerCase();
  if (value === undefined) return null;
  return value === "1" || value === "true" || value === "yes";
}

/** SANDBOX_MAX_PER_USER, which predates allocations (#254) and now pins
 * their `maxRunning`. */
function envMaxRunning(): number | null {
  const raw = envStr("SANDBOX_MAX_PER_USER");
  if (raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    warnOnce("SANDBOX_MAX_PER_USER", `[settings] ignoring SANDBOX_MAX_PER_USER="${raw}" (expected a positive whole number)`);
    return null;
  }
  return value;
}

/** Durations are pinned in milliseconds rather than the hours/days the GUI
 * shows, so a test harness can ask for a one-second idle stop — the whole
 * reason these pins exist. Deliberately not range-checked the way the API is:
 * an env pin is the operator speaking directly. */
function envPositiveInt(name: string): number | null {
  const raw = envStr(name);
  if (raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    warnOnce(name, `[settings] ignoring ${name}="${raw}" (expected a positive integer of milliseconds)`);
    return null;
  }
  return value;
}

function isCustomImagesPolicy(value: unknown): value is CustomImagesPolicy {
  return value === "off" || value === "shared" || value === "everyone";
}

function envCustomImages(): CustomImagesPolicy | null {
  const value = envStr("SANDBOX_CUSTOM_IMAGES");
  if (value === undefined) return null;
  if (isCustomImagesPolicy(value)) return value;
  warnOnce("SANDBOX_CUSTOM_IMAGES", `[settings] ignoring SANDBOX_CUSTOM_IMAGES="${value}" (expected off|shared|everyone)`);
  return null;
}

function envReapEnabled(): boolean | null {
  const value = envStr("SANDBOX_REAP_ENABLED")?.toLowerCase();
  if (value === undefined) return null;
  return value === "1" || value === "true" || value === "yes";
}

function envBool(name: string): boolean | null {
  const value = envStr(name)?.toLowerCase();
  if (value === undefined) return null;
  return value === "1" || value === "true" || value === "yes";
}

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

// ── Resolution ────────────────────────────────────────────

export function getSandboxSettings(): SandboxSettingsView {
  const mode = envMode();
  const socket = envSocket();
  const allowNetwork = envAllowNetwork();
  const idleStopMs = envPositiveInt("SANDBOX_IDLE_STOP_MS");
  const reapEnabled = envReapEnabled();
  const reapAfterMs = envPositiveInt("SANDBOX_REAP_AFTER_MS");
  const customImages = envCustomImages();
  const maxRunning = envMaxRunning();

  // Fail *closed* when the settings row couldn't be read: falling through to
  // DEFAULTS.mode ("container") would silently restart agent execution that
  // an admin had deliberately turned off. An explicit env pin still wins —
  // it's authoritative and readable without the database.
  const storedMode = loadFailed ? "off" : (persisted.mode ?? DEFAULTS.mode);

  // CONTAINER_SOCKET pins *which socket*, which is what `engine` +
  // `customSocket` express together — so an env socket surfaces as the
  // "custom" engine and both fields count as overridden by the one variable.
  return {
    mode: mode ?? storedMode,
    engine: socket !== null ? "custom" : (persisted.engine ?? DEFAULTS.engine),
    customSocket: socket ?? persisted.customSocket ?? DEFAULTS.customSocket,
    allowNetwork: allowNetwork ?? persisted.allowNetwork ?? DEFAULTS.allowNetwork,
    idleStopMs: idleStopMs ?? persisted.idleStopMs ?? DEFAULTS.idleStopMs,
    reapEnabled: reapEnabled ?? persisted.reapEnabled ?? DEFAULTS.reapEnabled,
    reapAfterMs: reapAfterMs ?? persisted.reapAfterMs ?? DEFAULTS.reapAfterMs,
    // A failed read resolves to off, like the mode: an unreadable row must
    // not hand out what an admin may have withdrawn.
    customImages: customImages ?? (loadFailed ? "off" : (persisted.customImages ?? DEFAULTS.customImages)),
    allocation: {
      memoryMb: persisted.allocation?.memoryMb ?? DEFAULTS.allocation.memoryMb,
      cpus: persisted.allocation?.cpus ?? DEFAULTS.allocation.cpus,
      maxRunning: maxRunning ?? persisted.allocation?.maxRunning ?? DEFAULTS.allocation.maxRunning,
    },
    envOverrides: {
      mode: mode !== null,
      socket: socket !== null,
      allowNetwork: allowNetwork !== null,
      idleStop: idleStopMs !== null,
      reapEnabled: reapEnabled !== null,
      reapAfter: reapAfterMs !== null,
      customImages: customImages !== null,
      maxRunning: maxRunning !== null,
    },
  };
}

// ── Inference settings ────────────────────────────────────

/**
 * Resolved run-concurrency setting: env pin > persisted > null ("ask the
 * backend"). Sync like the sandbox reads, and for the same reason — the
 * scheduler consults it on every acquire.
 */
export function getInferenceSettings(): InferenceSettingsView {
  const pinned = envPositiveInt("INFERENCE_MAX_CONCURRENT_RUNS");
  const pinnedTimeout = envPositiveInt("PERMISSION_CHECK_TIMEOUT_MS");
  return {
    maxConcurrentRuns: pinned ?? persistedInference.maxConcurrentRuns ?? null,
    permissionCheckModel: persistedInference.permissionCheckModel ?? null,
    permissionCheckEffort: persistedInference.permissionCheckEffort ?? null,
    // An env pin, read at call time, outranks the stored value: it is also
    // how a test asks for a short window without writing deployment-wide
    // settings into a database other suites share.
    permissionCheckTimeoutMs: pinnedTimeout ?? persistedInference.permissionCheckTimeoutMs ?? DEFAULT_PERMISSION_CHECK_TIMEOUT_MS,
    envOverrides: { maxConcurrentRuns: pinned !== null, permissionCheckTimeoutMs: pinnedTimeout !== null },
  };
}

function coerceInference(raw: unknown): Partial<InferenceSettings> {
  if (typeof raw !== "object" || raw === null) return {};
  const row = raw as Record<string, unknown>;
  const out: Partial<InferenceSettings> = {};
  const value = row.maxConcurrentRuns;
  if (value === null) out.maxConcurrentRuns = null;
  else if (typeof value === "number" && Number.isInteger(value) && value > 0) out.maxConcurrentRuns = value;
  if (typeof row.permissionCheckModel === "string" && row.permissionCheckModel.length > 0) {
    out.permissionCheckModel = row.permissionCheckModel;
  }
  if (isThinkingLevel(row.permissionCheckEffort)) out.permissionCheckEffort = row.permissionCheckEffort;
  const timeout = row.permissionCheckTimeoutMs;
  if (
    typeof timeout === "number" &&
    Number.isInteger(timeout) &&
    timeout >= PERMISSION_CHECK_TIMEOUT_RANGE.min &&
    timeout <= PERMISSION_CHECK_TIMEOUT_RANGE.max
  ) {
    out.permissionCheckTimeoutMs = timeout;
  }
  return out;
}

/** Accepted range. The ceiling is not a resource limit — it is a sanity bound
 * on a field whose whole point is to match a backend's slot count, and no
 * local backend has dozens. */
const MAX_CONCURRENT_RANGE = { min: 1, max: 64 };

export async function updateInferenceSettings(input: unknown): Promise<InferenceSettingsView> {
  if (typeof input !== "object" || input === null) {
    throw new SettingsError("body must be an object", "invalid");
  }
  const body = input as Record<string, unknown>;
  const raw = body.maxConcurrentRuns;
  const checkModel = body.permissionCheckModel;
  const checkEffort = body.permissionCheckEffort;
  const checkTimeout = body.permissionCheckTimeoutMs;
  if (raw === undefined && checkModel === undefined && checkEffort === undefined && checkTimeout === undefined) {
    throw new SettingsError("nothing to update", "invalid");
  }
  if (raw !== undefined && getInferenceSettings().envOverrides.maxConcurrentRuns) {
    throw new SettingsError(
      "maxConcurrentRuns is pinned by the INFERENCE_MAX_CONCURRENT_RUNS environment variable",
      "envOverride",
    );
  }
  if (checkTimeout !== undefined && getInferenceSettings().envOverrides.permissionCheckTimeoutMs) {
    throw new SettingsError(
      "permissionCheckTimeoutMs is pinned by the PERMISSION_CHECK_TIMEOUT_MS environment variable",
      "envOverride",
    );
  }
  if (checkModel !== undefined && checkModel !== null && (typeof checkModel !== "string" || checkModel.trim() === "")) {
    throw new SettingsError("permissionCheckModel must be a model reference or null", "invalid");
  }
  if (checkEffort !== undefined && checkEffort !== null && !isThinkingLevel(checkEffort)) {
    throw new SettingsError(`permissionCheckEffort must be one of ${THINKING_LEVELS.join(", ")}, or null`, "invalid");
  }
  if (
    checkTimeout !== undefined &&
    (typeof checkTimeout !== "number" ||
      !Number.isInteger(checkTimeout) ||
      checkTimeout < PERMISSION_CHECK_TIMEOUT_RANGE.min ||
      checkTimeout > PERMISSION_CHECK_TIMEOUT_RANGE.max)
  ) {
    throw new SettingsError(
      `permissionCheckTimeoutMs must be an integer between ${String(PERMISSION_CHECK_TIMEOUT_RANGE.min)} and ${String(PERMISSION_CHECK_TIMEOUT_RANGE.max)}`,
      "invalid",
    );
  }
  // null is a real value here, not an absent one: it is how an admin says
  // "go back to following the backend".
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "number" || !Number.isInteger(raw)) {
      throw new SettingsError("maxConcurrentRuns must be an integer or null", "invalid");
    }
    if (raw < MAX_CONCURRENT_RANGE.min || raw > MAX_CONCURRENT_RANGE.max) {
      throw new SettingsError(
        `maxConcurrentRuns must be between ${String(MAX_CONCURRENT_RANGE.min)} and ${String(MAX_CONCURRENT_RANGE.max)}`,
        "invalid",
      );
    }
  }

  // A partial update: fields left out keep what is stored. Merged into the
  // row as stored, in the one statement, never onto this process's copy: that
  // copy is `{}` after a failed boot read, and writing it back would erase
  // every field the PATCH did not name. One statement also keeps two admins
  // saving different fields at once from undoing each other.
  const patch: Partial<InferenceSettings> = {
    ...(raw !== undefined ? { maxConcurrentRuns: raw } : {}),
    ...(checkModel !== undefined ? { permissionCheckModel: checkModel === null ? null : checkModel.trim() } : {}),
    ...(checkEffort !== undefined ? { permissionCheckEffort: checkEffort } : {}),
    ...(checkTimeout !== undefined ? { permissionCheckTimeoutMs: checkTimeout } : {}),
  };
  const [row] = await db
    .insert(serverSettings)
    .values({ key: INFERENCE_KEY, value: patch, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: serverSettings.key,
      set: { value: sql`${serverSettings.value} || excluded.value`, updatedAt: new Date() },
    })
    .returning({ value: serverSettings.value });
  persistedInference = coerceInference(row.value);
  return getInferenceSettings();
}

// ── Conversation retention ────────────────────────────────

const CONVERSATION_DEFAULTS: ConversationSettings = { keepDeleted: false, keepDeletedDays: 30 };

/** A day to ten years, matching the sandbox reaper's outer bound. Zero is not
 * "keep nothing" — that is what turning it off means — and a window shorter
 * than a day is indistinguishable from off for anyone who has to notice a
 * deletion happened before they can look at it. */
const KEEP_DELETED_DAYS_RANGE = { min: 1, max: 3650 };

/**
 * Resolved retention policy: env pin > persisted > default (off, 30 days).
 *
 * Sync against the same boot cache as the others, because the delete route
 * consults it inline while deciding what "delete" means for that request.
 *
 * A failed settings read resolves `keepDeleted` to **true** — the opposite
 * fail-closed direction from the sandbox mode above, deliberately. There, an
 * unreadable row must not re-enable execution an admin disabled. Here the
 * irreversible outcome is the *permissive* one: erasing a conversation because
 * we could not read whether this deployment keeps them is not recoverable,
 * while keeping one costs disk and an admin's later click. The sweep skips
 * entirely in that state too (see `conversations/reaper.ts`), so nothing
 * retained by a blip is erased by a policy we cannot read either.
 */
export function getConversationSettings(): ConversationSettingsView {
  const keepDeleted = envBool("DELETED_CHAT_RETENTION_ENABLED");
  const keepDeletedDays = envPositiveInt("DELETED_CHAT_RETENTION_DAYS");
  const storedKeep = retentionUnknown()
    ? true
    : (persistedConversations.keepDeleted ?? CONVERSATION_DEFAULTS.keepDeleted);
  return {
    keepDeleted: keepDeleted ?? storedKeep,
    keepDeletedDays:
      keepDeletedDays ?? persistedConversations.keepDeletedDays ?? CONVERSATION_DEFAULTS.keepDeletedDays,
    envOverrides: { keepDeleted: keepDeleted !== null, keepDeletedDays: keepDeletedDays !== null },
  };
}

/**
 * When a conversation deleted at `deletedAt` will be erased, or null when
 * nothing will erase it — because an admin put it on hold, or because the
 * window is unreadable.
 *
 * Derived on read, never stored, for the same reason `sandboxReapAt` is: an
 * admin moving 30 days to 7 must move every retained conversation with it, and
 * a stored date would leave the admin screen advertising a date the sweep will
 * not honour. Retention being *off* does not make this null — it makes it now:
 * everything not held is erased at the next sweep, which is what the settings
 * card warns before the switch is flipped.
 */
export function conversationPurgeAt(deletedAt: Date, held: boolean): Date | null {
  if (held) return null;
  if (retentionUnknown()) return null;
  const { keepDeleted, keepDeletedDays } = getConversationSettings();
  if (!keepDeleted) return new Date(deletedAt.getTime());
  return new Date(deletedAt.getTime() + keepDeletedDays * DAY_MS);
}

function coerceConversations(raw: unknown): Partial<ConversationSettings> {
  if (typeof raw !== "object" || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const out: Partial<ConversationSettings> = {};
  if (typeof value.keepDeleted === "boolean") out.keepDeleted = value.keepDeleted;
  if (
    typeof value.keepDeletedDays === "number" &&
    Number.isInteger(value.keepDeletedDays) &&
    value.keepDeletedDays > 0
  ) {
    out.keepDeletedDays = value.keepDeletedDays;
  }
  return out;
}

/**
 * Validates and persists a retention change. Partial, like `PATCH /v1/prefs`:
 * a client that only flips the switch must not have to send the window back,
 * or one holding a stale copy silently reverts the other field.
 */
export async function updateConversationSettings(input: unknown): Promise<ConversationSettingsView> {
  if (typeof input !== "object" || input === null) {
    throw new SettingsError("body must be an object", "invalid");
  }
  const raw = input as Record<string, unknown>;
  const env = getConversationSettings().envOverrides;
  const patch: Partial<ConversationSettings> = {};

  if (raw.keepDeleted !== undefined) {
    if (typeof raw.keepDeleted !== "boolean") {
      throw new SettingsError("keepDeleted must be a boolean", "invalid");
    }
    if (env.keepDeleted) {
      throw new SettingsError(
        "keepDeleted is pinned by the DELETED_CHAT_RETENTION_ENABLED environment variable",
        "envOverride",
      );
    }
    patch.keepDeleted = raw.keepDeleted;
  }

  if (raw.keepDeletedDays !== undefined) {
    if (typeof raw.keepDeletedDays !== "number" || !Number.isInteger(raw.keepDeletedDays)) {
      throw new SettingsError("keepDeletedDays must be an integer number of days", "invalid");
    }
    if (raw.keepDeletedDays < KEEP_DELETED_DAYS_RANGE.min || raw.keepDeletedDays > KEEP_DELETED_DAYS_RANGE.max) {
      throw new SettingsError(
        `keepDeletedDays must be between ${String(KEEP_DELETED_DAYS_RANGE.min)} and ${String(KEEP_DELETED_DAYS_RANGE.max)}`,
        "invalid",
      );
    }
    if (env.keepDeletedDays) {
      throw new SettingsError(
        "keepDeletedDays is pinned by the DELETED_CHAT_RETENTION_DAYS environment variable",
        "envOverride",
      );
    }
    patch.keepDeletedDays = raw.keepDeletedDays;
  }

  if (Object.keys(patch).length === 0) throw new SettingsError("nothing to update", "invalid");

  const next: ConversationSettings = { ...CONVERSATION_DEFAULTS, ...persistedConversations, ...patch };
  await db
    .insert(serverSettings)
    .values({ key: CONVERSATIONS_KEY, value: next, updatedAt: new Date() })
    .onConflictDoUpdate({ target: serverSettings.key, set: { value: next, updatedAt: new Date() } });
  persistedConversations = next;
  // A successful write proves the database is reachable and that this row is
  // exactly what we just put in it, so whatever made the boot read fail no
  // longer applies. Without this the flag outlives the failure for the life of
  // the process: `retentionUnknown()` stays true, `getConversationSettings()`
  // pins `keepDeleted` to true whatever an admin writes, and the sweep stands
  // down — so turning retention *off* returns 200, the switch snaps back, and
  // the deployment silently keeps every deleted conversation until a restart.
  conversationLoadFailed = false;
  return getConversationSettings();
}

/**
 * The retention terms, as a conversation's owner needs to read them.
 *
 * A single accessor rather than three call sites reaching into settings,
 * because these three numbers only mean anything together: "paused after 4h,
 * deleted after 30 days unused" is the sentence a user has to be shown before
 * they start putting work somewhere.
 */
export interface SandboxRetention {
  idleStopMs: number;
  reapEnabled: boolean;
  reapAfterMs: number;
}

export function getSandboxRetention(): SandboxRetention {
  const { idleStopMs, reapEnabled, reapAfterMs } = getSandboxSettings();
  return { idleStopMs, reapEnabled, reapAfterMs };
}

/**
 * When a sandbox last used at `lastUsedAt` would be destroyed, or null when
 * reaping is off.
 *
 * Derived on read, never stored. A stored date would be a promise the settings
 * screen can silently break: an admin moving the policy from 30 days to 7
 * would leave every existing row still advertising the old date, and the row
 * the user was shown would not be the one the reaper acts on.
 */
export function sandboxReapAt(lastUsedAt: Date): Date | null {
  const { reapEnabled, reapAfterMs } = getSandboxRetention();
  if (!reapEnabled) return null;
  return new Date(lastUsedAt.getTime() + reapAfterMs);
}

// ── Load / persist ────────────────────────────────────────

function coerce(raw: unknown): Partial<SandboxSettings> {
  if (typeof raw !== "object" || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const out: Partial<SandboxSettings> = {};
  if (value.mode === "container" || value.mode === "host" || value.mode === "off") out.mode = value.mode;
  if (value.engine === "auto" || value.engine === "docker" || value.engine === "podman" || value.engine === "custom") {
    out.engine = value.engine;
  }
  if (typeof value.customSocket === "string") out.customSocket = value.customSocket;
  if (typeof value.allowNetwork === "boolean") out.allowNetwork = value.allowNetwork;
  if (typeof value.idleStopMs === "number" && Number.isFinite(value.idleStopMs) && value.idleStopMs > 0) {
    out.idleStopMs = value.idleStopMs;
  }
  if (typeof value.reapEnabled === "boolean") out.reapEnabled = value.reapEnabled;
  if (typeof value.reapAfterMs === "number" && Number.isFinite(value.reapAfterMs) && value.reapAfterMs > 0) {
    out.reapAfterMs = value.reapAfterMs;
  }
  if (isCustomImagesPolicy(value.customImages)) out.customImages = value.customImages;
  // Field by field, each re-checked against the bounds: a stored value the API
  // would refuse falls back to the default rather than reaching the cap.
  if (typeof value.allocation === "object" && value.allocation !== null) {
    const stored = value.allocation as Record<string, unknown>;
    const allocation: Partial<SandboxAllocation> = {};
    for (const key of ["memoryMb", "cpus", "maxRunning"] as const) {
      if (allocationFieldError(key, stored[key]) === null) allocation[key] = stored[key] as number;
    }
    out.allocation = { ...DEFAULTS.allocation, ...allocation };
  }
  return out;
}

/** A refused allocation patch; `pinned` when the environment sets the field. */
export class AllocationPatchError extends Error {
  readonly pinned: boolean;
  constructor(message: string, pinned = false) {
    super(message);
    this.name = "AllocationPatchError";
    this.pinned = pinned;
  }
}

/**
 * Reads an allocation patch off the wire: the server-wide default's
 * (`allowNull: false`) and one user's override (`allowNull: true`, where null
 * puts a part back on the default). The one place either is validated, so the
 * two can never accept different things.
 */
export function parseAllocationPatch(
  input: unknown,
  opts: { allowNull: boolean },
): Partial<Record<keyof SandboxAllocation, number | null>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AllocationPatchError("allocation must be an object");
  }
  const given = input as Record<string, unknown>;
  const patch: Partial<Record<keyof SandboxAllocation, number | null>> = {};
  for (const key of Object.keys(given)) {
    if (key !== "memoryMb" && key !== "cpus" && key !== "maxRunning") {
      throw new AllocationPatchError(`allocation has no field "${key}"`);
    }
    const value = given[key];
    if (value === null && opts.allowNull) {
      patch[key] = null;
      continue;
    }
    const problem = allocationFieldError(key, value);
    if (problem) throw new AllocationPatchError(problem);
    if (key === "maxRunning" && getSandboxSettings().envOverrides.maxRunning) {
      throw new AllocationPatchError("maxRunning is pinned by the SANDBOX_MAX_PER_USER environment variable", true);
    }
    patch[key] = value as number;
  }
  return patch;
}

/**
 * Why `value` is not an acceptable allocation field, or null when it is.
 * Shared by the default here and a user's override (agent/allocation.ts), so
 * the two can never accept different things. Memory and the count are whole
 * numbers; CPUs may be fractional, like a shared image's limit.
 */
export function allocationFieldError(field: keyof SandboxAllocation, value: unknown): string | null {
  const bounds = ALLOCATION_BOUNDS[field];
  const whole = field !== "cpus";
  if (typeof value !== "number" || !Number.isFinite(value) || (whole && !Number.isInteger(value))) {
    return `${field} must be ${whole ? "a whole number" : "a number"}`;
  }
  if (value < bounds.min || value > bounds.max) {
    return `${field} must be between ${String(bounds.min)} and ${String(bounds.max)}`;
  }
  return null;
}

/**
 * Loads persisted settings into the in-memory cache. Called once at boot,
 * after migrations.
 *
 * A read failure is non-fatal to boot but is NOT treated as "no settings":
 * that distinction matters because migrations only warn in non-strict mode,
 * so a missing `server_settings` table reaches exactly this path — and
 * quietly resolving to the permissive default would re-enable sandboxes an
 * admin had disabled. `getSandboxSettings()` resolves mode to "off" while
 * this flag is set.
 */
export async function loadServerSettings(): Promise<void> {
  try {
    const row = await db.query.serverSettings.findFirst({ where: eq(serverSettings.key, SANDBOX_KEY) });
    persisted = coerce(row?.value);
    loadFailed = false;
    warnOnRetentionPair();
  } catch (err) {
    persisted = {};
    loadFailed = true;
    console.error(
      "[settings] could not read server_settings — agent sandboxes are disabled until this is fixed: " +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  // Read in the same pass, but not the same `try`. A failure here is
  // deliberately *not* fail-closed the way the sandbox read is: unreadable
  // settings leave run concurrency null, which means "ask the backend", which
  // is what a fresh install gets anyway. There is nothing here to disable —
  // and in particular it must not disable sandboxes, whose row has already
  // been read by this point. Sharing the sandbox read's `catch` did exactly
  // that: a blip on this second query forced sandbox mode to "off" until the
  // next restart.
  try {
    const inferenceRow = await db.query.serverSettings.findFirst({
      where: eq(serverSettings.key, INFERENCE_KEY),
    });
    persistedInference = coerceInference(inferenceRow?.value);
  } catch (err) {
    persistedInference = {};
    console.error(
      "[settings] could not read inference settings — run concurrency falls back to the backend probe: " +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  // Its own try for the same reason the inference read has one: a blip here
  // must not disable sandboxes. Note the `loadFailed` flag the sandbox read
  // sets is what makes retention resolve *on* and the sweep stand down — this
  // catch only clears the cached row, it does not claim the read succeeded.
  try {
    const conversationRow = await db.query.serverSettings.findFirst({
      where: eq(serverSettings.key, CONVERSATIONS_KEY),
    });
    persistedConversations = coerceConversations(conversationRow?.value);
  } catch (err) {
    persistedConversations = {};
    console.error(
      "[settings] could not read conversation settings — deleted conversations are kept until this is fixed: " +
        (err instanceof Error ? err.message : String(err)),
    );
    // Its own flag, not the sandbox read's: that one disables execution, which
    // this failure is no reason to do (the comment above the inference read
    // is about exactly that coupling). All this says is "we do not know the
    // retention policy", which resolves to keep-and-do-not-sweep.
    conversationLoadFailed = true;
  }
  // Its own try for the same reason: a blip here must not disable sandboxes, and
  // must not read as "browsing is off" to an admin who turned it on. The
  // fail-closed direction is the same as the sandbox's (off), because browsing is
  // the feature whose container renders hostile pages — but the flag is separate
  // so a read failure here says nothing about execution or retention.
  try {
    const browserRow = await db.query.serverSettings.findFirst({
      where: eq(serverSettings.key, BROWSER_KEY),
    });
    persistedBrowser = coerceBrowser(browserRow?.value);
  } catch (err) {
    persistedBrowser = {};
    browserLoadFailed = true;
    console.error(
      "[settings] could not read browsing settings — browsing stays off until this is fixed: " +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  // Has its own try inside, and fails toward the defaults — see there.
  await loadLocalModelsSettings();
}

/** The one place an env-pinned `SANDBOX_REAP_AFTER_MS <= SANDBOX_IDLE_STOP_MS`
 * is reported: the API refuses to write either field while pinned, so a
 * warning at load is the only message an operator can act on. The reaper
 * still runs — deleting sooner than pausing is wrong, not fatal. */
function warnOnRetentionPair(): void {
  const s = getSandboxSettings();
  if (s.reapAfterMs <= s.idleStopMs) {
    console.warn(
      `[settings] SANDBOX_REAP_AFTER_MS (${String(s.reapAfterMs)}) is not longer than SANDBOX_IDLE_STOP_MS ` +
        `(${String(s.idleStopMs)}) — sandboxes may be deleted before they are paused`,
    );
  }
}

/** Why sandboxes report unavailable when mode is "off". Names the actual
 * source: telling an admin who disabled them through the API to go check an
 * environment variable that isn't set would send them the wrong way. */
export function sandboxDisabledReason(): string {
  if (envMode() !== null) return "sandboxes are disabled by the SANDBOX_MODE environment variable";
  if (loadFailed) return "server settings could not be read — sandboxes are disabled until the database is reachable";
  return "sandboxes are disabled in server settings";
}

/** Shared narrowing for the two duration fields: same shape of error, same
 * env-pin refusal, and a range check so the GUI cannot store a value the
 * reapers would treat as pathological. Rejects rather than clamping — a
 * client that asked for a two-second idle stop should be told it did not get
 * one. */
function duration(
  raw: unknown,
  field: string,
  range: { min: number; max: number },
  pinned: boolean,
  envName: string,
): number {
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new SettingsError(`${field} must be an integer number of milliseconds`, "invalid");
  }
  if (raw < range.min || raw > range.max) {
    throw new SettingsError(
      `${field} must be between ${String(range.min)} and ${String(range.max)} ms`,
      "invalid",
    );
  }
  if (pinned) throw new SettingsError(`${field} is pinned by the ${envName} environment variable`, "envOverride");
  return raw;
}

/** Narrows untrusted JSON (straight off the wire) into a patch we're willing
 * to persist, rejecting both malformed values and any field this deployment
 * pins through the environment. */
function validate(input: unknown): SandboxSettingsPatch {
  if (typeof input !== "object" || input === null) {
    throw new SettingsError("body must be an object", "invalid");
  }
  const raw = input as Record<string, unknown>;
  const env = getSandboxSettings().envOverrides;
  const patch: SandboxSettingsPatch = {};

  if (raw.mode !== undefined) {
    if (raw.mode !== "container" && raw.mode !== "host" && raw.mode !== "off") {
      throw new SettingsError("mode must be one of container, host, off", "invalid");
    }
    if (env.mode) throw new SettingsError("mode is pinned by the SANDBOX_MODE environment variable", "envOverride");
    // The hosting invariant has two paths that can change the mode — boot and
    // this write — and hostingBlockedReason() guards only the first. Without
    // this, an admin on a live Host could switch to "host" and run every other
    // user's commands unisolated on the machine immediately, or to "off" and
    // brick the next boot. Same shape as the envOverride refusal: the field is
    // pinned, here by what this instance is rather than by its environment.
    if (isHosting() && raw.mode !== "container") {
      throw new SettingsError(
        `this instance hosts for other users, so only the container sandbox is permitted (got "${raw.mode}")`,
        "invalid",
      );
    }
    patch.mode = raw.mode;
  }

  if (raw.engine !== undefined) {
    if (raw.engine !== "auto" && raw.engine !== "docker" && raw.engine !== "podman" && raw.engine !== "custom") {
      throw new SettingsError("engine must be one of auto, docker, podman, custom", "invalid");
    }
    if (env.socket) {
      throw new SettingsError("engine is pinned by the CONTAINER_SOCKET environment variable", "envOverride");
    }
    patch.engine = raw.engine;
  }

  if (raw.customSocket !== undefined) {
    if (raw.customSocket !== null && typeof raw.customSocket !== "string") {
      throw new SettingsError("customSocket must be a string or null", "invalid");
    }
    if (env.socket) {
      throw new SettingsError("customSocket is pinned by the CONTAINER_SOCKET environment variable", "envOverride");
    }
    patch.customSocket = raw.customSocket;
  }

  if (raw.allowNetwork !== undefined) {
    if (typeof raw.allowNetwork !== "boolean") {
      throw new SettingsError("allowNetwork must be a boolean", "invalid");
    }
    if (env.allowNetwork) {
      throw new SettingsError("allowNetwork is pinned by the SANDBOX_ALLOW_NETWORK environment variable", "envOverride");
    }
    patch.allowNetwork = raw.allowNetwork;
  }

  if (raw.idleStopMs !== undefined) {
    patch.idleStopMs = duration(raw.idleStopMs, "idleStopMs", IDLE_STOP_RANGE, env.idleStop, "SANDBOX_IDLE_STOP_MS");
  }

  if (raw.reapEnabled !== undefined) {
    if (typeof raw.reapEnabled !== "boolean") {
      throw new SettingsError("reapEnabled must be a boolean", "invalid");
    }
    if (env.reapEnabled) {
      throw new SettingsError("reapEnabled is pinned by the SANDBOX_REAP_ENABLED environment variable", "envOverride");
    }
    patch.reapEnabled = raw.reapEnabled;
  }

  if (raw.customImages !== undefined) {
    if (!isCustomImagesPolicy(raw.customImages)) {
      throw new SettingsError("customImages must be one of off, shared, everyone", "invalid");
    }
    if (env.customImages) {
      throw new SettingsError("customImages is pinned by the SANDBOX_CUSTOM_IMAGES environment variable", "envOverride");
    }
    patch.customImages = raw.customImages;
  }

  if (raw.allocation !== undefined) {
    try {
      // No nulls in the default: every part of it has to be a number.
      patch.allocation = parseAllocationPatch(raw.allocation, { allowNull: false }) as Partial<SandboxAllocation>;
    } catch (err) {
      if (err instanceof AllocationPatchError) throw new SettingsError(err.message, err.pinned ? "envOverride" : "invalid");
      throw err;
    }
  }

  if (raw.reapAfterMs !== undefined) {
    patch.reapAfterMs = duration(raw.reapAfterMs, "reapAfterMs", REAP_AFTER_RANGE, env.reapAfter, "SANDBOX_REAP_AFTER_MS");
  }

  // Destroying a sandbox sooner than it is paused would mean deleting one that
  // is still in active use — the two timers would be racing over the same
  // sandbox. Checked against the *resolved* pair, not just the patch, so
  // lowering one to below the other's existing value is caught too.
  //
  // Only when the patch touches one of the two, though. An inconsistent pair
  // pinned by the environment cannot be fixed through this API (both fields
  // 409), and checking it on every write would then reject unrelated ones —
  // including `{ mode: "off" }`, the one call an admin makes to stop
  // execution while sorting the misconfiguration out. That pair is reported
  // at load time instead (loadServerSettings).
  const resolved = getSandboxSettings();
  if (patch.idleStopMs !== undefined || patch.reapAfterMs !== undefined) {
    const idleStop = patch.idleStopMs ?? resolved.idleStopMs;
    const reapAfter = patch.reapAfterMs ?? resolved.reapAfterMs;
    if (reapAfter <= idleStop) {
      throw new SettingsError(
        "reapAfterMs must be longer than idleStopMs — sandboxes are paused before they are ever deleted",
        "invalid",
      );
    }
  }

  // "custom" without a socket would silently fall back to auto-discovery,
  // which is not what picking Custom in the GUI means.
  const engine = patch.engine ?? resolved.engine;
  const socket = patch.customSocket !== undefined ? patch.customSocket : resolved.customSocket;
  if (engine === "custom" && !socket) {
    throw new SettingsError("customSocket is required when engine is custom", "invalid");
  }

  return patch;
}

/**
 * Validates, persists, and applies a sandbox settings change.
 *
 * "Applies" matters: the container provider caches the engine connection it
 * discovered and only rediscovers when a ping *fails*, so switching Docker →
 * Podman while Docker is still running would otherwise keep using Docker
 * forever. Live sandboxes are stopped too, since neither the engine nor a
 * container's network mode can be changed under a running container.
 */
export async function updateSandboxSettings(input: unknown): Promise<SandboxSettingsView> {
  // Serialized within this process: the write merges in the database, but
  // the before/after comparison that decides what to apply, and validate()'s
  // checks against the current settings, read the cache.
  const run = writeChain.catch(() => undefined).then(() => performUpdate(input));
  writeChain = run.catch(() => undefined);
  return run;
}

let writeChain: Promise<unknown> = Promise.resolve();

async function performUpdate(input: unknown): Promise<SandboxSettingsView> {
  const patch = validate(input);

  const before = getSandboxSettings();
  // Merged in the database, never onto the cache: another replica's (or a
  // stale cache's) fields survive. `allocation` is merged one level down too,
  // so saving its memory keeps a CPU count stored since this process read it.
  const { allocation, ...flat } = patch;
  const merged = allocation
    ? sql`${serverSettings.value} || excluded.value || jsonb_build_object('allocation', coalesce(${serverSettings.value} -> 'allocation', '{}'::jsonb) || (excluded.value -> 'allocation'))`
    : sql`${serverSettings.value} || excluded.value`;
  const [row] = await db
    .insert(serverSettings)
    .values({ key: SANDBOX_KEY, value: allocation ? { ...flat, allocation } : flat, updatedAt: new Date() })
    .onConflictDoUpdate({ target: serverSettings.key, set: { value: merged, updatedAt: new Date() } })
    .returning({ value: serverSettings.value });
  persisted = coerce(row.value);
  // Same reasoning as the conversation write: the row we just wrote is now
  // known, so the boot read's failure no longer applies. Fails closed rather
  // than open while set (mode resolves to "off"), but an admin re-enabling
  // sandboxes after a transient failure would otherwise get a 200 and a
  // control that stays off until the process restarts.
  loadFailed = false;

  const after = getSandboxSettings();
  const changed =
    before.mode !== after.mode ||
    before.engine !== after.engine ||
    before.customSocket !== after.customSocket ||
    before.allowNetwork !== after.allowNetwork;
  if (changed && applyEnabled) await applySandboxSettings(before, after);
  return after;
}

/**
 * Which sandbox kinds a change actually invalidates.
 *
 * Deliberately narrow. Stopping a sandbox no longer destroys it, so the stakes
 * are lower than they were — but sweeping a kind the change cannot affect
 * still interrupts other users mid-task and costs them a container start, and
 * the engine, socket, and network toggle are all container-only concerns.
 */
function invalidatedKinds(before: SandboxSettingsView, after: SandboxSettingsView): SandboxKind[] {
  const kinds = new Set<SandboxKind>();
  // The engine a container lives in, and the NetworkMode fixed at its
  // creation — neither can change under a running container.
  if (
    before.engine !== after.engine ||
    before.customSocket !== after.customSocket ||
    before.allowNetwork !== after.allowNetwork
  ) {
    kinds.add("container");
  }
  // Switching away from a mode retires that mode's sandboxes — turning host
  // mode off has to actually stop host sandboxes, that being the whole point.
  if (before.mode !== after.mode && before.mode !== "off") kinds.add(before.mode);
  return [...kinds];
}

/** Imported dynamically to keep this module free of a static cycle with the
 * sandbox layer (provider.ts imports this file for getSandboxMode()), the
 * same approach provider.ts already uses to reach its providers. */
async function applySandboxSettings(
  before: SandboxSettingsView,
  after: SandboxSettingsView,
): Promise<void> {
  // Order matters, and it is the opposite of the intuitive one. Stopping a
  // container sandbox means attaching to it *through the engine that created
  // it*; resetting the cache first sends those attach calls to the NEW
  // engine, which has never heard of those containers. The stop 404s (and is
  // swallowed), the row is still marked stopped, and the old container keeps
  // running with nothing left that can find it — the boot-time orphan sweep
  // only lists containers on the currently-configured engine. So: stop while
  // the old engine is still cached, then reset.
  const { stopAllSandboxes } = await import("./agent/sandbox-manager.ts");
  // The extraction pool (files/extract.ts) is a *second*, independent set of
  // live sandboxes that stopAllSandboxes knows nothing about — it only walks
  // the conversation ones. Left out, an engine change strands pooled
  // containers on the old engine where the boot sweep can never find them
  // (it lists only the configured engine's), a host→container switch leaks
  // per-user directories holding uploaded documents, and a switch to "off"
  // leaves extraction quietly working against a still-live sandbox. It has no
  // per-kind bookkeeping, so any invalidation stops all of it.
  const { stopAllExtractionSandboxes } = await import("./files/extract.ts");
  const kinds = invalidatedKinds(before, after);
  if (kinds.length > 0) await stopAllExtractionSandboxes().catch(() => 0);
  for (const kind of kinds) {
    await stopAllSandboxes(kind).catch(() => 0);
  }
  const { resetEngineCache } = await import("./sandbox/container-provider.ts");
  resetEngineCache();
}

/** Whether the retention policy is unknown, and so whether the sweep may run
 * at all. Exported for `conversations/reaper.ts`, which must not erase
 * anything on a policy it could not read — including the "off means purge
 * everything" branch, which is the destructive one. */
export function conversationRetentionUnknown(): boolean {
  return retentionUnknown();
}

/** Test seam: drops the in-memory cache so a suite can assert the
 * env-and-defaults path without a database. */
export function resetServerSettingsCache(): void {
  persisted = {};
  persistedInference = {};
  persistedConversations = {};
  persistedBrowser = {};
  loadFailed = false;
  conversationLoadFailed = false;
  browserLoadFailed = false;
  __resetLocalModelsSettingsForTest();
}

/** Test seam: simulates a failed settings read, for asserting the
 * fail-closed behaviour without breaking the database. */
export function __setLoadFailedForTest(value: boolean): void {
  loadFailed = value;
}

/** Test seam: simulates an unreadable retention row specifically — the state
 * where sandboxes keep working but deletes must not erase anything. */
export function __setConversationLoadFailedForTest(value: boolean): void {
  conversationLoadFailed = value;
}

let applyEnabled = true;

/**
 * Test seam: suppresses the live-sandbox teardown a settings change performs.
 *
 * That teardown is global by nature — it stops every running sandbox of the
 * affected kind — and these suites share one Postgres and one container
 * engine with suites running in parallel, so a persistence test that changes
 * a value would otherwise stop the MCP e2e suite's live container mid-run.
 * Only persistence-focused tests should use this; anything asserting the
 * apply behaviour itself must leave it on.
 */
export function __setSandboxApplyForTest(value: boolean): void {
  applyEnabled = value;
}
