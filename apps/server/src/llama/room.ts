import { listServableModels, type LocalModelRow } from "./catalog.ts";
import { labelFor } from "./fit.ts";
import { availableMemory, footprintBytes, loadedFootprints, refreshMemory, type LoadedFootprint } from "./memory.ts";
import {
  getCacheIdentity,
  loadModel,
  modelKilledWhileLoading,
  modelLoadFailureReason,
  routerEndpoint,
  routerGeneration,
  routerModelStatuses,
  routerModelStatusesOrNull,
  unloadModel,
  waitForModelStatus,
  type RouterModelStatus,
} from "./router.ts";
import { loadFailureMessage } from "./load-failure.ts";
import { getLocalModelsSettings } from "./settings.ts";

/**
 * Which models stay loaded: pinning, and making room.
 *
 * llama.cpp's router can unload by count (`--models-max`), least recently used,
 * and has no notion of a model that must stay — so it is started with
 * `--models-max 0` and never unloads anything itself. Loxaic decides here:
 *
 * - A **pinned** model is always loaded: loaded when it is pinned and again
 *   after every runtime restart or preset reload (`loadPinnedModels`), and
 *   never unloaded to make room.
 * - Before a request for a model that is not loaded, our **unpinned** loaded
 *   models are unloaded, least recently used first, until the new one fits
 *   (`ensureRoom`). A model with a request in flight is never unloaded.
 * - When it still would not fit and pinned models are what is in the way, the
 *   request is refused with `NoRoomError`, which the client shows as a modal
 *   asking for an admin to unpin one. Refused only then: a model that would
 *   not fit an empty GPU either is the admin's download decision, and
 *   llama.cpp's own `--fit` (on by default) may still load it with some
 *   layers on the CPU.
 *
 * Unloading is decided one model at a time on a *re-measured* figure, never on
 * the sum of our estimates: estimates are good enough to label a download and
 * too rough to decide how many of someone's models to throw away.
 */

export interface RoomCandidate {
  id: string;
  displayName: string;
  pinned: boolean;
  /** A request is in flight, or it is still loading: never unloaded. */
  busy: boolean;
  lastUsedAt: number;
  estBytes: number;
}

export type RoomPlan =
  | { kind: "proceed" }
  /** Unload these, in order (least recently used first). */
  | { kind: "evict"; ids: string[] }
  | { kind: "refuse"; blockers: { id: string; displayName: string }[] };

/**
 * What to do before loading a model needing `requiredBytes`. Pure: every input
 * is a measurement taken by the caller.
 *
 * `freeBytes` null means memory is unknown (the CPU, or a runtime that cannot
 * list its devices) — then only the count cap applies. Unloads until the model
 * would comfortably fit (`will-fit`), or until nothing unpinned is left; then
 * refuses only when it still would not fit (`wont-fit`, or the count cap) and
 * a pinned model is loaded.
 */
export function planRoom(input: {
  requiredBytes: number;
  freeBytes: number | null;
  loaded: RoomCandidate[];
  countCap: number;
}): RoomPlan {
  const { requiredBytes, freeBytes, loaded, countCap } = input;
  let available = freeBytes;
  let count = loaded.length;
  const overCap = () => countCap > 0 && count >= countCap;
  const needsRoom = () => overCap() || (available !== null && labelFor(requiredBytes, available) !== "will-fit");
  const evictable = loaded.filter((m) => !m.pinned && !m.busy).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  const ids: string[] = [];
  while (needsRoom() && evictable.length > 0) {
    const m = evictable.shift();
    if (!m) break;
    ids.push(m.id);
    if (available !== null) available += m.estBytes;
    count -= 1;
  }
  const stillBlocked = overCap() || (available !== null && labelFor(requiredBytes, available) === "wont-fit");
  if (stillBlocked) {
    const pinned = loaded.filter((m) => m.pinned);
    if (pinned.length > 0) return { kind: "refuse", blockers: pinned.map((m) => ({ id: m.id, displayName: m.displayName })) };
  }
  return ids.length > 0 ? { kind: "evict", ids } : { kind: "proceed" };
}

/** A model cannot be loaded because pinned models hold the room it needs. */
export class NoRoomError extends Error {
  readonly code = "local_model_no_room" as const;
  constructor(
    readonly modelName: string,
    readonly blockers: { id: string; displayName: string }[],
  ) {
    super(noRoomMessage(modelName, blockers.map((b) => b.displayName)));
    this.name = "NoRoomError";
  }
}

