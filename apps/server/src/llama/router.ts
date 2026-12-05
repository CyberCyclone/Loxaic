import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { DEFAULT_PROVIDER_ID } from "@loxaic/types";
import { listServableModels } from "./catalog.ts";
import { extraOptionLines, parseHelp, type ExtraOption, type OptionList } from "./extra-options.ts";
import {
  defaultDevices,
  detectHardware,
  parseDeviceList,
  resolveFlavour,
  type BuildFlavour,
  type HardwareGuess,
  type RuntimeDevice,
} from "./hardware.ts";
import { presetPath, routerLogPath, slotSaveDir } from "./paths.ts";
import { foldPlacementLine, newPlacementTracker, type RawPlacement } from "./placement.ts";
import { carriesPrompt, lineSplitter, openRouterLog, type RouterLog } from "./router-log.ts";
import { activeStageIndex } from "./context-stages.ts";
import { cacheIdentity, type ReloadReason } from "./slot-cache.ts";
import { lostDevice } from "./device-lost.ts";
import { gpuJobLimit, gpuJobLimitView, refreshGpuJobLimit, type GpuJobLimitView } from "./gpu-job-limit.ts";
import {
  modelIdFromRouterName,
  renderPreset,
  routerModelName,
  sectionsById,
  writePreset,
  type PresetGlobals,
} from "./preset.ts";
import {
  anyRuntimeInstalled,
  binOverride,
  pruneRuntimes,
  recordRuntimeVersion,
  RUNTIME_MANIFEST,
  type InstalledRuntime,
  type InstallProgress,
} from "./runtime.ts";
import {
  customFlavour,
  findCustomBuild,
  installedForSelection,
  installSelection,
  olderTag,
  versionDownloads,
  type VersionDownload,
} from "./runtime-versions.ts";
import {
  getLlamaMode,
  getLocalModelsSettings,
  getRouterExtraOptions,
  getRuntimeSelection,
  type LlamaBackend,
  type LlamaMode,
  type RuntimeSelection,
} from "./settings.ts";

/**
 * The llama.cpp router the built-in provider talks to.
 *
 * In `managed` mode this module owns a `llama-server` process in router mode:
 * one parent that spawns a child per loaded model, picks it by the request's
 * `model` field, and loads and unloads on demand. It is started with the
 * preset file (preset.ts) and a random API key, bound to loopback, with an
 * environment built from scratch. In `attach` mode someone else runs the
 * router (Compose's sidecar) and this module only talks to it. In `off` mode
 * there is no router.
 *
 * Everything the rest of the server needs is `routerEndpoint()` (where to send
 * requests, sync, for `defaultProvider()`) and `runtimeView()` (what to tell
 * an admin).
 */

/** Older clients switch on these values: keep them as they are. A restart is
 * `RuntimeView.restart`, a phase beside the state, never a new state. */
export type RuntimeState =
  | "off"
  | "not-installed"
  | "needs-gpu"
  | "installing"
  | "starting"
  | "running"
  | "error";

export interface RuntimeView {
  mode: LlamaMode;
  state: RuntimeState;
  /** Why the state is what it is, in a sentence an admin can act on. */
  reason: string | null;
  installProgress: InstallProgress | null;
  /** The build this host runs, or is set to run: a release tag such as
   * `b11149`, or a third-party build's name. */
  tag: string;
  /** Which llama.cpp was chosen, and how it relates to the bundled one. */
  version: RuntimeVersionView;
  /** Versions being downloaded from the picker, and downloads that failed. */
  versionDownloads: VersionDownload[];
  backend: LlamaBackend;
  /** What the backend resolved to on this machine, or null when nothing fits. */
  flavour: BuildFlavour | null;
  hardware: HardwareGuess | null;
  /** From the runtime's own `--list-devices`, once one is installed. */
  devices: RuntimeDevice[];
  /** The devices models are offloaded to, or `none` for CPU only. */
  activeDevices: string[] | "none";
  /** Whether this machine has a GPU at all — decides which CPU warning the
   * admin screen shows. */
  gpuAvailable: boolean;
  cpuActive: boolean;
  /** The last lines llama.cpp wrote that look like errors, newest last. */
  recentErrors: string[];
  /** A restart under way, from the moment it is asked for (or the router
   * crashed) until the pinned models are back, or null. `state` alone cannot
   * say this: a restart passes through `starting` for a second or two, which
   * a 15-second poll — or a 1-second one — mostly never sees. */
  restart: RestartView | null;
  /** This host's RAM, for settings that put part of a model there. */
  hostMemory: { totalBytes: number; freeBytes: number };
  /** The admin's options for every model, as stored. */
  extraOptions: ExtraOption[];
  /** Keys among them the build running now does not accept, which the preset
   * leaves out. */
  extraOptionsSkipped: string[];
  /** Why extra options cannot be checked (and so cannot be set) right now, or
   * null when the build's option list is known. */
  optionsUnavailable: string | null;
  /** How long the GPU driver lets one GPU job run before resetting the GPU,
   * where that can be read (amdgpu on Linux, Vulkan runtime), or null. */
  gpuJobLimit: GpuJobLimitView | null;
}

export interface RuntimeVersionView {
  /** `external` in attach mode: the version is the sidecar's image, which
   * this server neither chose nor can read. */
  kind: RuntimeSelection["kind"] | "external";
  /** The release tag, for a bundled or official build. */
  tag: string | null;
  /** A third-party build's name. */
  name: string | null;
  /** What the running binary's `--version` printed, when it has been asked. */
  reported: string | null;
  /** The release this version of Loxaic pins and was tested with. */
  bundledTag: string;
  /** An official release was chosen and Loxaic's own is newer than it. */
  bundledNewer: boolean;
  /** Something other than the bundled build is chosen, and the admin may
   * switch back. What the card offers when that build will not start. */
  canRevert: boolean;
  /** `LLAMA_RUNTIME_TAG` decides the version. */
  envPinned: boolean;
  /** Third-party builds may be added (not `LLAMA_CUSTOM_RUNTIMES=off`). */
  customAllowed: boolean;
}

export type RestartPhase = "stopping" | "starting" | "loading-pinned";

export interface RestartView {
  phase: RestartPhase;
  /** Why: an admin pressed Restart (or changed the backend or devices), or
   * the router stopped on its own and is being started again. */
  cause: "requested" | "crashed";
  startedAt: string;
}

interface State {
  state: RuntimeState;
  reason: string | null;
  installProgress: InstallProgress | null;
  flavour: BuildFlavour | null;
  hardware: HardwareGuess | null;
  devices: RuntimeDevice[];
  activeDevices: string[] | "none";
  runtime: InstalledRuntime | null;
  child: ChildProcess | null;
  port: number | null;
  apiKey: string | null;
  stopping: boolean;
}

const st: State = {
  state: "not-installed",
  reason: null,
  installProgress: null,
  flavour: null,
  hardware: null,
  devices: [],
  activeDevices: [],
  runtime: null,
  child: null,
  port: null,
  apiKey: null,
  stopping: false,
};

/** The restart under way (see `RuntimeView.restart`). Replaced, never
 * mutated by a later restart, so a pass that finishes late clears only its
 * own. */
let restart: { phase: RestartPhase; cause: RestartView["cause"]; startedAt: number } | null = null;

/**
 * The options the build being run lists in its `--help` (extra-options.ts):
 * what an admin's extra options are checked against, on the way in and every
 * time the preset is written. Kept per binary and modification time, so a
 * version switch asks the new build. Null until a build has been asked, or
 * when it could not be; `optionsError` says why.
 */
let options: { list: OptionList; bin: string; mtimeMs: number } | null = null;
let optionsError: string | null = null;

/** Attach mode's last health answer, refreshed on a timer and on demand. */
let attachHealthy: boolean | null = null;
/**
 * Attach mode's API key. The sidecar must not answer unauthenticated any more
 * than the managed router may (llama.cpp allows every CORS origin, so a page in
 * the operator's browser could otherwise unload models or reload the list), and
 * the two processes have no channel but the shared volume — so the key lives
 * there, in a 0600 file the server mints once and the sidecar's entrypoint
 * reads before it starts. `LLAMA_API_KEY` in both environments overrides it.
 */
let attachKey: string | null = null;

async function ensureAttachKey(): Promise<void> {
  if (process.env.LLAMA_API_KEY?.trim()) return;
  const file = path.join(path.dirname(presetPath()), "router.key");
  try {
    const existing = (await readFile(file, "utf8")).trim();
    if (/^[0-9a-f]{32,}$/.test(existing)) {
      attachKey = existing;
      return;
    }
  } catch {
    // not minted yet
  }
  const key = randomBytes(24).toString("hex");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${key}\n`, { mode: 0o600 });
  attachKey = key;
}
/** Attach mode: whether the sidecar has recorded what `--list-devices` found
 * (infra/docker/llama-router.sh writes it into the shared volume). Until it
 * has, "no devices" means "not told", never "running on the CPU". */
let attachDevicesKnown = false;
/** The sidecar build's `--version`, which keys its weight measurements. */
let attachVersion: string | null = null;
let attachTimer: NodeJS.Timeout | null = null;

// ── Log capture ─────────────────────────────────────────────────────────────

/** Enough for a model that crashed while loading: its error line comes just
 * before a backtrace of thirty-odd lines, and other models keep logging. A
 * model's load writes a few hundred lines at the verbosity placement needs
 * (preset.ts `placementLog`), and each request some forty. */
const LOG_LINES = 2000;
const logTail: string[] = [];
/** Everything the router prints, on disk as well (router-log.ts): the tail
 * above is what this process explains failures from, the file is what a person
 * reads after a restart. Opened at the first spawn, so a server that never runs
 * a router writes nothing. */
let routerLog: RouterLog | null = null;

/** Where each loaded model's memory went, folded from the log as it arrives
 * (placement.ts). */
const placements = newPlacementTracker();
/** One line splitter per output stream (`lineSplitter`): stdout and stderr
 * are read independently, so one shared carry-over could join the end of a
 * stderr chunk to the start of a stdout one, making a line that is neither. */
const splitters = new Map<string, (chunk: string) => string[]>();

function recordLog(chunk: string, stream = "stderr"): void {
  let split = splitters.get(stream);
  if (!split) {
    split = lineSplitter();
    splitters.set(stream, split);
  }
  const kept = split(chunk).filter((line) => !carriesPrompt(line));
  if (kept.length > 0) routerLog?.write(`${kept.join("\n")}\n`);
  for (const line of kept) {
    if (!line.trim()) continue;
    logTail.push(line);
    if (logTail.length > LOG_LINES) logTail.shift();
    foldPlacementLine(placements, line);
  }
}

/** What the newest load of host model `id` allocated, while it is loaded. */
export function rawPlacementFor(id: string): RawPlacement | null {
  return placements.byName.get(routerModelName(id)) ?? null;
}

/** The router's pid, whose children serve the models. */
export function routerPid(): number | null {
  return getLlamaMode() === "managed" ? (st.child?.pid ?? null) : null;
}

/** llama.cpp marks errors with ` E ` after its timestamp, in the router's own
 * lines and in the `[port]`-prefixed lines of each model child. */
function recentErrors(): string[] {
  return logTail.filter((l) => l.includes(" E ") || /error/i.test(l)).slice(-8);
}

/**
 * One sentence from a dead router's stderr, in the order most likely to be
 * the real cause. Modelled on the tsnet sidecar's `explainExit`.
 */
export function explainRouterExit(lines: string[], code: number | null, signal: NodeJS.Signals | null): string {
  const errors = lines.filter((l) => l.includes(" E "));
  const pick = errors.at(-1) ?? lines.at(-1);
  const how = signal ? `was killed (${signal})` : `exited with code ${String(code)}`;
  if (!pick) return `llama.cpp ${how}.`;
  // Strip llama.cpp's own timestamp and level prefix: `0.00.067.911 E srv  llama_server: `.
  const text = pick.replace(/^\[\d+\]\s*/, "").replace(/^[\d.]+\s+[A-Z]\s+\w+\s+/, "").trim();
  return `llama.cpp ${how}: ${text}`;
}

const SPAWN_LINE = /spawning server instance with name=(\S+) on port (\d+)/;
const CHILD_LINE = /^\[\s*(\d+)\]\s?(.*)$/;

/**
 * Why a model's own llama-server stopped while loading, from the router's
 * output — the router itself only answers `model name=… failed to load`.
 *
 * The router logs `spawning server instance with name=<name> on port <P>` and
 * forwards that child's stdout and stderr as `[    P] line`, so the lines
 * after the newest spawn of this model, on its port, are its own. Of those, an
 * assertion (`GGML_ASSERT(buffer) failed`, which is how llama.cpp b11342 dies
 * loading Qwen3.8-Flash-Next with unsloth's MTP head) wins, then an error-level
 * line, then anything that says it failed — never a backtrace frame or
 * gdb's chatter. Source paths are cut to the file name: the reason reaches
 * the chat, and the CI runner's home directory means nothing there.
 */
export function explainModelLoadFailure(lines: string[], routerName: string): string | null {
  let port = "";
  let from = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = SPAWN_LINE.exec(lines[i] ?? "");
    if (m?.[1] === routerName) {
      port = m[2];
      from = i;
    }
  }
  if (from < 0) return null;
  const own: string[] = [];
  for (const line of lines.slice(from + 1)) {
    // A port is reused once its child exits: another model spawned on ours
    // means everything after this line on that port is the other model's.
    if (SPAWN_LINE.exec(line)?.[2] === port) break;
    const m = CHILD_LINE.exec(line);
    if (m?.[1] === port && m[2]) own.push(m[2].trim());
  }
  const candidates = own.filter((l) => !/^#\d+\s/.test(l) && !/^warning:/i.test(l) && !/^\[(Inferior|New Thread|Thread debugging)/.test(l) && !l.includes("⚠"));
  const last = (test: (l: string) => boolean) => [...candidates].reverse().find(test);
  const pick =
    last((l) => l.includes("GGML_ASSERT")) ??
    last((l) => /^[\d.]+\s+E\s/.test(l)) ??
    last((l) => /\b(error|failed|abort(ed)?|terminate called)\b/i.test(l));
  if (!pick) return null;
  const text = pick
    .replace(/^[\d.]+\s+[A-Z]\s+\S+\s+/, "")
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s:\\/]+[\\/])+([^\s:\\/]+)/g, "$1")
    .trim();
  return text.length > 240 ? `${text.slice(0, 239)}…` : text || null;
}

/** `explainModelLoadFailure` over what this process has seen the router print. */
export function modelLoadFailureReason(id: string): string | null {
  return explainModelLoadFailure(logTail, routerModelName(id));
}

const KILLED_LINE = /unload: model name=(\S+) is still loading, force-killing/;

/**
 * Whether the router killed `routerName`'s newest load before it finished: an
 * unload, or a reload that changed or dropped its section. After an unload
 * b12930 lists the model as `failed` (exit code 99 on Windows), exactly as a
 * load that failed by itself, and only this line tells the two apart.
 */
export function killedWhileLoading(lines: string[], routerName: string): boolean {
  let from = -1;
  for (let i = 0; i < lines.length; i++) if (SPAWN_LINE.exec(lines[i] ?? "")?.[1] === routerName) from = i;
  if (from < 0) return false;
  return lines.slice(from + 1).some((l) => KILLED_LINE.exec(l)?.[1] === routerName);
}

/** `killedWhileLoading` over what this process has seen the router print. */
export function modelKilledWhileLoading(id: string): boolean {
  return killedWhileLoading(logTail, routerModelName(id));
}

/** `lostDevice` over what this process has seen the router print. */
export function lostDeviceFor(id: string): string | null {
  return lostDevice(logTail, routerModelName(id));
}

// ── Where requests go ───────────────────────────────────────────────────────

export interface RouterEndpoint {
  /** `…/v1` — what `defaultProvider().apiBase` is. */
  apiBase: string;
  /** The router root, where `/models`, `/props` and `/health` live. */
  nativeRoot: string;
  apiKey: string | null;
}

/**
 * Where the built-in provider sends requests right now, or null when there is
 * no router to send them to. Sync, because `defaultProvider()` is.
 */
export function routerEndpoint(): RouterEndpoint | null {
  const mode = getLlamaMode();
  if (mode === "off") return null;
  if (mode === "attach") {
    const url = process.env.LLAMA_ROUTER_URL;
    if (!url) return null;
    const root = url.replace(/\/+$/, "").replace(/\/v1$/, "");
    return { apiBase: `${root}/v1`, nativeRoot: root, apiKey: process.env.LLAMA_API_KEY?.trim() ? process.env.LLAMA_API_KEY : attachKey };
  }
  if (st.state !== "running" || st.port === null) return null;
  const root = `http://127.0.0.1:${String(st.port)}`;
  return { apiBase: `${root}/v1`, nativeRoot: root, apiKey: st.apiKey };
}

/** A request to the built-in provider while no router is running. Typed, so a
 * device node (#371) can tell its host *why* rather than pass on a sentence
 * written for this server's own admin. */
export class RouterUnavailableError extends Error {
  constructor() {
    super(routerUnavailableReason());
    this.name = "RouterUnavailableError";
  }
}

/** The sentence a request to the built-in provider fails with when there is no
 * router — instead of "connection refused" to an address nobody configured. */
export function routerUnavailableReason(): string {
  const mode = getLlamaMode();
  if (mode === "off") return "Host models are turned off on this server. Pick a model from a provider instead.";
  if (mode === "attach") {
    return process.env.LLAMA_ROUTER_URL
      ? "The model server is not answering. Ask an admin to check the llama.cpp container."
      : "LLAMA_MODE is attach, but LLAMA_ROUTER_URL is not set. Ask an admin to fix the server's configuration.";
  }
  if (st.state === "installing" || st.state === "starting") {
    return "The built-in model runtime is still starting up. Try again in a moment.";
  }
  return "The built-in model runtime isn't running. An admin can set it up under Settings > Host models.";
}