export function noRoomMessage(modelName: string, pinned: string[]): string {
  const list =
    pinned.length <= 1
      ? `"${pinned[0] ?? "another model"}" is`
      : `${pinned.slice(0, -1).map((n) => `"${n}"`).join(", ")} and "${pinned[pinned.length - 1]}" are`;
  const which = pinned.length > 1 ? "one of them" : "it";
  return (
    `"${modelName}" can't be loaded right now: there isn't enough GPU memory on this host while ${list} pinned. ` +
    `Pick a model that is already loaded, or ask an admin to unpin ${which} under Settings > Host models.`
  );
}

// ── Use tracking ────────────────────────────────────────────────────────────

const inFlight = new Map<string, number>();
const lastUsed = new Map<string, number>();

/**
 * Mark a request to `id` as in flight until the returned function is called:
 * a model answering someone is never unloaded to make room. Also records the
 * use, for least-recently-used order.
 */
export function trackRequest(id: string): () => void {
  inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
  lastUsed.set(id, Date.now());
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (inFlight.get(id) ?? 1) - 1;
    if (n <= 0) inFlight.delete(id);
    else inFlight.set(id, n);
    lastUsed.set(id, Date.now());
    // A pinned model that could not be loaded may have been waiting for this
    // one to go idle. Caught: this runs at the end of every request, and a
    // rejection nothing handles terminates the process.
    if (pinErrors.size > 0) {
      void loadPinnedModels().catch((e: unknown) => {
        console.error(`[llama] could not load pinned models: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
  };
}

function candidates(loaded: LoadedFootprint[]): RoomCandidate[] {
  return loaded.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    pinned: m.pinned,
    busy: (inFlight.get(m.id) ?? 0) > 0 || m.status === "loading",
    lastUsedAt: lastUsed.get(m.id) ?? 0,
    estBytes: m.estBytes,
  }));
}

/** Free memory for the plan, or null when unknown — the CPU, where models use
 * system RAM and a count cap is the only measure that applies. */
function planFreeBytes(): number | null {
  const mem = availableMemory();
  return mem.cpu ? null : (mem.breakdown?.freeBytes ?? null);
}

// ── Making room ─────────────────────────────────────────────────────────────

/** Serialises everything that loads or unloads: two sends deciding at once
 * would each see the same free memory and both load into it. */
let chain: Promise<unknown> = Promise.resolve();
function withRoomLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  // A request stopped while it waited must not go on to unload someone's
  // model for an answer nobody wants: the queued work checks first.
  const guarded = () => {
    if (signal?.aborted) return Promise.reject(abortError());
    return fn();
  };
  const next = chain.then(guarded, guarded);
  chain = next.catch(() => undefined);
  return signal ? abortable(next, signal) : next;
}

function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError");
}

/** `p`, or an AbortError as soon as `signal` fires — the wait for the lock
 * can be minutes behind a pinned model loading, and Stop must not be. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { reject(abortError()); };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

const UNLOAD_WAIT_MS = 30_000;
const MAX_EVICTIONS = 16;

/** How long saving a model's caches may hold up its unload. Under the room
 * lock, so every load on the host waits too: a person's Unload, or a request
 * that needs the room. */
const UNLOAD_SAVE_BUDGET_MS = 60_000;

/** Save what `id`'s slots hold (slot-store.ts) before an unload that keeps
 * nothing the cache was computed with. Imported lazily, as router.ts is: the
 * store reaches the run engine for its warm-up. */
async function saveBeforeUnload(id: string, signal?: AbortSignal): Promise<void> {
  const identity = getCacheIdentity(id);
  if (!identity) return;
  const store = await import("./slot-store.ts");
  await store.saveModel(id, identity, { deadline: Date.now() + UNLOAD_SAVE_BUDGET_MS, ...(signal ? { signal } : {}) });
}

/** `id` is about to be unloaded: what its conversations' banners say. */
async function recordUnload(id: string, reason: "unload" | "evicted"): Promise<void> {
  const store = await import("./slot-store.ts");
  store.recordReload(id, reason);
  store.forgetClaims(id);
}

async function servableRow(id: string): Promise<LocalModelRow | null> {
  return (await listServableModels()).find((r) => r.id === id) ?? null;
}

async function isLoaded(id: string): Promise<boolean> {
  const s = (await routerModelStatuses()).get(id)?.value;
  return s === "loaded" || s === "loading";
}

/** How a load this module asked the router for ended. */
export type LoadOutcome =
  | "loaded"
  /** The router says it failed: the model's own output says why. */
  | "failed"
  /** Someone cancelled it (`requestUnload`). */
  | "cancelled"
  /** It is no longer servable: disabled, deleted, or no longer ready. */
  | "withdrawn"
  /** Another router has started since it was asked: nothing is loading it. */
  | "restarted"
  /** The router stopped it without failing it: a reload changed or dropped
   * its section, or an unload reached it. */
  | "stopped"
  /** The router has not answered for `ROUTER_SILENT_MS` and no other has
   * started: down, or crashed and waiting out a backoff. Nothing is loading it. */
  | "unreachable"
  | "timeout";

/**
 * Whether a load the router was asked for is over, and how; null to go on
 * waiting. Pure: every input is read by the caller.
 *
 * Called only after `/models/load` has answered, which the router does once the
 * model reads `loading`. So a model seen loading that the router now lists as
 * neither loading nor loaded has stopped, and nothing will finish it — waiting
 * on it out to the deadline is what held the room lock for ten minutes. One
 * never seen loading is given `STOP_GRACE_MS` first, in case a build answers
 * before it says so. `statuses` null (the router did not answer) says nothing
 * either way, until it has gone on for `ROUTER_SILENT_MS`: a restart starts the
 * next router well within that, and a router that is down must not hold the
 * room lock to the deadline.
 *
 * b12930 lists a load an unload killed as `failed` (a reload lists it
 * afresh), as it does one that failed by itself: `killed`, read from its own
 * output (`killedWhileLoading`), tells them apart.
 */
export function loadWaitVerdict(input: {
  id: string;
  statuses: Map<string, RouterModelStatus> | null;
  servable: boolean;
  restarted: boolean;
  cancelled: boolean;
  seenLoading: boolean;
  waitedMs: number;
  /** How long the router has gone without answering; 0 when it just did. */
  silentMs: number;
  /** The router's output says it killed this model's newest load. */
  killed: boolean;
  expired: boolean;
}): LoadOutcome | null {
  if (input.cancelled) return "cancelled";
  if (input.restarted) return "restarted";
  if (!input.servable) return "withdrawn";
  if (!input.statuses) {
    if (input.silentMs >= ROUTER_SILENT_MS) return "unreachable";
    return input.expired ? "timeout" : null;
  }
  const s = input.statuses.get(input.id);
  if (s?.value === "loaded") return "loaded";
  if (s?.failed && s.value !== "loading") return input.killed ? "stopped" : "failed";
  if (s?.value !== "loading" && (input.seenLoading || input.waitedMs >= STOP_GRACE_MS)) return "stopped";
  return input.expired ? "timeout" : null;
}

const STOP_GRACE_MS = 5000;
export const ROUTER_SILENT_MS = 30_000;
/** How often a wait re-reads whether the model is still servable: a database
 * query, under the room lock, for as long as the load takes. */
const SERVABLE_EVERY_MS = 2000;

/**
 * Ask the router to load `id` and wait for the load to end, under the room
 * lock. A cancel while the router is being asked still waits for the answer's
 * verdict ("cancelled"), so the caller unloads whatever the router started.
 */
async function loadAndWait(
  id: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ outcome: LoadOutcome; status: RouterModelStatus | undefined }> {
  const generation = routerGeneration();
  let unanswered: Error | null = null;
  try {
    await loadModel(id, signal);
  } catch (err) {
    // Cancelled, or the router went away under the request (a restart stops
    // it before the next one starts): the verdict below says which. Anything
    // else is the router refusing the load, in its own words.
    const gone = routerGeneration() !== generation || (await routerModelStatusesOrNull()) === null;
    if (!signal?.aborted && !gone) throw err;
    unanswered = err instanceof Error ? err : new Error(String(err));
  }
  const result = await waitForLoad(id, timeoutMs, generation, signal);
  // No restart came: the router is down, and what the request met says why.
  if (result.outcome === "unreachable" && unanswered) throw unanswered;
  return result;
}

/**
 * Wait for a load this module asked the router for (`loadModel` has answered)
 * to end, under the room lock: see `loadWaitVerdict`. `generation` is the
 * router's when the load was asked; `signal`, a cancel.
 */
async function waitForLoad(
  id: string,
  timeoutMs: number,
  generation: number,
  signal?: AbortSignal,
): Promise<{ outcome: LoadOutcome; status: RouterModelStatus | undefined }> {
  const started = Date.now();
  let seenLoading = false;
  let answeredAt = started;
  let servable = true;
  let servableAt = -Infinity;
  for (;;) {
    const statuses = await routerModelStatusesOrNull();
    const now = Date.now();
    if (statuses) answeredAt = now;
    if (now - servableAt >= SERVABLE_EVERY_MS) {
      servable = (await servableRow(id)) !== null;
      servableAt = now;
    }
    const s = statuses?.get(id);
    const outcome = loadWaitVerdict({
      id,
      statuses,
      servable,
      restarted: routerGeneration() !== generation,
      cancelled: signal?.aborted === true,
      seenLoading,
      waitedMs: now - started,
      silentMs: now - answeredAt,
      killed: s?.failed === true && s.value !== "loading" && modelKilledWhileLoading(id),
      expired: now - started >= timeoutMs,
    });
    if (statuses?.get(id)?.value === "loading") seenLoading = true;
    if (outcome) return { outcome, status: statuses?.get(id) };
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function ensureRoomLocked(row: LocalModelRow, signal?: AbortSignal): Promise<void> {
  const required = footprintBytes(row);
  for (let i = 0; i <= MAX_EVICTIONS; i++) {
    if (signal?.aborted) throw abortError();
    if (await isLoaded(row.id)) return;
    // Always measured now: a load is about to happen, and a listing costs a
    // fraction of one. Estimates and a cached figure both miss what another
    // program did a moment ago.
    await refreshMemory({ force: true });
    const plan = planRoom({
      requiredBytes: required,
      freeBytes: planFreeBytes(),
      loaded: candidates(loadedFootprints()).filter((m) => m.id !== row.id),
      countCap: getLocalModelsSettings().modelsMax,
    });
    if (plan.kind === "proceed") return;
    if (plan.kind === "refuse") throw new NoRoomError(row.displayName, plan.blockers);
    // One at a time: the next decision is made on memory measured after it.
    const victim = plan.ids[0];
    await saveBeforeUnload(victim, signal);
    if (signal?.aborted) throw abortError();
    // The save took time, and the victim may have been asked something since:
    // never unload it under a reply. Decide again on what is idle now.
    if ((inFlight.get(victim) ?? 0) > 0) continue;
    console.log(`[llama] unloading ${victim} to make room for ${row.id}`);
    await recordUnload(victim, "evicted");
    await unloadModel(victim);
    await waitForModelStatus(victim, "unloaded", UNLOAD_WAIT_MS);
  }
}

/**
 * Before a request to `id`: unload unpinned models until it fits, or throw
 * `NoRoomError` when pinned models are in the way. Does nothing for a model
 * that is already loaded, one that is not ours, or with no router. `signal`
 * is the run's: a Stop while this waits ends it with an AbortError.
 */
export async function ensureRoom(id: string, signal?: AbortSignal): Promise<void> {
  if (!routerEndpoint()) return;
  const row = await servableRow(id);
  if (!row || (await isLoaded(id))) return;
  await withRoomLock(() => ensureRoomLocked(row, signal), signal);
}

/**
 * The send-time check: would `id` be refused? Unloads nothing (the run may
 * wait in the queue behind another model's run, which must not lose its model
 * meanwhile) — it only answers the one question whose answer is a modal
 * rather than a failed turn.
 */
export async function checkRoom(id: string): Promise<void> {
  if (!routerEndpoint()) return;
  const row = await servableRow(id);
  if (!row || (await isLoaded(id))) return;
  await refreshMemory({ force: true });
  const plan = planRoom({
    requiredBytes: footprintBytes(row),
    freeBytes: planFreeBytes(),
    // Busy models are not a reason to refuse — they will be idle by the time
    // this run is admitted, so they count as unloadable here.
    loaded: candidates(loadedFootprints())
      .filter((m) => m.id !== id)
      .map((m) => ({ ...m, busy: false })),
    countCap: getLocalModelsSettings().modelsMax,
  });
  if (plan.kind === "refuse") throw new NoRoomError(row.displayName, plan.blockers);
}

/**
 * Would `row` fit at `stage`? The context-stage switch's up-front refusal: like
 * `checkRoom`, but priced at the target stage's footprint, and without the
 * "already loaded" shortcut — a model loaded at 256K says nothing about 1M.
 */
export async function checkStageRoom(row: LocalModelRow, stage: number): Promise<void> {
  if (!routerEndpoint()) return;
  await refreshMemory({ force: true });
  const plan = planRoom({
    requiredBytes: footprintBytes({ ...row, activeStage: stage }),
    freeBytes: planFreeBytes(),
    // This model's own memory comes back when it reloads, and busy models will
    // be idle by the time the switch holds the backend.
    loaded: candidates(loadedFootprints())
      .filter((m) => m.id !== row.id)
      .map((m) => ({ ...m, busy: false })),
    countCap: getLocalModelsSettings().modelsMax,
  });
  if (plan.kind === "refuse") throw new NoRoomError(row.displayName, plan.blockers);
}

/**
 * Load `id` now, making room first, and wait for it — what a context-stage
 * switch does after the preset changed, so the reload happens under its pill
 * rather than on some later request. Resolves to whether it loaded.
 */
export async function loadWithRoom(id: string, signal: AbortSignal, timeoutMs: number, ownRequests = 0): Promise<boolean> {
  if (!routerEndpoint()) return true;
  const row = await servableRow(id);
  if (!row) return false;
  return withRoomLock(async () => {
    await ensureRoomLocked(row, signal);
    // Already loading (a request's autoload): wait on that load, not a second.
    const ours = !(await isLoaded(id));
    const { outcome } = ours
      ? await loadAndWait(id, timeoutMs, signal)
      : await waitForLoad(id, timeoutMs, routerGeneration(), signal);
    if (outcome === "cancelled") {
      // A load this call started ends with it, before the lock goes, or the
      // next plan would count on memory it is about to take. One a request
      // started is that request's. A stopped switch ends as a stop, as the
      // wait for the lock does.
      if (ours) await unloadCancelledLoad(id, ownRequests);
      throw abortError();
    }
    return outcome === "loaded";
  }, signal);
}

/**
 * End a load this module started and then cancelled: the router force-kills a
 * model it is still loading. Not when a request for it has arrived meanwhile
 * (`ensureRoom` lets one through to a model that is loading): the load is that
 * request's now. `ownRequests` are the caller's own, which do not count.
 */
async function unloadCancelledLoad(id: string, ownRequests = 0): Promise<void> {
  if ((inFlight.get(id) ?? 0) > ownRequests) return;
  await unloadModel(id);
  await waitForModelStatus(id, "unloaded", UNLOAD_WAIT_MS);
}

// ── Pinned models ───────────────────────────────────────────────────────────

/** Why a pinned model is not loaded, by id. Cleared when it loads or is
 * unpinned. */
const pinErrors = new Map<string, string>();

export function pinErrorFor(id: string): string | null {
  return pinErrors.get(id) ?? null;
}

const PIN_LOAD_WAIT_MS = 10 * 60_000;
let pinning: Promise<void> | null = null;
let pinAgain = false;

/**
 * Load every pinned model that is not loaded. Shared between concurrent
 * callers; a call while one is running runs once more after it, since the
 * caller may have just pinned something the running pass never read.
 */
export function loadPinnedModels(): Promise<void> {
  if (pinning) {
    pinAgain = true;
    return pinning;
  }
  // Read through a call: after `pinAgain = false` the type checker takes it to
  // be false for good, and cannot see a caller setting it during the await.
  const again = () => pinAgain;
  pinning = (async () => {
    do {
      pinAgain = false;
      await loadPinnedOnce();
    } while (again());
  })().finally(() => { pinning = null; });
  return pinning;
}

async function loadPinnedOnce(): Promise<void> {
  if (!routerEndpoint()) return;
  const rows = await listServableModels();
  const pinnedIds = new Set(rows.filter((r) => r.pinned).map((r) => r.id));
  for (const id of [...pinErrors.keys()]) if (!pinnedIds.has(id)) pinErrors.delete(id);
  for (const row of rows) {
    if (!row.pinned) continue;
    await withRoomLock(async () => {
      // Unpinned while it loads, it can be cancelled (`requestUnload`).
      const controller = new AbortController();
      const { signal } = controller;
      const done = loadPinnedLocked(row, signal);
      const entry = { controller, done };
      pinnedLoads.set(row.id, entry);
      try {
        await done;
      } finally {
        if (pinnedLoads.get(row.id) === entry) pinnedLoads.delete(row.id);
      }
    });
  }
}

/** Pinned loads under way, for a cancel once the model has been unpinned. */
const pinnedLoads = new Map<string, { controller: AbortController; done: Promise<void> }>();

/** One pinned model's load, under the room lock. Never throws: why it did not
 * load is kept for `pinErrorFor`. */
async function loadPinnedLocked(row: LocalModelRow, signal: AbortSignal): Promise<void> {
  try {
    // Inside the try, so one failed read records why for this model and
    // the pass goes on to the next pinned one rather than abandoning it.
    if (await isLoaded(row.id)) {
      pinErrors.delete(row.id);
      return;
    }
    await ensureRoomLocked(row, signal);
    if (await isLoaded(row.id)) return;
    console.log(`[llama] loading pinned model ${row.id}`);
    const { outcome, status } = await loadAndWait(row.id, PIN_LOAD_WAIT_MS, signal);
    if (outcome === "cancelled") {
      pinErrors.delete(row.id);
      await unloadCancelledLoad(row.id);
    } else if (outcome === "unreachable") {
      pinErrors.set(row.id, "Pinned, but not loaded: llama.cpp stopped answering while it loaded.");
    } else if (outcome === "loaded" || outcome === "stopped" || outcome === "restarted" || outcome === "withdrawn") {
      // Stopped by a reload or a restart, each of which loads pinned models
      // again (`keepPinnedLoaded`); unpinned or disabled, it is owed nothing.
      pinErrors.delete(row.id);
    } else {
      // The same sentence a chat gets: why, from the model's own output.
      const why = status?.failed ? loadFailureMessage(row, modelLoadFailureReason(row.id)) : null;
      pinErrors.set(row.id, why ? `Pinned, but not loaded. ${why}` : "Pinned, but llama.cpp could not load it with its current settings.");
    }
  } catch (err) {
    if (signal.aborted) return;
    pinErrors.set(
      row.id,
      err instanceof NoRoomError
        ? `Pinned, but not loaded: there isn't enough GPU memory while ${err.blockers.map((b) => `"${b.displayName}"`).join(", ")} ${err.blockers.length > 1 ? "are" : "is"} pinned too.`
        : `Pinned, but not loaded: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Loading and unloading on request ────────────────────────────────────────

/** Why a load an admin asked for (or a reload after a settings change) did
 * not happen, by id. Cleared when the model is asked for again, unloaded, or
 * seen loaded (`loadErrorFor`). */
const loadErrors = new Map<string, string>();
/** A load this module started and has not finished. */
interface RequestedLoad {
  /** Aborted by a cancel: ends the wait for the lock, or for the router. */
  controller: AbortController;
  /** Asked for again while it ran (a settings reload stopping it, say):
   * started once more when it ends, unless it was cancelled. */
  again: boolean;
  done: Promise<void>;
}
/** Loads this module started and has not finished, so the list can say
 * "loading" from the moment Load is pressed rather than once the router has
 * been asked — which waits for the room lock. */
const loadsRequested = new Map<string, RequestedLoad>();

/**
 * The failure to show for `id`, given what the router says of it now. A model
 * seen loaded has none any more: a chat loads a model through the router,
 * never through this module, so this is where that load is noticed — and it
 * is forgotten then, not hidden, or it would come back on the next unload.
 */
export function loadErrorFor(id: string, routerStatus: string | null): string | null {
  // A model that would not unload after its GPU was reset is stuck exactly
  // while it reads `loaded`, so that is never what clears it: seeing it in any
  // other state is (unloaded, failed, gone with a restarted router).
  if (routerStatus !== "loaded") stuckAfterLoss.delete(id);
  if (routerStatus === "loaded") loadErrors.delete(id);
  return stuckAfterLoss.get(id) ?? loadErrors.get(id) ?? null;
}

export function loadRequested(id: string): boolean {
  return loadsRequested.has(id);
}

const REQUESTED_LOAD_WAIT_MS = 10 * 60_000;

/** A refusal an admin can read: why this model cannot be unloaded now. */
export class UnloadRefusedError extends Error {}

const WAITING_FOR_LOAD = "Someone's message is waiting for it to load. Disable it to stop the load anyway.";

/**
 * Load `id` now, making room the way a request would. Refuses up front, with
 * `NoRoomError`, only when pinned models are in the way (`checkRoom`); the
 * load itself runs in the background — it can take minutes, and nothing that
 * asked for it should wait on it. A failure is kept for `loadErrorFor`.
 */
export async function requestLoad(id: string): Promise<void> {
  if (!routerEndpoint()) throw new Error("llama.cpp is not running");
  const row = await servableRow(id);
  if (!row) throw new Error("Only a model that is enabled for everyone can be loaded");
  if (await isLoaded(id)) return;
  await checkRoom(id);
  startLoad(row);
}

function startLoad(row: LocalModelRow): void {
  const running = loadsRequested.get(row.id);
  if (running) {
    if (!running.controller.signal.aborted) running.again = true;
    return;
  }
  loadErrors.delete(row.id);
  const controller = new AbortController();
  const { signal } = controller;
  // Read through a call: after the check below the type checker takes
  // `signal.aborted` to be false for good, and cannot see a cancel meanwhile.
  const cancelled = () => signal.aborted;
  const entry: RequestedLoad = { controller, again: false, done: Promise.resolve() };
  loadsRequested.set(row.id, entry);
  let started = false;
  const job = withRoomLock(async () => {
    // Cancelled while queued: it was already let go of (below).
    if (signal.aborted) return;
    started = true;
    try {
      // Queued behind the lock, it may have been disabled meanwhile.
      if (!(await servableRow(row.id))) return;
      if (await isLoaded(row.id)) return;
      await ensureRoomLocked(row, signal);
      if (await isLoaded(row.id)) return;
      console.log(`[llama] loading ${row.id}`);
      const { outcome } = await loadAndWait(row.id, REQUESTED_LOAD_WAIT_MS, signal);
      if (outcome === "cancelled") {
        await unloadCancelledLoad(row.id);
      } else if (outcome === "unreachable") {
        loadErrors.set(row.id, `${row.displayName} could not be loaded: llama.cpp stopped answering while it loaded.`);
      } else if (outcome === "failed") {
        loadErrors.set(row.id, loadFailureMessage(row, modelLoadFailureReason(row.id)));
      } else if (outcome === "timeout") {
        loadErrors.set(row.id, `${row.displayName} did not finish loading.`);
      }
      // "stopped", "withdrawn", "restarted": ended on purpose, by a reload,
      // a disable or a restart. Nothing to explain.
    } catch (err) {
      if (cancelled()) return;
      loadErrors.set(
        row.id,
        err instanceof NoRoomError ? err.message : `${row.displayName} could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
  // A cancel lets go of a load still queued for the lock at once — the load
  // ahead of it may take minutes — and of one under way once it has unloaded.
  entry.done = new Promise<void>((resolve) => {
    void job.catch(() => undefined).then(() => { resolve(); });
    signal.addEventListener("abort", () => { if (!started) resolve(); }, { once: true });
  }).finally(() => {
    if (loadsRequested.get(row.id) === entry) loadsRequested.delete(row.id);
    if (entry.again && !signal.aborted) {
      void servableRow(row.id).then((r) => { if (r) startLoad(r); }).catch(() => undefined);
    }
  });
}

/** Cancel `id`'s load, queued or under way, and wait for it to end. */
async function cancelLoad(entry: { controller: AbortController; done: Promise<void> }, id: string): Promise<void> {
  console.log(`[llama] cancelling the load of ${id} (asked by an admin)`);
  entry.controller.abort();
  await entry.done;
}

/**
 * Load again the models a preset reload just unloaded because an admin
 * changed them. Pinned ones are left to `loadPinnedModels`; one that is no
 * longer servable (disabled since) stays unloaded.
 */
export function restoreModels(ids: string[]): void {
  void (async () => {
    const rows = await listServableModels();
    for (const id of ids) {
      const row = rows.find((r) => r.id === id);
      if (row && !row.pinned) startLoad(row);
    }
  })().catch((e: unknown) => {
    console.error(`[llama] could not reload models: ${e instanceof Error ? e.message : String(e)}`);
  });
}

/**
 * Unload `id` now, or cancel its load if it is still loading. Refused for a
 * pinned model (it would only be loaded again) and for one answering someone,
 * or loading for someone's message — an admin's tidy-up must not cut a reply
 * off. Disabling the model stops even that load.
 */
export async function requestUnload(id: string, pinned: boolean): Promise<void> {
  if (!routerEndpoint()) return;
  if (pinned) throw new UnloadRefusedError("It is kept loaded. Turn off Keep loaded to unload it.");
  // A load this module runs holds the room lock until it ends, so it is
  // cancelled from outside the lock, never queued behind it.
  const running = loadsRequested.get(id) ?? pinnedLoads.get(id);
  if (running) {
    // A message sent while it loads waits on this same load.
    if ((inFlight.get(id) ?? 0) > 0) throw new UnloadRefusedError(WAITING_FOR_LOAD);
    await cancelLoad(running, id);
    loadErrors.delete(id);
    // One sent while the cancel took hold kept the load (`unloadCancelledLoad`).
    if ((inFlight.get(id) ?? 0) > 0) throw new UnloadRefusedError(WAITING_FOR_LOAD);
    return;
  }
  await withRoomLock(async () => {
    const status = (await routerModelStatuses()).get(id)?.value;
    if ((inFlight.get(id) ?? 0) > 0) {
      throw new UnloadRefusedError(status === "loading" ? WAITING_FOR_LOAD : "It is answering someone right now. Unload it once the reply ends.");
    }
    if (status === "loading") {
      // A load nobody here is waiting on (its request was stopped): the
      // router force-kills a model it is still loading.
      console.log(`[llama] cancelling the load of ${id} (asked by an admin)`);
      await unloadModel(id);
      await waitForModelStatus(id, "unloaded", UNLOAD_WAIT_MS);
      return;
    }
    if (status !== "loaded") return;
    await saveBeforeUnload(id);
    // A reply may have started while its caches were saved: as before the
    // save, an Unload never cuts one off.
    if ((inFlight.get(id) ?? 0) > 0) throw new UnloadRefusedError("It started answering someone while its caches were being saved. Unload it once the reply ends.");
    console.log(`[llama] unloading ${id} (asked by an admin)`);
    await recordUnload(id, "unload");
    await unloadModel(id);
    await waitForModelStatus(id, "unloaded", UNLOAD_WAIT_MS);
  });
  loadErrors.delete(id);
}

const discarding = new Map<string, Promise<void>>();
/** Models whose GPU was reset under them and whose process would not unload,
 * with the sentence their Host models row shows (`loadErrorFor`). Until the
 * runtime is restarted every request on one goes back to the dead process, so
 * the chat must stop promising a fresh load (`discardFailed`). */
const stuckAfterLoss = new Map<string, string>();

/**
 * Wait for a discard of `id` still under way, if any. A request sent while one
 * runs would otherwise reach the dead process it is removing, and be told the
 * model "has been unloaded" again: a person who resends at once got exactly
 * that. Once the discard has settled the request either loads a fresh process
 * or, if the unload did not take, is told so (`discardFailed`). Bounded by the
 * discard's own wait; a stop ends the wait, not the discard.
 */
export async function afterDiscard(id: string, signal?: AbortSignal): Promise<void> {
  const running = discarding.get(id);
  if (!running) return;
  if (!signal) return running;
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done);
    void running.then(done);
  });
}

/** Whether an earlier GPU reset left `id`'s process up and unloadable. */
export function discardFailed(id: string): boolean {
  return stuckAfterLoss.has(id);
}

/** How long a discard waits for the router to say the model is gone.
 * `LLAMA_DISCARD_WAIT_MS` is read at call time, for a test that needs a stuck
 * unload without waiting out the full half minute. */
function discardWaitMs(): number {
  const ms = Number(process.env.LLAMA_DISCARD_WAIT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : UNLOAD_WAIT_MS;
}

/**
 * Unload a model whose GPU was reset under it (device-lost.ts), so the next
 * request loads a fresh process: a lost Vulkan device never comes back, and the
 * old one would fail, or crash, on whatever it is asked next.
 *
 * Unlike an admin's Unload, nothing refuses this — not a request in flight
 * (every request on the model has failed, or is about to), not a pin. A pinned
 * model is loaded straight back, as after a restart. One discard per model at
 * a time: every request on it fails at once, and each would ask.
 */
export function discardLostModel(id: string, device: string | null = null): Promise<void> {
  const running = discarding.get(id);
  if (running) return running;
  const which = device ? `GPU (${device})` : "GPU";
  const stuck = (why: string) => {
    stuckAfterLoss.set(
      id,
      `The ${which} was reset under this model and its process could not be unloaded (${why}), so it answers nothing. Restart llama.cpp to load it afresh.`,
    );
  };
  const job = (async () => {
    if (!routerEndpoint()) return;
    await withRoomLock(async () => {
      console.warn(`[llama] the ${which} was reset under ${id}; unloading it so the next request loads it afresh`);
      // Nothing is saved: whatever the lost device held is not to be trusted.
      (await import("./slot-store.ts")).recordReload(id, "device_lost");
      await unloadModel(id);
      // Only `loaded` is still holding the lost device. A process that died
      // with it (a loss at load time, a crash) reads `failed` or `unloaded`,
      // which is what this was for.
      const status = await waitForModelStatus(id, "unloaded", discardWaitMs());
      if (status?.value === "loaded") {
        console.error(`[llama] ${id} still reads loaded after its ${which} was reset`);
        stuck("it still reads as loaded");
      } else {
        stuckAfterLoss.delete(id);
      }
    });
    await refreshMemory({ force: true });
    const pinned = (await listServableModels()).some((r) => r.id === id && r.pinned);
    if (pinned) await loadPinnedModels();
  })()
    .catch((e: unknown) => {
      const why = e instanceof Error ? e.message : String(e);
      console.error(`[llama] could not unload ${id} after its ${which} was reset: ${why}`);
      if (!stuckAfterLoss.has(id)) stuck("the unload failed");
    })
    .finally(() => { discarding.delete(id); });
  discarding.set(id, job);
  return job;
}

/** Test seam: forget use tracking and pin errors. */
export function __resetRoomForTest(): void {
  inFlight.clear();
  lastUsed.clear();
  pinErrors.clear();
  loadErrors.clear();
  loadsRequested.clear();
  pinnedLoads.clear();
  stuckAfterLoss.clear();
}