async function routerFetch(pathname: string, init: RequestInit = {}, timeoutMs = 5000): Promise<Response> {
  const ep = routerEndpoint();
  if (!ep) throw new RouterUnavailableError();
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  // A caller's own signal (a Stop) ends the request too, as the timeout does.
  const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
  try {
    return await fetch(`${ep.nativeRoot}${pathname}`, {
      ...init,
      signal,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(ep.apiKey ? { Authorization: `Bearer ${ep.apiKey}` } : {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export interface RouterModelStatus {
  id: string;
  /** `unloaded | loading | loaded | sleeping` */
  value: string;
  failed: boolean;
}

/** The router's view of every preset model, keyed by model id (not by the name
 * the router uses — see routerModelName), or an empty map when it cannot be
 * asked. Never throws — a listing must not fail because the router is down. */
export async function routerModelStatuses(): Promise<Map<string, RouterModelStatus>> {
  // Router down or unreachable — callers show every model as not loaded.
  return (await routerModelStatusesOrNull()) ?? new Map<string, RouterModelStatus>();
}

/** The router's statuses, or null when it did not answer — for a caller that
 * must not read "no answer" as "not loaded" (room.ts waiting on a load). */
export async function routerModelStatusesOrNull(): Promise<Map<string, RouterModelStatus> | null> {
  const out = new Map<string, RouterModelStatus>();
  try {
    const res = await routerFetch("/models", {}, 2000);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { id?: string; status?: { value?: string; failed?: boolean } }[] };
    for (const m of body.data ?? []) {
      if (typeof m.id !== "string") continue;
      const id = modelIdFromRouterName(m.id);
      out.set(id, { id, value: m.status?.value ?? "unloaded", failed: m.status?.failed === true });
    }
  } catch {
    return null;
  }
  return out;
}

/** Counts router starts in managed mode. A load waiting on one router is over
 * once another has started: the new one was never asked for it (room.ts). */
let generation = 0;
export function routerGeneration(): number {
  return generation;
}

/** `/props` for one model. The router requires `?model=`; without it the
 * answer is a 400. Null when the model is not loaded or cannot be asked. */
export async function routerModelProps(
  id: string,
): Promise<{ nCtx: number | null; totalSlots: number | null } | null> {
  try {
    const res = await routerFetch(`/props?model=${encodeURIComponent(routerModelName(id))}&autoload=false`, {}, 2000);
    if (!res.ok) return null;
    const body = (await res.json()) as { total_slots?: number; default_generation_settings?: { n_ctx?: number } };
    const nCtx = body.default_generation_settings?.n_ctx;
    return {
      nCtx: typeof nCtx === "number" && nCtx > 0 ? nCtx : null,
      totalSlots: typeof body.total_slots === "number" && body.total_slots > 0 ? body.total_slots : null,
    };
  } catch {
    return null;
  }
}

export interface RouterSlot {
  id: number;
  /** Tokens it holds; null when it has never run a task. */
  tokens: number | null;
  busy: boolean;
  /** Its newest task's id: the slot a request just used has the highest. */
  task: number | null;
  /** Its last prompt as llama.cpp renders it back: conversation content, to
   * be read and dropped by whoever asked (slot-store.ts), never kept. */
  text: string | null;
}

/** A loaded model's slots (slot-store.ts), or null when it cannot be asked. */
export async function routerSlots(id: string): Promise<RouterSlot[] | null> {
  try {
    const res = await routerFetch(`/slots?model=${encodeURIComponent(routerModelName(id))}&autoload=false`, {}, 10_000);
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) return null;
    return (body as { id?: unknown; n_prompt_tokens?: unknown; is_processing?: unknown; id_task?: unknown; prompt?: unknown }[]).flatMap((s) =>
      typeof s.id === "number"
        ? [{
            id: s.id,
            tokens: typeof s.n_prompt_tokens === "number" ? s.n_prompt_tokens : null,
            busy: s.is_processing === true,
            task: typeof s.id_task === "number" ? s.id_task : null,
            text: typeof s.prompt === "string" ? s.prompt : null,
          }]
        : [],
    );
  } catch {
    return null;
  }
}

/** Save or restore one slot of a loaded model to or from `file` in the slot
 * directory. Resolves to llama.cpp's answer, or throws with its words. */
export async function slotAction(
  id: string,
  slot: number,
  action: "save" | "restore",
  file: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ tokens: number; bytes: number; ms: number }> {
  const res = await routerFetch(
    `/slots/${String(slot)}?action=${action}`,
    { method: "POST", body: JSON.stringify({ model: routerModelName(id), filename: file }), ...(signal ? { signal } : {}) },
    timeoutMs,
  );
  const text = await res.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const message = (body.error as { message?: string } | undefined)?.message ?? text;
    throw new Error(message.slice(0, 300) || `llama.cpp refused to ${action} the slot (HTTP ${String(res.status)})`);
  }
  const timings = (body.timings ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return action === "save"
    ? { tokens: num(body.n_saved), bytes: num(body.n_written), ms: num(timings.save_ms) }
    : { tokens: num(body.n_restored), bytes: num(body.n_read), ms: num(timings.restore_ms) };
}

/** The port the child serving host model `id` listens on, from the router's
 * own "spawning server instance" line; null when it is not known. */
export function childPortFor(id: string): number | null {
  const name = routerModelName(id);
  for (const [port, n] of placements.ports) if (n === name) return port;
  return null;
}

export async function unloadModel(id: string): Promise<void> {
  try {
    await routerFetch("/models/unload", { method: "POST", body: JSON.stringify({ model: routerModelName(id) }) });
  } catch {
    // Not loaded, or no router — either way it is not holding memory.
  }
}

/**
 * Wait until the router reports `id` as `want`, or until the deadline. The
 * router answers `/models/load` and `/models/unload` before the child process
 * has finished starting or exiting, and memory is only back once it has
 * exited, so anything that measures memory next has to wait for the status.
 * Resolves to the last status seen (undefined when the model is not listed).
 */
export async function waitForModelStatus(
  id: string,
  want: "loaded" | "unloaded",
  timeoutMs: number,
): Promise<RouterModelStatus | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: RouterModelStatus | undefined;
  for (;;) {
    last = (await routerModelStatuses()).get(id);
    const value = last?.value ?? "unloaded";
    if (value === want) return last;
    // A load that failed will not become loaded by waiting.
    if (want === "loaded" && last?.failed && value !== "loading") return last;
    if (Date.now() >= deadline) return last;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Ask the router to load a model now rather than on its first request — how
 * a pinned model is kept loaded. Throws with the router's own words when it
 * refuses outright; whether the load then succeeded is `waitForModelStatus`. */
export async function loadModel(id: string, signal?: AbortSignal): Promise<void> {
  const res = await routerFetch(
    "/models/load",
    { method: "POST", body: JSON.stringify({ model: routerModelName(id) }), ...(signal ? { signal } : {}) },
    30_000,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
    } catch {
      // not JSON
    }
    throw new Error(message.slice(0, 300) || `llama.cpp refused to load the model (HTTP ${String(res.status)})`);
  }
}

// ── The preset and live reloads ─────────────────────────────────────────────

let lastSections = new Map<string, string>();
let reloadPending = false;
let reloadTimer: NodeJS.Timeout | null = null;
let lastReloadError: string | null = null;
/** Loaded models whose sections an admin's write changed, to be loaded again
 * once the router has re-read the preset (which unloads them). Held across a
 * deferred reload — that is when `reloadPendingFor` says so. */
const restoreAfterReload = new Set<string>();
/** What each model's section was rendered from, beside `lastSections`: the
 * rest of its cache identity (slot-cache.ts). */
let lastStages = new Map<string, number>();
let lastGlobalLines: string[] = [];
/** Loaded models the next reload unloads, with why — and, for those whose
 * cache identity it keeps, the identity they were loaded with: saved just
 * before the reload goes out (slot-store.ts). */
const unloadingOnReload = new Map<string, { reason: ReloadReason; loadedIdentity: string | null }>();

/** A loaded model's new settings are waiting for a run to end. */
export function reloadPendingFor(id: string): boolean {
  return reloadPending && restoreAfterReload.has(id);
}

/** Forget a deferred reload: the flag, its timer and the models held for it
 * go together, so the row never says "reload pending" with nothing left to
 * act on it, and no timer outlives the reload it was waiting to run. */
function endDeferredReload(): void {
  reloadPending = false;
  if (reloadTimer) clearInterval(reloadTimer);
  reloadTimer = null;
  restoreAfterReload.clear();
  unloadingOnReload.clear();
}

/** Whether host-model caches are saved across reloads: managed mode only —
 * the attached sidecar's filesystem is not this server's to write into. */
export function slotCacheEnabled(): boolean {
  return getLlamaMode() === "managed";
}

/** The build a cache was computed by: its install and its archive's hash. */
function buildIdentity(): string | null {
  const r = st.runtime;
  return r ? `${r.key}:${r.sha256 ?? ""}` : null;
}

function identityFor(section: string | undefined, stage: number | undefined, globalLines: readonly string[]): string | null {
  const build = buildIdentity();
  if (section === undefined || stage === undefined || !build) return null;
  return cacheIdentity({ section: section.split("\n"), globalLines, build, stage });
}

/** What a saved cache of host model `id` must match to go back in, as the
 * preset stands now (slot-cache.ts); null when the model is not in it or no
 * build is running. */
export function getCacheIdentity(id: string): string | null {
  return identityFor(lastSections.get(id), lastStages.get(id), lastGlobalLines);
}

function presetGlobals(): PresetGlobals {
  return {
    devices: st.activeDevices === "none" ? "none" : st.activeDevices.length > 0 ? st.activeDevices : null,
    placementLog: getLlamaMode() === "managed" && verifiedLogs(),
    options: currentOptions(),
    extraOptions: getRouterExtraOptions(),
    slotSavePath: slotCacheEnabled() ? slotSaveDir() : null,
  };
}

/** The option list of the build that reads the preset, or null. */
export function currentOptions(): OptionList | null {
  return options?.list ?? null;
}

/** Why extra options cannot be checked right now, or null. */
export function optionsUnavailableReason(): string | null {
  if (options) return null;
  const mode = getLlamaMode();
  if (mode === "off") return "Local models are switched off on this server (LLAMA_MODE=off).";
  if (mode === "attach") {
    return "The llama.cpp container has not said which options it takes. Its entrypoint records them when it starts; restart it with the current image.";
  }
  return optionsError ?? "llama.cpp has not been started yet, so its options are not known. Start the runtime first.";
}

/** Keys a model's stored options carry that the build running now does not
 * accept, and so are left out of its preset section. */
export function skippedExtraOptions(rows: readonly ExtraOption[]): string[] {
  return extraOptionLines(rows, currentOptions()).skipped;
}

/**
 * Whether the build being run is the one whose log was checked. Placement
 * needs `log-verbosity = 4`, and at that level only the bundled release is
 * known to print no prompt text (this directory's AGENTS.md). Another
 * release or a fork may print a request's body at a level we would be asking
 * for, straight into `router.log` — so a chosen build runs at llama.cpp's
 * default verbosity and shows no placement detail.
 */
function verifiedLogs(): boolean {
  const { selected } = getRuntimeSelection();
  return selected.kind === "bundled" || (selected.kind === "official" && selected.tag === RUNTIME_MANIFEST.tag);
}

/** How busy the built-in provider is. Imported lazily: the scheduler reaches
 * the model layer, which reaches this module. */
async function builtinRunsActive(): Promise<number> {
  const { schedulerState } = await import("../inference/scheduler.ts");
  const s = schedulerState(DEFAULT_PROVIDER_ID);
  // An exclusive holder is a context-stage switch, the one thing that wants
  // this reload now — no reply is running under it.
  return s.exclusive ? 0 : s.running;
}

/** Have the router re-read the preset. False when it did not: a refused
 * reload keeps the router's old list, so nothing was unloaded and the models
 * held to be loaded again are owed nothing — kept, a later, unrelated reload
 * would load them, maybe after an admin had unloaded one. */
async function reloadNow(): Promise<boolean | "deferred"> {
  const unloading = new Map(unloadingOnReload);
  unloadingOnReload.clear();
  const store = unloading.size > 0 ? await import("./slot-store.ts") : null;
  if (store) {
    const deadline = Date.now() + RELOAD_SAVE_BUDGET_MS;
    for (const [id, { loadedIdentity }] of unloading) {
      // Before the reload, which is what unloads them; only when what they
      // load with next computes the same cache (a YaRN stage never does).
      if (loadedIdentity && loadedIdentity === getCacheIdentity(id)) await store.saveModel(id, loadedIdentity, { deadline });
    }
    // Saving takes time, and a reply may have started on one of these models
    // meanwhile: reloading now would cut it off, which is what deferring is
    // for. Wait for it as before (the next pass saves again, newer caches
    // included).
    if ((await builtinRunsActive()) > 0) {
      for (const [id, entry] of unloading) if (!unloadingOnReload.has(id)) unloadingOnReload.set(id, entry);
      scheduleDeferredReload();
      return "deferred";
    }
  }
  try {
    const res = await routerFetch("/models?reload=1", {}, 10_000);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      lastReloadError = `llama.cpp refused the model list (HTTP ${String(res.status)}): ${text.slice(0, 300)}`;
      console.error(`[llama] ${lastReloadError}`);
      restoreAfterReload.clear();
      return false;
    }
    lastReloadError = null;
    for (const [id, { reason }] of unloading) {
      store?.recordReload(id, reason);
      store?.forgetClaims(id);
    }
  } catch {
    // No router yet: it reads the file when it starts, with nothing loaded.
    lastReloadError = null;
    restoreAfterReload.clear();
    return false;
  }
  // A reload unloads every loaded model whose section changed, a pinned one
  // included, and a newly pinned model has only just been written into the
  // preset: either way, pinned models are loaded again from here.
  void keepPinnedLoaded();
  // So are the unpinned ones that were loaded when an admin changed them: an
  // admin who saves a loaded model's settings expects it to come back with
  // them, not to wait for whoever happens to ask it next.
  if (restoreAfterReload.size > 0) {
    const ids = [...restoreAfterReload];
    restoreAfterReload.clear();
    void import("./room.ts")
      .then((m) => { m.restoreModels(ids); })
      .catch((e: unknown) => { console.error(`[llama] could not reload models: ${e instanceof Error ? e.message : String(e)}`); });
  }
  return true;
}

/** Load every pinned model that is not loaded. Imported lazily: room.ts
 * reaches this module for everything it does. Never awaited by the caller — a
 * load can take minutes, and nothing that triggered it should wait on it. */
export function keepPinnedLoaded(): Promise<void> {
  return import("./room.ts")
    .then((m) => m.loadPinnedModels())
    .catch((e: unknown) => { console.error(`[llama] could not load pinned models: ${e instanceof Error ? e.message : String(e)}`); });
}

function scheduleDeferredReload(): void {
  reloadPending = true;
  if (reloadTimer) return;
  reloadTimer = setInterval(() => {
    void (async () => {
      if (!reloadPending) {
        // Ended elsewhere (a restart): nothing left for this timer to do.
        if (reloadTimer) clearInterval(reloadTimer);
        reloadTimer = null;
        return;
      }
      if ((await builtinRunsActive()) > 0) return;
      reloadPending = false;
      if (reloadTimer) clearInterval(reloadTimer);
      reloadTimer = null;
      await reloadNow();
    })();
  }, 2000);
  reloadTimer.unref();
}

export interface SyncResult {
  /** A changed model is loaded and a run is using the built-in provider, so
   * the router re-reads its settings once that run is done. Reloading now
   * would unload the model under the run. */
  deferred: boolean;
  /** Loaded models the reload unloads (or will, when deferred) and that are
   * being loaded again with their new settings — `restoreLoaded` only. */
  reloading: string[];
}

export interface SyncOptions {
  /** Load models again that were loaded when their sections changed. An
   * admin's write wants this; a context-stage switch loads for itself. */
  restoreLoaded?: boolean;
  /** Why a loaded model this write changes is unloaded, for the composer's
   * "prompt cache gone" banner. Defaults to a settings change. */
  reason?: ReloadReason;
}

/**
 * Rewrite the preset from the database and have the router re-read it.
 *
 * The router unloads a model whose section changed. Adding or removing a
 * section is harmless to a running conversation, but changing one that is
 * loaded mid-run is not — so that case waits until the built-in provider is
 * idle.
 */
/** Rewrites are serialised: `syncPreset` is reachable from an admin's write
 * and from the runtime starting, and two overlapping read-modify-writes of the
 * preset would otherwise race each other's view of `lastSections`. */
let presetChain: Promise<unknown> = Promise.resolve();

export function syncPreset(opts: SyncOptions = {}): Promise<SyncResult> {
  const run = () => syncPresetNow(opts);
  const next = presetChain.then(run, run);
  presetChain = next.catch(() => undefined);
  return next;
}

async function syncPresetNow(opts: SyncOptions): Promise<SyncResult> {
  const mode = getLlamaMode();
  if (mode === "off") return { deferred: false, reloading: [] };
  const rows = await listServableModels();
  const globals = presetGlobals();
  const sections = sectionsById(rows, globals);
  // llama.cpp refuses a `slot-save-path` that is not a directory.
  if (globals.slotSavePath) await (await import("./slot-store.ts")).ensureSlotDir();
  await writePreset(renderPreset(rows, globals));
  const stages = new Map(rows.map((r) => [r.id, activeStageIndex(r)]));
  const globalLines = extraOptionLines(globals.extraOptions, globals.options ?? null).lines;
  const before = { sections: lastSections, stages: lastStages, globalLines: lastGlobalLines };

  // A section that changed *or disappeared* makes the router unload that model
  // on reload — disabling or deleting a model mid-run would cut the run off.
  const changed = [
    ...[...sections].filter(([id, text]) => lastSections.has(id) && lastSections.get(id) !== text).map(([id]) => id),
    ...[...lastSections.keys()].filter((id) => !sections.has(id)),
  ];
  lastSections = sections;
  lastStages = stages;
  lastGlobalLines = globalLines;
  // Saved caches whose model changed under them, or that outlived their TTL.
  if (slotCacheEnabled()) void import("./slot-store.ts").then((m) => m.sweepSlotCache()).catch(() => undefined);
  if (!routerEndpoint()) return { deferred: false, reloading: [] };

  let reloading: string[] = [];
  if (changed.length > 0) {
    const statuses = await routerModelStatuses();
    const loaded = changed.filter((id) => {
      const s = statuses.get(id)?.value;
      return s === "loaded" || s === "loading";
    });
    // Only a model still in the preset comes back: one disabled or deleted by
    // this write is meant to stay unloaded.
    if (opts.restoreLoaded) {
      reloading = loaded.filter((id) => sections.has(id));
      for (const id of reloading) restoreAfterReload.add(id);
    }
    for (const id of loaded) {
      const was = identityFor(before.sections.get(id), before.stages.get(id), before.globalLines);
      // A deferred reload already waiting keeps the identity the process was
      // loaded with: only the first write after a load knows it.
      const pending = unloadingOnReload.get(id);
      unloadingOnReload.set(id, {
        reason: opts.reason ?? pending?.reason ?? "settings",
        loadedIdentity: pending ? pending.loadedIdentity : was,
      });
    }
    if (loaded.length > 0 && (await builtinRunsActive()) > 0) {
      scheduleDeferredReload();
      return { deferred: true, reloading };
    }
  }
  // A refused reload unloaded nothing, so nothing is being loaded again.
  const reloaded = await reloadNow();
  if (reloaded === "deferred") return { deferred: true, reloading };
  return { deferred: false, reloading: reloaded ? reloading : [] };
}

// ── Process management (managed mode) ───────────────────────────────────────

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => { resolve(port); });
    });
  });
}

/**
 * The child's environment, built from scratch — never `process.env`, which
 * carries the database URL, the auth secret and every provider key. The API
 * key goes in the environment rather than argv so it is not in `ps`; model
 * children inherit it from the router.
 */
function childEnv(bin: string, apiKey: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? os.homedir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LLAMA_API_KEY: apiKey,
  };
  if (process.platform === "linux") env.LD_LIBRARY_PATH = path.dirname(bin);
  if (process.platform === "win32") {
    for (const k of ["SystemRoot", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]) {
      if (process.env[k]) env[k] = process.env[k];
    }
  }
  // Tests only: the fake router records the preset it loaded here.
  if (process.env.LOXAIC_FAKE_ROUTER_LOG) env.LOXAIC_FAKE_ROUTER_LOG = process.env.LOXAIC_FAKE_ROUTER_LOG;
  if (process.env.LOXAIC_FAKE_DEVICES) env.LOXAIC_FAKE_DEVICES = process.env.LOXAIC_FAKE_DEVICES;
  if (process.env.LOXAIC_FAKE_HARDWARE) env.LOXAIC_FAKE_HARDWARE = process.env.LOXAIC_FAKE_HARDWARE;
  if (process.env.LOXAIC_FAKE_MODEL_MIB) env.LOXAIC_FAKE_MODEL_MIB = process.env.LOXAIC_FAKE_MODEL_MIB;
  if (process.env.LOXAIC_FAKE_LOAD_MS) env.LOXAIC_FAKE_LOAD_MS = process.env.LOXAIC_FAKE_LOAD_MS;
  if (process.env.LOXAIC_FAKE_LOAD_HOLD) env.LOXAIC_FAKE_LOAD_HOLD = process.env.LOXAIC_FAKE_LOAD_HOLD;
  if (process.env.LOXAIC_FAKE_VRAM_STATE) env.LOXAIC_FAKE_VRAM_STATE = process.env.LOXAIC_FAKE_VRAM_STATE;
  if (process.env.LOXAIC_FAKE_RELOAD_FAIL) env.LOXAIC_FAKE_RELOAD_FAIL = process.env.LOXAIC_FAKE_RELOAD_FAIL;
  if (process.env.LOXAIC_FAKE_UNLOAD_STUCK) env.LOXAIC_FAKE_UNLOAD_STUCK = process.env.LOXAIC_FAKE_UNLOAD_STUCK;
  if (process.env.LOXAIC_FAKE_HELP_OMIT) env.LOXAIC_FAKE_HELP_OMIT = process.env.LOXAIC_FAKE_HELP_OMIT;
  if (process.env.LOXAIC_FAKE_RESTORE_MS) env.LOXAIC_FAKE_RESTORE_MS = process.env.LOXAIC_FAKE_RESTORE_MS;
  if (process.env.LOXAIC_FAKE_SLOT_FAIL) env.LOXAIC_FAKE_SLOT_FAIL = process.env.LOXAIC_FAKE_SLOT_FAIL;
  if (process.env.LOXAIC_FAKE_SAVE_MS) env.LOXAIC_FAKE_SAVE_MS = process.env.LOXAIC_FAKE_SAVE_MS;
  if (process.env.LOXAIC_FAKE_FIT) env.LOXAIC_FAKE_FIT = process.env.LOXAIC_FAKE_FIT;
  return env;
}

/**
 * What a build says its version is, or why it could not be run at all.
 *
 * Asked once per installed build, before anything else is asked of it: a
 * binary for another architecture, or one missing a library, fails here with
 * the system's own words. `--list-devices` swallows that and reports an empty
 * list, which reads as "no GPU" — the wrong problem to send an admin after.
 * llama.cpp prints the version while parsing arguments, before any backend is
 * loaded, so this costs a process start.
 */
/**
 * How long `--version` may take. It is the first run of a newly installed
 * build, and on macOS the first run of a downloaded binary and its ~60 dylibs
 * waits on the system's malware scan: measured at 2.4 s to over 5 s for b12858
 * on an M3 Max, when every later run takes 35 ms. 5 s failed a build that
 * would have run, as "could not be run on this machine".
 */
const VERSION_TIMEOUT_MS = 60_000;

function reportedVersion(bin: string): Promise<{ version: string | null; failure: string | null }> {
  return new Promise((resolve) => {
    try {
      execFile(
        bin,
        ["--version"],
        { timeout: VERSION_TIMEOUT_MS, windowsHide: true, env: childEnv(bin, "unused") },
        (err, stdout, stderr) => {
          const out = `${stdout}\n${stderr}`;
          const m = /^version:\s*(.+)$/m.exec(out);
          if (m) {
            resolve({ version: m[1].trim().slice(0, 80), failure: null });
            return;
          }
          if (!err) {
            resolve({ version: null, failure: null });
            return;
          }
          const said = stderr.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
          resolve({ version: null, failure: (said ?? err.message).slice(0, 300) });
        },
      );
    } catch (err) {
      // A file that is not a program at all (ENOEXEC) is thrown by the spawn
      // itself rather than handed to the callback.
      resolve({ version: null, failure: notRunnable(err) });
    }
  });
}

/** Why the system would not start a binary, without the path it lives at. */
function notRunnable(err: unknown): string {
  const code = (err as { code?: string }).code;
  if (code === "ENOEXEC") return "it is not a program this system can run (it may be built for another kind of machine).";
  if (code === "EACCES") return "the system refused to run it (permission denied).";
  return code ? `the system could not start it (${code}).` : "the system could not start it.";
}

/**
 * Ask a build which options it takes (`--help`), for checking an admin's extra
 * options. b11342 prints its usage to stdout and exits 0 without loading a
 * backend, so this costs a process start, once per binary. A failure is kept
 * as the reason and asked again at the next start; nothing else depends on it.
 */
async function refreshOptions(bin: string): Promise<void> {
  let mtimeMs = 0;
  try {
    mtimeMs = (await stat(bin)).mtimeMs;
  } catch {
    // Asked anyway: the run says what is wrong.
  }
  if (options?.bin === bin && options.mtimeMs === mtimeMs) return;
  const outcome = await new Promise<{ text: string | null; error: string | null }>((resolve) => {
    try {
      execFile(
        bin,
        ["--help"],
        { timeout: HELP_TIMEOUT_MS, maxBuffer: HELP_MAX_BUFFER, windowsHide: true, env: childEnv(bin, "unused") },
        (err, stdout, stderr) => { resolve(helpOutcome(err, stdout, stderr)); },
      );
    } catch {
      resolve({ text: null, error: null });
    }
  });
  const list = outcome.text === null ? null : parseHelp(outcome.text);
  if (!list || list.groups.length === 0) {
    options = null;
    optionsError = `${outcome.error ?? "This llama.cpp build did not list its options (--help)."} Extra options cannot be checked against it, so none are passed.`;
    return;
  }
  options = { list, bin, mtimeMs };
  optionsError = null;
}

const HELP_TIMEOUT_MS = 5000;
const HELP_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * The help text a build printed, or why it cannot be trusted.
 *
 * As `listDevicesOutcome`: a run killed at its timeout, or past `maxBuffer`,
 * still calls back with the output so far, and that parses as a *shorter*
 * option list. Taken as the whole list, options past the cut would read as
 * unknown to this build: stored rows silently left out of the preset, and the
 * same keys refused when typed again, for as long as the cache held (found in
 * review). A build that exits non-zero after printing its help is taken at its
 * word.
 */
export function helpOutcome(
  err: (Error & { code?: unknown; killed?: boolean }) | null,
  stdout: string,
  stderr: string,
): { text: string | null; error: string | null } {
  if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return { text: null, error: "llama.cpp printed too much while listing its options, so the list was cut off." };
  }
  if (err?.killed) {
    return { text: null, error: `llama.cpp took longer than ${String(HELP_TIMEOUT_MS / 1000)} s to list its options, so the list is incomplete.` };
  }
  return { text: `${stdout}\n${stderr}`, error: null };
}

const LIST_DEVICES_TIMEOUT_MS = 30_000;
const LIST_DEVICES_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * The GPUs a build lists, or why the list cannot be trusted.
 *
 * A listing that was cut off — killed at its timeout, or past `maxBuffer` —
 * still calls back with the output so far, which parses as a *shorter* list.
 * Read as the whole list, that put models on a subset of the GPUs with nothing
 * saying why (#263's symptom), from builds nobody here tested (found in review).
 * A build that exits non-zero after listing is taken at its word.
 */
export function listDevicesOutcome(
  err: (Error & { code?: unknown; killed?: boolean }) | null,
  stdout: string,
  stderr: string,
): { devices: RuntimeDevice[]; error: string | null } {
  if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return { devices: [], error: "llama.cpp printed too much while listing its GPUs, so the list was cut off." };
  }
  if (err?.killed) {
    return { devices: [], error: `llama.cpp took longer than ${String(LIST_DEVICES_TIMEOUT_MS / 1000)} s to list its GPUs, so the list is incomplete.` };
  }
  return { devices: parseDeviceList(`${stdout}\n${stderr}`), error: null };
}

function listDevices(bin: string): Promise<{ devices: RuntimeDevice[]; error: string | null }> {
  return new Promise((resolve) => {
    try {
      execFile(
        bin,
        ["--list-devices"],
        { timeout: LIST_DEVICES_TIMEOUT_MS, maxBuffer: LIST_DEVICES_MAX_BUFFER, windowsHide: true, env: childEnv(bin, "unused") },
        (err, stdout, stderr) => { resolve(listDevicesOutcome(err, stdout, stderr)); },
      );
    } catch {
      // Not a program at all: nothing to list. `reportedVersion` is what says so.
      resolve({ devices: [], error: null });
    }
  });
}

// ── Free memory, measured now ───────────────────────────────────────────────

let measuredAt = 0;
let measuring: Promise<void> | null = null;

/**
 * Re-read each device's free memory from `--list-devices`.
 *
 * The listing at router start is a snapshot, and free memory moves: another
 * program (LM Studio on the same box) loads or unloads, and so do our own
 * models. Fit labels and the decision to unload a model to make room both
 * need the figure as it is now. Cached for `maxAgeMs` and shared between
 * concurrent callers, so a screen polling every second spawns at most one
 * listing at a time. `force` always starts a listing after the call — what a
 * caller needs right after unloading a model, when an older listing still in
 * flight would describe the memory before the unload.
 *
 * Only `freeBytes` changes: the device set, and which of them are active, are
 * fixed for the router's life (changing them restarts it). A listing that
 * comes back empty is a failed listing, not a machine that lost its GPUs, and
 * is ignored. Attach mode re-reads the sidecar's file, which is only as fresh
 * as the sidecar's own start.
 */
export function remeasureDevices(opts: { maxAgeMs?: number; force?: boolean } = {}): Promise<void> {
  const maxAgeMs = opts.maxAgeMs ?? 10_000;
  const started = opts.force
    ? (measuring ?? Promise.resolve()).then(doRemeasure, doRemeasure)
    : measuring ?? (Date.now() - measuredAt < maxAgeMs ? null : doRemeasure());
  if (!started) return Promise.resolve();
  if (started === measuring) return started;
  // Compare against the promise actually stored. Comparing against `started`
  // — which is not what `measuring` holds — never matched, so `measuring` was
  // never cleared and every later call returned the first measurement's
  // settled promise: the figures froze at the first listing. Found in review.
  const tracked: Promise<void> = started.finally(() => { if (measuring === tracked) measuring = null; });
  measuring = tracked;
  return started;
}

async function doRemeasure(): Promise<void> {
  const mode = getLlamaMode();
  if (mode === "attach") {
    await refreshAttachHealth();
    measuredAt = Date.now();
    return;
  }
  const runtime = st.runtime;
  if (mode !== "managed" || !runtime || st.flavour === "cpu" || st.devices.length === 0) return;
  const { devices: fresh, error } = await listDevices(runtime.bin);
  measuredAt = Date.now();
  // A cut-off listing keeps the last figures rather than half-updating them.
  if (error !== null || fresh.length === 0) return;
  const byName = new Map(fresh.map((d) => [d.name, d]));
  st.devices = st.devices.map((d) => {
    const now = byName.get(d.name);
    return now ? { ...d, freeBytes: now.freeBytes } : d;
  });
}

// ── Where a model's weights go, as llama.cpp says ───────────────────────────

/**
 * What a weight measurement depends on besides the files: the build that
 * measures (llama.cpp decides which tensors stay on the host) and the devices
 * it measures for. A measurement taken under another context is not shown as
 * this one's (weight-report.ts keys its cache by `key`).
 */
export interface FitToolContext {
  key: string;
  devices: string[] | "none";
}

/** The context weights are measured in now, or null when nothing can measure
 * them: no build installed or chosen, or a build that found no device to use. */
export function fitToolContext(): FitToolContext | null {
  const mode = getLlamaMode();
  if (mode === "off") return null;
  const devices = st.activeDevices;
  if (devices !== "none" && devices.length === 0) return null;
  if (mode === "attach") return attachVersion ? { key: `attach:${attachVersion}`, devices } : null;
  const rt = st.runtime;
  if (!rt) return null;
  return { key: `${rt.key}@${rt.sha256 ?? rt.version ?? ""}`, devices };
}

export type FitToolOutcome =
  | { ok: true; stdout: string }
  | { ok: false; reason: "no-fit-tool" | "cannot-load" | "not-sandboxed" | "measure-failed"; detail: string };

/**
 * Why llama.cpp could not load a model, in its own words — `unknown
 * pre-tokenizer type: 'qwen4'` from a build older than the model — or null
 * when it said nothing of the kind. The words come partly from the model's
 * header, so they are capped and stripped of control characters.
 */
export function loadRefusal(stderr: string): string | null {
  const said = /error loading model: (.+)$/m.exec(stderr)?.[1];
  if (!said) return null;
  // eslint-disable-next-line no-control-regex
  return said.replace(/^error loading model [a-z ]+: /, "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 160) || null;
}

/**
 * A failed run as the outcome it is. Only a refusal about the model itself
 * (its architecture, vocabulary, tensors) is `cannot-load`, which stands for
 * the build; one about reaching the file (missing, unreadable, cut short: a
 * download removed mid-measure) is `measure-failed`, tried again later.
 *
 * Judged on the whole of stderr, not the refusal: for a file it cannot open,
 * llama.cpp says why only on gguf's own line ("failed to open GGUF file '…'
 * (No such file or directory)"), and its "error loading model" line then
 * reads just "llama_model_loader: failed to load model from <path>".
 */
export function failedRun(stderr: string, fallback: string): FitToolOutcome {
  const refusal = loadRefusal(stderr);
  if (refusal && !/failed to open|no such file|not permitted|permission denied|not within the file bounds|unexpected end/i.test(stderr)) {
    return { ok: false, reason: "cannot-load", detail: refusal };
  }
  return { ok: false, reason: "measure-failed", detail: (refusal ?? lastLine(stderr) ?? fallback).slice(0, 300) };
}

// ── The sandbox llama-fit-params runs in ────────────────────────────────────

export type FitSandbox = "sandbox-exec" | "bwrap" | null;

let sandboxProbe: Promise<FitSandbox> | null = null;
let sandboxKnown: FitSandbox | undefined;

/**
 * Test seam (`LOXAIC_TEST_FIT_SANDBOX`, or a file holding the word, re-read
 * at every call so an e2e spec can flip it): `skip` runs the tool unwrapped
 * as if sandboxed (the fake tool is a Node script, which a sandbox that
 * allows one executable cannot start); `none` behaves as a machine with no
 * sandbox. Unset in production.
 */
function sandboxSeam(): "skip" | "none" | null {
  const raw = process.env.LOXAIC_TEST_FIT_SANDBOX;
  if (!raw) return null;
  let word = raw;
  if (raw.includes("/")) {
    try {
      word = readFileSync(raw, "utf8").trim();
    } catch {
      return null;
    }
  }
  return word === "skip" || word === "none" ? word : null;
}

/**
 * Which sandbox this machine can run `llama-fit-params` in, asked once:
 * macOS's `sandbox-exec`, or Linux's bubblewrap where it is installed and
 * unprivileged namespaces are allowed. Null where there is none (Windows,
 * Linux without bwrap, attach mode, whose tool runs in the sidecar), and then
 * a quant nobody has downloaded is measured only when an admin asks.
 */
export function probeFitSandbox(): Promise<FitSandbox> {
  sandboxProbe ??= (async (): Promise<FitSandbox> => {
    const tryRun = (cmd: string, args: string[]) =>
      new Promise<boolean>((resolve) => {
        try {
          execFile(cmd, args, { timeout: 10_000, windowsHide: true }, (err) => { resolve(!err); });
        } catch {
          resolve(false);
        }
      });
    if (process.platform === "darwin") {
      return (await tryRun("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])) ? "sandbox-exec" : null;
    }
    if (process.platform === "linux") {
      return (await tryRun("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "--die-with-parent", "--", "/bin/true"])) ? "bwrap" : null;
    }
    return null;
  })().then((found) => {
    sandboxKnown = found;
    return found;
  });
  return sandboxProbe;
}

/** The sandbox as far as it is known now: undefined until the probe has
 * answered. Attach mode has none here (its tool runs in the sidecar). */
export function fitSandboxNow(): FitSandbox | undefined {
  const seam = sandboxSeam();
  if (seam === "none" || getLlamaMode() === "attach") return null;
  if (seam === "skip") return "sandbox-exec";
  return sandboxKnown;
}

/** A path safe to put in a sandbox profile string. */
function profilePath(p: string): string {
  if (/["\\\n]/.test(p)) throw new Error("A path the sandbox would read cannot be quoted safely.");
  return p;
}

/**
 * The command that runs `bin` with `args` inside the sandbox: no network, no
 * new processes, no file writes, and nothing under the home directory except
 * the build and `readDirs` (the model's or stub's directory) — so a header
 * crafted against llama.cpp's parser has nothing to reach and nowhere to send
 * it. Measured identical to an unwrapped run on Metal.
 */
export function sandboxedCommand(kind: Exclude<FitSandbox, null>, bin: string, args: string[], readDirs: string[]): { cmd: string; args: string[] } {
  const home = os.homedir();
  const binDir = path.dirname(bin);
  if (kind === "sandbox-exec") {
    const allowRead = [binDir, ...readDirs].map((d) => `(subpath "${profilePath(d)}")`).join(" ");
    const profile =
      "(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (literal \"/dev/null\"))" +
      `(deny process-fork)(deny process-exec)(allow process-exec (literal "${profilePath(bin)}"))` +
      `(deny file-read* (subpath "${profilePath(home)}"))(allow file-read* ${allowRead})`;
    return { cmd: "/usr/bin/sandbox-exec", args: ["-p", profile, bin, ...args] };
  }
  const binds = [binDir, ...readDirs].flatMap((d) => ["--ro-bind", d, d]);
  return {
    cmd: "bwrap",
    args: [
      "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", home,
      ...binds, "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--", bin, ...args,
    ],
  };
}

const FIT_TOOL_TIMEOUT_MS = 60_000;
const FIT_TOOL_MAX_BUFFER = 4 * 1024 * 1024;

/** The arguments every measurement runs with. The context length is the
 * smallest that loads: only the weight column is read, and KV comes from
 * shape.ts. */
function fitToolArgs(modelPath: string, devices: string[] | "none"): string[] {
  const placement = devices === "none" ? ["--device", "none", "--n-gpu-layers", "0"] : ["--device", devices.join(","), "--n-gpu-layers", "all"];
  return ["-m", modelPath, "--fit-print", "on", "-c", "512", ...placement];
}

/**
 * Ask llama.cpp's own `llama-fit-params --fit-print on` where a model's
 * weights go, per device. It loads the model in the no-alloc pass llama.cpp's
 * `--fit` uses, reading the header and no tensor data, so the model can be a
 * sparse stub of a file not downloaded (weight-report.ts). The tool ships
 * beside `llama-server` in every release archive; a build without it is
 * `no-fit-tool`. In attach mode the sidecar runs it (infra/docker/llama-router.sh).
 */
export async function runFitTool(
  modelPath: string,
  ctx: FitToolContext,
  opts: { readDirs: string[]; unsandboxed: "allowed" | "refused" },
): Promise<FitToolOutcome> {
  if (getLlamaMode() === "attach") {
    if (opts.unsandboxed === "refused") return { ok: false, reason: "not-sandboxed", detail: "The sidecar runs the tool without a sandbox." };
    return runFitToolInSidecar(modelPath);
  }
  const rt = st.runtime;
  if (!rt) return { ok: false, reason: "no-fit-tool", detail: "No llama.cpp build is installed." };
  // `llama-server` → `llama-fit-params`, `.exe` kept; the fake runtime's
  // `fake-llama-server.mjs` → `fake-llama-fit-params.mjs` the same way.
  const bin = path.join(path.dirname(rt.bin), path.basename(rt.bin).replace("llama-server", "llama-fit-params"));
  const seam = sandboxSeam();
  const kind = seam === "skip" ? null : seam === "none" ? null : await probeFitSandbox();
  if (!kind && seam !== "skip" && opts.unsandboxed === "refused") {
    return { ok: false, reason: "not-sandboxed", detail: "This machine has no sandbox to run llama-fit-params in." };
  }
  let command: { cmd: string; args: string[] };
  try {
    command = kind ? sandboxedCommand(kind, bin, fitToolArgs(modelPath, ctx.devices), opts.readDirs) : { cmd: bin, args: fitToolArgs(modelPath, ctx.devices) };
  } catch (err) {
    return { ok: false, reason: "measure-failed", detail: err instanceof Error ? err.message : String(err) };
  }
  return new Promise((resolve) => {
    try {
      execFile(
        command.cmd,
        command.args,
        { timeout: FIT_TOOL_TIMEOUT_MS, maxBuffer: FIT_TOOL_MAX_BUFFER, windowsHide: true, env: childEnv(bin, "unused"), cwd: path.dirname(bin) },
        (err, stdout, stderr) => {
          const e = err as (Error & { code?: unknown; killed?: boolean }) | null;
          if (e?.code === "ENOENT") resolve({ ok: false, reason: "no-fit-tool", detail: "This llama.cpp build has no llama-fit-params." });
          else if (e) resolve(failedRun(stderr, e.message));
          else resolve({ ok: true, stdout });
        },
      );
    } catch (err) {
      resolve({ ok: false, reason: "no-fit-tool", detail: notRunnable(err) });
    }
  });
}

function lastLine(text: string): string | null {
  return text.split("\n").map((l) => l.trim()).filter((l) => l.length > 0).at(-1) ?? null;
}

/** Where the server and the sidecar exchange measurement requests: the shared
 * volume, beside the preset. */
export function fitRequestDir(): string {
  return path.join(path.dirname(presetPath()), "fit-requests");
}

/**
 * Attach mode: the sidecar holds the build, so the request goes through the
 * shared volume. The request names only a path relative to that volume; the
 * sidecar builds every argument itself (devices from the preset it reads), so
 * nothing written here becomes a flag.
 */
async function runFitToolInSidecar(modelPath: string): Promise<FitToolOutcome> {
  const root = path.dirname(presetPath());
  const rel = path.relative(root, modelPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { ok: false, reason: "measure-failed", detail: "The model is outside the shared volume." };
  const dir = fitRequestDir();
  await mkdir(dir, { recursive: true });
  const id = randomBytes(8).toString("hex");
  const req = path.join(dir, `${id}.req`);
  const out = path.join(dir, `${id}.out`);
  await writeFile(`${req}.tmp`, `${rel.split(path.sep).join("/")}\n`);
  await rename(`${req}.tmp`, req);
  const deadline = Date.now() + FIT_TOOL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const text = await readFile(out, "utf8").catch(() => null);
    if (text !== null) {
      await rm(out, { force: true }).catch(() => undefined);
      return sidecarOutcome(text);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  // Gone either way: unread, or answered too late for anyone to read. The
  // sidecar also sweeps anything older than this deadline.
  await rm(req, { force: true }).catch(() => undefined);
  await rm(out, { force: true }).catch(() => undefined);
  return { ok: false, reason: "measure-failed", detail: "The llama.cpp sidecar did not answer. Is it running the full image (infra/docker/llama-router.sh)?" };
}

/** The sidecar's answer: `status <n>` on the first line (the tool's exit
 * status, or `missing` when the image has no tool), then its stdout, then —
 * after a `--- stderr` line — what it printed there. */
export function sidecarOutcome(text: string): FitToolOutcome {
  const [first, ...rest] = text.split("\n");
  const status = /^status (\S+)$/.exec(first.trim())?.[1];
  const body = rest.join("\n");
  const cut = body.indexOf("\n--- stderr\n");
  const stdout = cut >= 0 ? body.slice(0, cut) : body;
  const stderr = cut >= 0 ? body.slice(cut + "\n--- stderr\n".length) : "";
  if (status === "missing") return { ok: false, reason: "no-fit-tool", detail: "The llama.cpp sidecar's image has no llama-fit-params." };
  if (status === "0") return { ok: true, stdout };
  return failedRun(stderr, `llama-fit-params exited with status ${status ?? "unknown"} in the sidecar.`);
}

async function waitForHealth(port: number, child: ChildProcess, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${String(port)}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** Live router processes, killed synchronously if this process exits without
 * a clean shutdown — a router outliving the server would hold the GPU with
 * nothing able to reach it (its port and key die with us). */
const live = new Set<ChildProcess>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const c of live) {
      try {
        c.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  });
}

// ── A router left by a previous process ────────────────────────────────────

function pidFile(): string {
  return path.join(path.dirname(presetPath()), "router.pid");
}

/**
 * Stop a router a previous server process left running. The exit hook above
 * covers a clean exit and a crash, but not SIGKILL — the desktop supervisor's
 * last resort after ten seconds — and an orphaned router holds the GPU with
 * nothing able to reach it (its port and key died with the parent).
 *
 * Only a process whose command line shows it is *our* router is touched:
 * `llama-server` started with this install's preset file. A pid is reused, and
 * killing whatever now holds it would be far worse than a leaked router.
 */
async function reapStaleRouter(): Promise<void> {
  if (process.platform === "win32") return;
  let pid: number;
  try {
    pid = Number((await readFile(pidFile(), "utf8")).trim());
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 1) return;
  const command = await new Promise<string>((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "command="], { timeout: 3000 }, (err, stdout) => {
      resolve(err ? "" : stdout);
    });
  });
  if (!command.includes("--models-preset") || !command.includes(presetPath())) return;
  try {
    process.kill(pid, "SIGKILL");
    console.warn(`[llama] stopped a llama.cpp router (pid ${String(pid)}) left running by a previous server process`);
  } catch {
    // already gone
  }
}

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A router that dies this soon after starting counts toward giving up. */
const FAST_FAIL_MS = 30_000;
const MAX_FAST_FAILS = 5;
let fastFails = 0;
let restartTimer: NodeJS.Timeout | null = null;

async function spawnRouter(runtime: InstalledRuntime): Promise<void> {
  const port = await freePort();
  const apiKey = randomBytes(24).toString("hex");
  // `--models-max 0`: the router never unloads a model on its own. It evicts
  // by count, least recently used, with no notion of a pinned model — so
  // Loxaic decides what to unload, by memory (room.ts).
  const args = [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--models-preset", presetPath(),
    "--models-max", "0",
  ];
  generation += 1;
  st.state = "starting";
  st.reason = null;
  routerLog ??= openRouterLog(routerLogPath());
  // One line per start, so a run's timings can be matched to the build and
  // devices that produced them.
  routerLog.write(`=== llama-server ${runtime.tag} (${runtime.flavour}) starting on port ${String(port)}\n`);
  const child = spawn(runtime.bin, args, {
    env: childEnv(runtime.bin, apiKey),
    cwd: path.dirname(runtime.bin),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  installExitHook();
  live.add(child);
  if (child.pid) void writeFile(pidFile(), String(child.pid)).catch(() => undefined);
  child.stdout.setEncoding("utf8").on("data", (c: string) => { recordLog(c, "stdout"); });
  child.stderr.setEncoding("utf8").on("data", (c: string) => { recordLog(c, "stderr"); });
  const startedAt = Date.now();
  // Whether this start is of a build an admin chose over the bundled one,
  // and whether it ever answered: see the exit handler.
  const chosen = getRuntimeSelection().selected.kind !== "bundled";
  let cameUp = false;
  st.child = child;
  st.port = port;
  st.apiKey = apiKey;

  child.once("exit", (code, signal) => {
    live.delete(child);
    if (st.child !== child) return;
    // Its models went with it.
    placements.ports.clear();
    placements.byName.clear();
    st.child = null;
    st.port = null;
    st.apiKey = null;
    if (st.stopping) return;
    void import("./slot-store.ts").then((m) => { m.recordRouterGone("crash"); });
    const why = explainRouterExit(logTail.slice(-40), code, signal);
    console.error(`[llama] router stopped: ${why}`);
    if (chosen && !cameUp) {
      // A build the admin chose that never answered is not retried. The
      // retries below are for a router that was working and stopped; this one
      // most likely refuses something Loxaic asks of it (a setting it does
      // not know ends llama.cpp at boot), which trying again cannot change.
      // It stays failed, with the reason, until the admin picks another
      // version or switches back to the bundled one — never by itself.
      restart = null;
      st.state = "error";
      st.reason = why;
      return;
    }
    fastFails = Date.now() - startedAt < FAST_FAIL_MS ? fastFails + 1 : 1;
    if (fastFails >= MAX_FAST_FAILS) {
      restart = null;
      st.state = "error";
      st.reason = `${why} It failed ${String(fastFails)} times in a row, so it will not be restarted automatically — fix the cause and press Restart.`;
      return;
    }
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (fastFails - 1));
    st.state = "starting";
    st.reason = `${why} Restarting in ${String(Math.round(delay / 1000))} s.`;
    restart = { phase: "starting", cause: "crashed", startedAt: Date.now() };
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (st.stopping || !st.runtime) return;
      void spawnRouter(st.runtime).catch((e: unknown) => {
        restart = null;
        st.state = "error";
        st.reason = e instanceof Error ? e.message : String(e);
      });
    }, delay);
    restartTimer.unref();
  });
  child.once("error", (err) => {
    recordLog(`E spawn: ${err.message}\n`);
  });

  if (await waitForHealth(port, child)) {
    cameUp = true;
    if (st.child === child) {
      st.state = "running";
      st.reason = null;
      const pass = restart;
      if (pass) pass.phase = "loading-pinned";
      void keepPinnedLoaded().finally(() => {
        if (restart === pass) restart = null;
      });
      // Only now is it safe to delete older builds: this one demonstrably runs.
      if (runtime.key !== "override") void pruneRuntimes(runtime).catch(() => undefined);
    }
  } else if (st.child === child && child.exitCode === null) {
    // Up but never healthy: treat as a failure the exit handler reports.
    child.kill("SIGKILL");
  }
}

async function stopChild(): Promise<void> {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = null;
  const child = st.child;
  if (!child) return;
  st.stopping = true;
  await new Promise<void>((resolve) => {
    const kill = setTimeout(() => { child.kill("SIGKILL"); }, 10_000);
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.kill("SIGTERM");
  });
  st.child = null;
  st.port = null;
  st.apiKey = null;
  st.stopping = false;
}

/** The admin's device choice, narrowed to devices that exist; the default set
 * when there is none. */
function chosenDevices(devices: RuntimeDevice[]): string[] {
  const known = new Set(devices.map((d) => d.name));
  const chosen = getLocalModelsSettings().devices?.filter((d) => known.has(d)) ?? [];
  return chosen.length > 0 ? chosen : defaultDevices(devices);
}

/** How long saving the slots may hold up a restart, and a shutdown (which a
 * service manager will not wait long for). */
const RESTART_SAVE_BUDGET_MS = 120_000;
/** How long saving may hold up a settings reload, which an admin's Save waits on. */
const RELOAD_SAVE_BUDGET_MS = 120_000;
const SHUTDOWN_SAVE_BUDGET_MS = 30_000;

let ensuring: Promise<void> | null = null;
/** A restart asked for while an attempt was already running, run once that
 * one ends — shared by every caller who asks in the meantime. */
let queuedRestart: Promise<void> | null = null;

/**
 * Make the managed runtime run: detect the hardware, install the pinned build
 * if needed, find its devices, write the preset and start the router.
 * Concurrent callers share one attempt; a running router is left alone.
 *
 * Never falls back to the CPU. A backend that resolves to nothing ends in
 * `needs-gpu` with the reason, which is where the admin screen offers CPU as
 * an explicit, warned choice.
 */
export function ensureRuntime(opts: { restart?: boolean } = {}): Promise<void> {
  if (ensuring) {
    if (!opts.restart) return ensuring;
    // A restart answers settings written *after* the running attempt read
    // them, so handing back that attempt would drop it: switching to the CPU
    // and straight back to Automatic left the CPU running with Automatic
    // selected, because the headline says "CPU" as soon as the attempt starts
    // and the second switch landed while it was still going.
    if (getLlamaMode() === "managed") restart = { phase: "stopping", cause: "requested", startedAt: Date.now() };
    queuedRestart ??= ensuring
      .catch(() => undefined)
      .then(() => {
        queuedRestart = null;
        return ensureRuntime({ restart: true });
      });
    return queuedRestart;
  }
  if (opts.restart && getLlamaMode() === "managed") {
    // A queued restart keeps the time it was asked for.
    const since = restart?.cause === "requested" ? restart.startedAt : Date.now();
    restart = { phase: "stopping", cause: "requested", startedAt: since };
  }
  const pass = restart;
  ensuring = doEnsure(opts).finally(() => {
    ensuring = null;
    // Anything short of a running router ends the restart here: the state and
    // its reason say what happened. A running one ends it once its pinned
    // models are back (spawnRouter).
    if (restart === pass && st.state !== "running") restart = null;
  });
  return ensuring;
}

async function doEnsure(opts: { restart?: boolean }): Promise<void> {
  if (getLlamaMode() !== "managed") return;
  if (!opts.restart && (st.state === "running" || st.state === "starting") && st.child) return;
  if (opts.restart) {
    fastFails = 0;
    // A restart keeps the build unless the selection changed it, and every
    // model's cache identity with it: save what the slots hold first. One that
    // does change the build fails the identity check at restore and is dropped.
    if (st.child) {
      const store = await import("./slot-store.ts");
      await store.saveLoadedModels(Date.now() + RESTART_SAVE_BUDGET_MS);
      store.recordRouterGone("restart");
    }
    await stopChild();
    if (restart) restart.phase = "starting";
    // A deliberate Restart re-detects: the error it may be answering says
    // "install the Vulkan loader and restart the runtime", and a cached
    // detection would render the identical error back.
    st.hardware = null;
  }
  const settings = getLocalModelsSettings();
  st.hardware ??= await detectHardware();
  const { selected } = getRuntimeSelection();

  let flavour: BuildFlavour | null;
  if (selected.kind === "custom") {
    // A third-party build runs on the backend it was made for, which the
    // admin named when adding it. Choosing a CPU build was acknowledged then.
    const build = findCustomBuild(selected.id);
    if (!build) {
      st.runtime = null;
      st.state = "error";
      st.reason = "The third-party llama.cpp build that was chosen is no longer in the list.";
      return;
    }
    flavour = customFlavour(build.backend);
  } else {
    flavour = resolveFlavour(settings.backend, st.hardware);
    if (settings.backend === "cpu" && !settings.cpuAcknowledged) flavour = null;
  }
  st.flavour = flavour;
  if (flavour === null) {
    // Nothing runs, so nothing was listed: drop the previous run's devices,
    // or the admin screen goes on offering a GPU that is no longer there and
    // the CPU warning names it as the one being left unused.
    st.devices = [];
    st.activeDevices = [];
    st.runtime = null;
    st.state = "needs-gpu";
    st.reason = st.hardware.reason ?? "No supported GPU was found.";
    return;
  }

  // The test seam stands in for the bundled build only, so the same harness
  // can install and run a chosen one.
  const override = selected.kind === "bundled" ? binOverride() : null;
  let runtime: InstalledRuntime | null;
  if (override) {
    runtime = {
      key: "override",
      tag: RUNTIME_MANIFEST.tag,
      flavour,
      dir: path.dirname(override),
      bin: override,
      source: "bundled",
      pinned: false,
      sha256: null,
      version: null,
    };
  } else {
    runtime = await installedForSelection(selected, flavour);
    if (!runtime) {
      // Not on disk for this backend: the first install, an upgrade of the
      // bundled build, or a chosen release whose other backend is now wanted.
      st.runtime = null;
      st.state = "installing";
      st.reason = null;
      st.installProgress = { doneBytes: 0, totalBytes: 0 };
      try {
        runtime = await installSelection(selected, flavour, (p) => { st.installProgress = p; });
      } catch (err) {
        st.state = "error";
        st.reason = err instanceof Error ? err.message : String(err);
        return;
      } finally {
        st.installProgress = null;
      }
    }
    if (runtime.version === undefined) {
      const { version, failure } = await reportedVersion(runtime.bin);
      if (failure !== null && selected.kind !== "bundled") {
        // Not recorded: the next start asks again, after whatever was missing
        // has been installed.
        st.runtime = null;
        st.devices = [];
        st.activeDevices = [];
        st.state = "error";
        st.reason = `This build of llama.cpp could not be run on this machine: ${failure}`;
        return;
      }
      await recordRuntimeVersion(runtime, version);
    }
  }
  st.runtime = runtime;
  await refreshOptions(runtime.bin);
  await refreshGpuJobLimit();

  const listed = await listDevices(runtime.bin);
  st.devices = listed.devices;
  measuredAt = Date.now();
  if (flavour === "cpu") {
    st.activeDevices = "none";
  } else {
    if (listed.error !== null) {
      // Starting on part of the list would load models onto some of the GPUs.
      st.activeDevices = [];
      st.state = "error";
      st.reason = listed.error;
      return;
    }
    st.activeDevices = chosenDevices(st.devices);
    if (st.devices.length === 0) {
      // The build started but found no GPU of its kind — a missing driver, or
      // the wrong backend for this card. Running anyway would silently put
      // every model on the CPU, which is exactly what must never happen
      // without the admin choosing it.
      st.state = "error";
      st.reason =
        `The ${flavour} build of llama.cpp found no GPU it can use. ` +
        (flavour === "vulkan"
          ? "Check the GPU driver and the Vulkan loader, or pick another backend."
          : "Check the GPU driver, or pick another backend.");
      return;
    }
  }

  lastSections = new Map();
  // A fresh router has nothing loaded to restore; only pinned models come
  // back after a restart (a restart is often how an admin gets out of a bad
  // load).
  endDeferredReload();
  await syncPreset();
  await reapStaleRouter();
  await spawnRouter(runtime);
  // A new build or device set is a new measuring context: measure the
  // downloaded models in it now rather than when a screen first asks.
  void import("./weight-report.ts").then((m) => m.measureReadyRows()).catch(() => undefined);
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

/**
 * Called once at boot. Starts a router that was set up before; installs the
 * pinned build unprompted only when a previous build existed (an upgrade of
 * something the admin already chose), never on a machine that has never had
 * one — that first install waits for an admin to open the screen.
 */
export async function bootLocalRuntime(log: (m: string) => void): Promise<void> {
  const mode = getLlamaMode();
  if (mode === "off") {
    st.state = "off";
    return;
  }
  if (mode === "attach") {
    await ensureAttachKey().catch((e: unknown) => { log(`Could not write the router key: ${String(e)}`); });
    await refreshAttachHealth();
    attachTimer = setInterval(() => { void refreshAttachHealth(); }, 15_000);
    attachTimer.unref();
    await syncPreset().catch((e: unknown) => { log(`Could not write the llama.cpp preset: ${String(e)}`); });
    void import("./weight-report.ts").then((m) => m.measureReadyRows()).catch(() => undefined);
    return;
  }
  // Under MOCK_INFERENCE the built-in provider is served by the mock, so a
  // real llama.cpp would only hold the GPU for nothing; the fake router the
  // e2e lane points at (`LOXAIC_LLAMA_SERVER_BIN`) is the one exception.
  if (process.env.MOCK_INFERENCE === "true" && !binOverride()) return;
  if (binOverride() || (await anyRuntimeInstalled())) {
    await ensureRuntime();
    if (st.state === "running") log(`llama.cpp ${st.runtime?.tag ?? RUNTIME_MANIFEST.tag} (${String(st.flavour)}) is running`);
    else if (st.reason) log(`llama.cpp is not running: ${st.reason}`);
  }
}

/**
 * Re-read what can change behind this server's back — in attach mode, the
 * sidecar's health and its device list. Called when an admin opens the screen,
 * so it shows the state now rather than as of the last 15-second tick.
 */
export async function refreshRuntimeState(): Promise<void> {
  if (getLlamaMode() === "attach") await refreshAttachHealth();
}

async function refreshAttachHealth(): Promise<void> {
  try {
    const text = await readFile(path.join(path.dirname(presetPath()), "router-devices.txt"), "utf8");
    st.devices = parseDeviceList(text);
    st.activeDevices = st.devices.length > 0 ? chosenDevices(st.devices) : "none";
    attachDevicesKnown = true;
  } catch {
    attachDevicesKnown = false;
  }
  try {
    // Written by infra/docker/llama-router.sh from the sidecar's own build.
    const text = await readFile(path.join(path.dirname(presetPath()), "router-version.txt"), "utf8");
    attachVersion = /^version:\s*(.+)$/m.exec(text)?.[1].trim().slice(0, 80) ?? null;
  } catch {
    attachVersion = null;
  }
  const before = options;
  try {
    // Written by infra/docker/llama-router.sh from the sidecar's own build.
    const text = await readFile(path.join(path.dirname(presetPath()), "router-help.txt"), "utf8");
    const list = parseHelp(text);
    options = list.groups.length > 0 ? { list, bin: "attach", mtimeMs: 0 } : null;
  } catch {
    options = null;
  }
  // The sidecar said what it takes after the preset was written without the
  // extra options it could not check: write them now.
  if (!before && options) void syncPreset().catch(() => undefined);
  const ep = routerEndpoint();
  if (!ep) {
    attachHealthy = false;
    return;
  }
  try {
    const res = await fetch(`${ep.nativeRoot}/health`, { signal: AbortSignal.timeout(2000) });
    attachHealthy = res.ok;
  } catch {
    attachHealthy = false;
  }
}

export async function stopLocalRuntime(): Promise<void> {
  if (attachTimer) clearInterval(attachTimer);
  attachTimer = null;
  endDeferredReload();
  // A shutdown is usually an update or a reboot: the next start loads the same
  // build, and a saved conversation goes back in at its next turn.
  if (st.child) await (await import("./slot-store.ts")).saveLoadedModels(Date.now() + SHUTDOWN_SAVE_BUDGET_MS).catch(() => undefined);
  await stopChild();
}

export function runtimeView(): RuntimeView {
  const mode = getLlamaMode();
  const settings = getLocalModelsSettings();
  const gpuAvailable =
    st.devices.length > 0 ? true : Boolean(st.hardware && (st.hardware.flavour !== null || st.hardware.gpus.length > 0));
  let state = st.state;
  let reason = st.reason;
  if (mode === "off") {
    state = "off";
    reason = "LLAMA_MODE is off.";
  } else if (mode === "attach") {
    state = attachHealthy === null ? "starting" : attachHealthy ? "running" : "error";
    reason = attachHealthy === false ? routerUnavailableReason() : null;
    if (attachDevicesKnown && st.devices.length === 0 && state === "running") {
      reason =
        "The llama.cpp container cannot see a GPU, so models run on the CPU. Start it with the Compose override for your GPU (docker-compose.vulkan.yml, .cuda.yml or .rocm.yml).";
    }
  }
  const chosen = getRuntimeSelection();
  const sel = chosen.selected;
  const custom = sel.kind === "custom" ? findCustomBuild(sel.id) : null;
  const tag = sel.kind === "official" ? sel.tag : sel.kind === "bundled" ? RUNTIME_MANIFEST.tag : null;
  const version: RuntimeVersionView = {
    kind: mode === "attach" ? "external" : sel.kind,
    tag: mode === "attach" ? null : tag,
    name: custom?.name ?? null,
    reported: mode === "managed" ? (st.runtime?.version ?? null) : null,
    bundledTag: RUNTIME_MANIFEST.tag,
    bundledNewer: mode === "managed" && sel.kind === "official" && olderTag(sel.tag, RUNTIME_MANIFEST.tag),
    canRevert: mode === "managed" && sel.kind !== "bundled" && !chosen.envPinned,
    envPinned: chosen.envPinned,
    customAllowed: chosen.customAllowed,
  };
  return {
    mode,
    state,
    reason: reason ?? lastReloadError,
    installProgress: st.installProgress,
    // Kept for clients from before `version`: what the card names after
    // "llama.cpp".
    tag: tag ?? custom?.name ?? RUNTIME_MANIFEST.tag,
    version,
    versionDownloads: mode === "managed" ? versionDownloads() : [],
    backend: settings.backend,
    flavour: st.flavour,
    hardware: st.hardware,
    devices: st.devices,
    activeDevices: st.activeDevices,
    gpuAvailable: mode === "attach" && attachDevicesKnown ? st.devices.length > 0 : gpuAvailable,
    cpuActive: st.flavour === "cpu" || (mode === "attach" && attachDevicesKnown && st.devices.length === 0),
    recentErrors: recentErrors(),
    // Node reads MemAvailable on Linux: memory the kernel would hand over,
    // page cache included, not just what is idle.
    hostMemory: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    restart: mode === "managed" && restart ? { phase: restart.phase, cause: restart.cause, startedAt: new Date(restart.startedAt).toISOString() } : null,
    extraOptions: getRouterExtraOptions(),
    extraOptionsSkipped: skippedExtraOptions(getRouterExtraOptions()),
    optionsUnavailable: optionsUnavailableReason(),
    // Only Vulkan: amdgpu's `lockup_timeout` is the DRM scheduler's job
    // timeout, and only work submitted through amdgpu's command submission is
    // timed by it, which is what RADV does. ROCm's compute goes to user-mode
    // queues managed by amdkfd, which that scheduler never sees, so the limit
    // does not apply to it and warning a ROCm host about it would be wrong.
    gpuJobLimit: mode === "managed" && st.flavour === "vulkan" ? gpuJobLimitView(gpuJobLimit()) : null,
  };
}

/**
 * The memory models are measured against for the fit label: the active
 * devices' total once a runtime has listed them, the hardware guess before
 * that (the same "GPUs of 4 GB or more" rule the default device set uses), and
 * system RAM when the backend is — or can only be — the CPU.
 */
export function offloadMemory(): { bytes: number | null; cpu: boolean } {
  const settings = getLocalModelsSettings();
  if (st.flavour === "cpu" || (settings.backend === "cpu" && settings.cpuAcknowledged)) {
    return { bytes: os.totalmem(), cpu: true };
  }
  if (st.devices.length > 0) {
    // Free, not total, as llama.cpp listed it at router start — memory another
    // program holds is memory a model cannot use (see defaultDevices).
    const active = st.activeDevices === "none" ? [] : st.activeDevices;
    const devs = active.length > 0 ? st.devices.filter((d) => active.includes(d.name)) : st.devices;
    return { bytes: devs.reduce((n, d) => n + d.freeBytes, 0) || null, cpu: false };
  }
  const hw = st.hardware;
  if (hw?.flavour === null && hw.gpus.length === 0) return { bytes: os.totalmem(), cpu: true };
  const known = (hw?.gpus ?? []).filter((g) => g.memoryBytes !== null);
  if (known.length === 0) return { bytes: null, cpu: false };
  const big = known.filter((g) => (g.memoryBytes ?? 0) >= 4 * 1024 ** 3);
  return { bytes: (big.length > 0 ? big : known).reduce((n, g) => n + (g.memoryBytes ?? 0), 0), cpu: false };
}

/** Whether a model is loaded (or loading) and the built-in provider has a run
 * going — the state in which unloading it would cut a conversation off. */
export async function modelBusy(id: string): Promise<boolean> {
  if (!routerEndpoint()) return false;
  const status = (await routerModelStatuses()).get(id)?.value;
  if (status !== "loaded" && status !== "loading") return false;
  return (await builtinRunsActive()) > 0;
}

/**
 * The flavour an official build would run as on this machine: the admin's
 * backend against the hardware. Not `st.flavour`, which while a third-party
 * build is chosen is that build's own.
 */
export async function officialFlavour(): Promise<BuildFlavour | null> {
  st.hardware ??= await detectHardware();
  const settings = getLocalModelsSettings();
  if (settings.backend === "cpu" && !settings.cpuAcknowledged) return null;
  return resolveFlavour(settings.backend, st.hardware);
}

/** The build the router is running, or was last started with. */
export function runningRuntime(): InstalledRuntime | null {
  return st.child ? st.runtime : null;
}

/** Hardware detection runs once per process; this lets the admin screen show
 * what was found before anything is installed. */
export async function ensureHardwareDetected(): Promise<void> {
  st.hardware ??= await detectHardware();
  if (st.flavour === null && st.state === "not-installed") {
    st.flavour = resolveFlavour(getLocalModelsSettings().backend, st.hardware);
  }
}

/** Test seam: forget everything, stopping a live router first. */
export async function __resetRouterForTest(): Promise<void> {
  await stopLocalRuntime();
  await routerLog?.close();
  routerLog = null;
  Object.assign(st, {
    state: "not-installed",
    reason: null,
    installProgress: null,
    flavour: null,
    hardware: null,
    devices: [],
    activeDevices: [],
    runtime: null,
    child: null,
    port: null,
    apiKey: null,
    stopping: false,
  } satisfies State);
  lastSections = new Map();
  endDeferredReload();
  restart = null;
  placements.ports.clear();
  placements.byName.clear();
  splitters.clear();
  queuedRestart = null;
  lastReloadError = null;
  attachHealthy = null;
  attachDevicesKnown = false;
  attachVersion = null;
  sandboxProbe = null;
  sandboxKnown = undefined;
  fastFails = 0;
  logTail.length = 0;
  options = null;
  optionsError = null;
}

/** Test seam: the live router's pid, to kill it from outside. */
export function __routerPidForTest(): number | null {
  return st.child?.pid ?? null;
}

/** Test seam: pretend the hardware is something else. */
export function __setHardwareForTest(hw: HardwareGuess | null): void {
  st.hardware = hw;
}
