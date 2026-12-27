/**
 * One run at a time per backend, unless that backend can genuinely do more.
 *
 * ## Why this exists
 *
 * llama.cpp and LM Studio cache the KV state of a prompt **prefix**, and a
 * turn is only cheap when the previous request's prompt is a literal prefix of
 * it. With one slot there is one cached prefix, so two conversations taking
 * turns evict each other's: measured on a 14.5k-token thread, 312 ms when the
 * prefix held versus 14,551 ms when it did not. Nothing in the server stopped
 * that — `streams/registry.ts` enforces one run per *conversation*, and two
 * conversations were free to interleave every request.
 *
 * The unit of scheduling is therefore the **run** — one user turn including
 * all of its tool iterations — not the individual model call. Rotating between
 * runs per call would preserve fairness and destroy the cache on every single
 * iteration, which is the failure this exists to prevent.
 *
 * ## Why per provider
 *
 * The thing being protected is one backend's cache and one backend's capacity,
 * and there is now more than one backend. A queue shared across them would make
 * a chat on OpenRouter wait behind a local run's tool work — for a provider
 * with no prefix cache to protect and sixteen requests of headroom — while the
 * local backend it was queued for sat idle. So each provider gets its own
 * queue, its own limit and its own probe, and "added" never means "cloud": a
 * second llama.cpp host has exactly the single-prefix problem the first one
 * has.
 *
 * ## Why not just let the backend sort it out
 *
 * Because it can, but only when it has the slots. llama.cpp with `--parallel N`
 * really does keep N prefixes and picks a slot by longest common prefix; there,
 * N concurrent runs are strictly better than a queue. LM Studio reports nothing
 * about slots and behaves as one. So concurrency follows the backend's own
 * answer rather than a number we invent — see resolveMaxConcurrent.
 *
 * ## Fairness
 *
 * Plain FIFO, with one exception: a run that gave up its slot to wait for a
 * human (a tool approval) re-enters at the **front**. It has already been
 * admitted once and its prefix is the one the backend most likely still holds,
 * so sending it to the back would both punish the user for approving and throw
 * away the cache the queue exists to protect.
 *
 * ## The cost
 *
 * A run holds its slot across its tool executions as well as its model calls
 * — a sandboxed `bash` included — and gives it up only while waiting for a
 * human. With one slot, one long auto-mode run holds everyone else for the
 * length of its tool work while the backend sits idle. That is accepted
 * rather than fixed by yielding around tool calls, because a run admitted in
 * that gap evicts the prefix and the yielding run then re-evaluates its whole
 * prompt on return. Per-user fairness and a cap on hold time are follow-ups.
 *
 * ## A device's queue is per model
 *
 * A device (#371) serves several models from one llama.cpp router, each with
 * its own slots, and says how many each has (`deviceModelSlots`). Its queue
 * admits a run on a model while that model has a free slot **and no other
 * model's run holds the device**: runs on two models side by side would make
 * the device's router load the second while the first is mid-generation, and
 * loading it may unload the first between that run's tool calls — the same
 * reason the built-in backend holds one run at a time once it serves several
 * models (`builtinSlots`). The line stays one FIFO for the device: a run on
 * another model at the front waits for the device to drain and holds everyone
 * behind it, so a run that arrives later never passes it. What it does wait
 * for is every run admitted before it, to the end, including their re-entries
 * at the front after an approval or their sub-agents: on a model with several
 * slots that can be as long as the longest of them, as a one-slot backend
 * waits out its one long run. Sending a re-entry behind it instead would cost
 * that run its cached prefix and swap the device's model under it mid-run.
 * `admissible` decides.
 *
 * Process-local, like the run registry beside it. #78 owns making this work
 * across a cluster.
 */
import { DEFAULT_PROVIDER_ID, deviceIdOfProvider, parseModelRef } from "@loxaic/types";
import { deviceModelSlots } from "../devices/policy.ts";
import { getInferenceSettings } from "../settings.ts";
// Type-only, so it is erased: the value import stays dynamic below, because
// `providers.ts` → `models.ts` → this module is a real runtime cycle.
import type { ResolvedProvider } from "./providers.ts";

/** What a queued run is told about its place, so the UI can say so. */
export type QueuedListener = (position: number) => void;

/** Runs `fn`, counting its time as work rather than waiting. */
export type CountedWork = <U>(fn: () => Promise<U>) => Promise<U>;

export interface RunSlot {
  /** Give the slot back. Idempotent — the engine releases in a `finally` that
   * can run after an error path already released. */
  release(): void;
  /**
   * Hand the slot back for the duration of `work`, then take it again at the
   * front of the queue.
   *
   * For waits that are long and human rather than computational: a manual-mode
   * approval can sit unanswered for minutes, and holding an inference slot
   * through it would stall every other conversation on the deployment for
   * exactly as long as the user takes to click.
   *
   * Rejects if the run is aborted while it is out of the queue, so a stopped
   * run does not resume into a slot nobody wants any more.
   *
   * `work` is handed `working`: what the run has a model do for it meanwhile,
   * in another backend's slot, goes through that and still counts as the run's
   * own working time.
   */
  yieldWhile<T>(work: (working: CountedWork) => Promise<T>): Promise<T>;
  /** Milliseconds spent waiting out of the slot so far: inside every
   * `yieldWhile` except what went through `working`, and including the wait to
   * get back in. What the progress review subtracts to count only a run's
   * working time (streams/runs/progress-review.ts). */
  parkedMs(): number;
}

interface Waiter {
  /** Front-of-queue re-entry after an approval — see the module comment. */
  priority: boolean;
  /** Needs the whole backend: admitted only once nothing is running, and holds
   * everyone behind it until it lets go. A context-stage switch reloads the
   * model under every run on it. */
  exclusive?: boolean;
  /** The device model it runs on (`modelKey`); null where it does not matter. */
  model: string | null;
  notify: QueuedListener;
  admit: () => void;
  /** Resolves the acquire call with "aborted" rather than rejecting. */
  cancel: () => void;
  signal: AbortSignal;
  onAbort: () => void;
}

/** One backend's queue. Never deleted while it holds a run or a waiter — the
 * map is small (one entry per configured provider) and dropping a live one
 * would lose the accounting that decides who runs next. */
interface Queue {
  running: number;
  /** Of `running`, how many hold each model (`modelKey`), for a device's
   * per-model limit. Every holder counts under its key, null as "". */
  byModel: Map<string, number>;
  /** An exclusive holder has the backend: nothing else is admitted. */
  exclusive: boolean;
  waiting: Waiter[];
  probed: { value: number | null; at: number } | null;
  /** The review lane is taken: see `tryAcquireReviewLane`. Beside `running`,
   * never part of it. */
  reviewLane: boolean;
  /** One built-in model's own slot count, by model id, cached like `probed`. */
  modelSlots: Map<string, { value: number | null; at: number }>;
}

const queues = new Map<string, Queue>();

function queueFor(providerId: string): Queue {
  let q = queues.get(providerId);
  if (!q) {
    q = { running: 0, byModel: new Map(), exclusive: false, waiting: [], probed: null, reviewLane: false, modelSlots: new Map() };
    queues.set(providerId, q);
  }
  return q;
}

/** The model a device queue counts a run under: the ref's bare id, the one
 * the device listed it as. Null when no model was given. */
function modelKey(model: string | undefined): string | null {
  return model === undefined ? null : parseModelRef(model).upstreamModel;
}

function take(q: Queue, model: string | null): void {
  q.running++;
  const k = model ?? "";
  q.byModel.set(k, (q.byModel.get(k) ?? 0) + 1);
}

function give(q: Queue, model: string | null): void {
  q.running--;
  const k = model ?? "";
  const n = (q.byModel.get(k) ?? 0) - 1;
  if (n > 0) q.byModel.set(k, n);
  else q.byModel.delete(k);
}

/**
 * How many runs a queue may hold. `perModel` for a device: `of(model)` is that
 * model's own limit, and `admissible` keeps other models' runs off the device
 * meanwhile. Otherwise one limit for the whole provider.
 */
export interface Limits {
  perModel: boolean;
  of(model: string | null): number;
}

/**
 * Whether a queue in `state` lets `entrant` in now. Pure: the queue's counts,
 * the entrant and the limits are all it reads. Callers keep FIFO by asking
 * only for the head of the line (or for a newcomer when nobody waits).
 *
 * - Nothing gets in past an exclusive holder; an exclusive entrant needs an
 *   idle backend.
 * - A provider: fewer than its limit running.
 * - A device: no run on any other model, and fewer than this model's limit on
 *   it (see the module comment).
 */
export function admissible(
  state: { running: number; byModel: ReadonlyMap<string, number>; exclusive: boolean },
  entrant: { exclusive: boolean; model: string | null },
  limits: Limits,
): boolean {
  if (state.exclusive) return false;
  if (entrant.exclusive) return state.running === 0;
  if (!limits.perModel) return state.running < limits.of(null);
  const k = entrant.model ?? "";
  for (const [other, n] of state.byModel) {
    if (other !== k && n > 0) return false;
  }
  return (state.byModel.get(k) ?? 0) < limits.of(entrant.model);
}

/**
 * The limits of one provider's queue, as they stand now: a device's per-model
 * limits, or a provider's one limit as `resolveMaxConcurrent` gives it (read
 * it through `asLimits`). Deliberately not async: a provider's queue then
 * waits on exactly the one promise it always did, so a run joins the line in
 * the same turn of the event loop as before.
 */
function resolveLimits(providerId: string): Promise<Limits | number> {
  const deviceId = deviceIdOfProvider(providerId);
  return deviceId === null ? resolveMaxConcurrent(providerId) : deviceLimits(deviceId);
}

async function deviceLimits(deviceId: string): Promise<Limits> {
  const { liveNode } = await import("../devices/registry.ts");
  // One snapshot: the checks that follow are one synchronous step. Offline,
  // the floor — its runs fail at their first request rather than wait.
  const node = liveNode(deviceId);
  return { perModel: true, of: (model) => deviceModelSlots(node, model) ?? 1 };
}

function asLimits(resolved: Limits | number): Limits {
  return typeof resolved === "number" ? { perModel: false, of: () => resolved } : resolved;
}

/**
 * Take an inference slot on a provider, waiting in line if that backend is
 * busy.
 *
 * Returns null when the run was aborted before it reached the front — the
 * caller ends the stream as cancelled. Deliberately not a rejection: the two
 * run starters call `runToolLoop` fire-and-forget, so a throw here would land
 * as an unhandled rejection instead of a cancelled turn.
 */
export async function acquireRunSlot(opts: {
  signal: AbortSignal;
  /** Called on enqueue, and again whenever the run moves up the queue, so a
   * waiting client sees "#3 → #2 → #1" rather than one number that goes stale. */
  onQueued: QueuedListener;
  /** Called when the run actually has the slot — immediately on the fast path,
   * on admission after a wait, and on re-entry after a `yieldWhile`.
   * `onQueued` says "waiting" and never says "you're in", so without this a
   * queue flag set from `onQueued` could never be cleared (#282). */
  onAdmitted?: () => void;
  /** Which backend's queue to join. Defaults to the built-in one, so every
   * caller that predates providers keeps its previous behaviour exactly. */
  providerId?: string;
  /** The model reference the run sends to. A device's queue limits each of
   * its models by that model's own slots; other queues ignore it. */
  model?: string;
}): Promise<RunSlot | null> {
  const providerId = opts.providerId ?? DEFAULT_PROVIDER_ID;
  const model = modelKey(opts.model);
  const admitted = await enter(providerId, opts.signal, opts.onQueued, false, false, opts.onAdmitted, model);
  if (!admitted) return null;
  return makeSlot(providerId, model, opts.signal, opts.onQueued, opts.onAdmitted);
}

function makeSlot(
  providerId: string,
  model: string | null,
  signal: AbortSignal,
  onQueued: QueuedListener,
  onAdmitted?: () => void,
): RunSlot {
  let held = true;
  let parked = 0;
  const letGo = () => {
    if (!held) return;
    held = false;
    give(queueFor(providerId), model);
    pump(providerId);
  };
  return {
    release: letGo,
    parkedMs: () => parked,
    async yieldWhile<T>(work: (working: CountedWork) => Promise<T>): Promise<T> {
      const leftAt = Date.now();
      let worked = 0;
      const working: CountedWork = async (fn) => {
        const at = Date.now();
        try {
          return await fn();
        } finally {
          worked += Date.now() - at;
        }
      };
      letGo();
      let result: T;
      try {
        result = await work(working);
      } catch (err) {
        // Re-take the slot even when `work` failed, so the caller's `finally`
        // releases exactly one — then let the original error through, which is
        // always the more informative of the two. Deliberately not a `finally`
        // with a throw in it: that would swallow this error entirely.
        held = await enter(providerId, signal, onQueued, true, false, onAdmitted, model);
        parked += Date.now() - leftAt - worked;
        throw err;
      }
      held = await enter(providerId, signal, onQueued, true, false, onAdmitted, model);
      parked += Date.now() - leftAt - worked;
      if (!held) throw new RunSlotAbortedError();
      return result;
    },
  };
}

/**
 * Take the whole backend: wait until every run ahead in line has finished,
 * then hold it with nothing else admitted until `release()`.
 *
 * For a context-stage switch, which reloads a model under every run on it —
 * a reload mid-reply would cut that reply off. It joins the back of the line
 * like a run, and once it reaches the front nothing behind it is admitted
 * (head-of-line), so a steady stream of new runs cannot starve it: they queue
 * behind the switch and run at the new stage. Null when aborted first, like
 * `acquireRunSlot`.
 */
export async function acquireExclusiveSlot(opts: {
  signal: AbortSignal;
  onQueued: QueuedListener;
  /** As on `acquireRunSlot`: fires when the backend is actually held (#282). */
  onAdmitted?: () => void;
  providerId?: string;
}): Promise<{ release(): void } | null> {
  const providerId = opts.providerId ?? DEFAULT_PROVIDER_ID;
  const admitted = await enter(providerId, opts.signal, opts.onQueued, false, true, opts.onAdmitted);
  if (!admitted) return null;
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      const q = queueFor(providerId);
      give(q, null);
      q.exclusive = false;
      pump(providerId);
    },
  };
}

/**
 * A slot only if one is free right now and nobody is waiting for it; null
 * otherwise, never a place in line.
 *
 * For a progress review beside its run: worth doing on a slot the backend has
 * spare, never worth making someone's queued chat wait behind it. Without one
 * the run lends the review its own slot instead.
 */
export async function tryAcquireRunSlot(
  providerId: string = DEFAULT_PROVIDER_ID,
  /** The model reference the review goes to; on a device, its slots are the
   * ones counted. */
  modelRef?: string,
): Promise<{ release(): void } | null> {
  const limits = asLimits(await resolveLimits(providerId));
  const model = modelKey(modelRef);
  const q = queueFor(providerId);
  if (q.waiting.length > 0 || !admissible(q, { exclusive: false, model }, limits)) return null;
  take(q, model);
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      give(q, model);
      pump(providerId);
    },
  };
}

/**
 * The review lane: one request beside the runs, on a backend slot the run
 * limit leaves idle. Null when there is no such slot, or the lane is taken;
 * never a place in line.
 *
 * **Only for a progress review** (streams/runs/progress-review.ts), after
 * `tryAcquireRunSlot` said no: one short request with its own deadline and a
 * digest of a few thousand tokens. Never for a run, a compaction or anything
 * else that holds a conversation's prompt: what is taken here is outside the
 * queue's accounting, so nothing the queue promises about cached prefixes
 * covers it.
 *
 * Why it exists: the run limit can be set below what the backend holds
 * (llama.cpp at `--parallel 4`, two runs allowed). With both runs going
 * `tryAcquireRunSlot` never had a slot, so every review paused its run while
 * two backend slots sat idle, and a reply that streamed for an hour was never
 * looked at at all: a look mid-reply has no slot of its own to fall back on.
 *
 * - Open only when the backend itself says it has more slots than the limit.
 *   A backend that will not say, or has no more than the limit, has no lane:
 *   there the request would land in a slot a run's prefix is cached in.
 * - On the built-in backend the count is `model`'s own, as the router reports
 *   it while that model is loaded (`reviewSlots`): the router serves several
 *   models, each with its own slots, and the review goes to the run's model,
 *   which is loaded while the run is going. Not loaded, or no answer: unknown,
 *   and the lane stays shut. An added provider serves one model, and its count
 *   is the provider's.
 * - One holder per provider. At most `max` runs (and reviews on spare run
 *   slots) are admitted across the provider, so at most `max` are on this
 *   model, and `max + 1 <= slots` holds for it.
 * - The count is cached for `PROBE_TTL_MS`, as the provider's is: a model
 *   reloaded with fewer slots can keep a lane open for up to that long.
 * - Takes nothing from `running` and is no waiter, so it cannot delay or
 *   starve a run in line, and `release()` has nothing to pump.
 * - Shut while the backend is held exclusively or a switch is waiting for it:
 *   a model reload would cut the review off. A lane already taken does not
 *   hold a switch back; the review it carries is lost, as no verdict.
 */
export async function tryAcquireReviewLane(
  providerId: string,
  /** The model reference the review will be sent to. */
  model: string,
): Promise<{ release(): void } | null> {
  // On a device both are the model's own count, so the lane never opens there
  // (see `reviewSlots`); elsewhere the limit is the provider's.
  const max = asLimits(await resolveLimits(providerId)).of(modelKey(model));
  const slots = await reviewSlots(providerId, model);
  // After both awaits, so the checks and the take are one synchronous step.
  const q = queueFor(providerId);
  if (slots === null || slots <= max) return null;
  if (q.reviewLane || q.exclusive || q.waiting.some((w) => w.exclusive)) return null;
  q.reviewLane = true;
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      q.reviewLane = false;
    },
  };
}

/** Thrown out of `yieldWhile` when the run was stopped while it waited. */
export class RunSlotAbortedError extends Error {
  constructor() {
    super("run was stopped while it waited for an inference slot");
    this.name = "RunSlotAbortedError";
  }
}

/** Joins the queue (or takes a free slot immediately). Resolves true when
 * admitted, false when aborted first. */
async function enter(
  providerId: string,
  signal: AbortSignal,
  onQueued: QueuedListener,
  priority: boolean,
  exclusive = false,
  /** Fires on every admission — the fast path, after a wait, and on a
   * `yieldWhile` re-entry — so a caller can undo what `onQueued` said (#282). */
  onAdmitted?: () => void,
  /** The device model it runs on (`modelKey`). */
  model: string | null = null,
): Promise<boolean> {
  // Read through a call, not as `signal.aborted` directly: the type checker
  // narrows the property to false after the first check and cannot see that
  // the await below gives it every chance to change.
  const stopped = () => signal.aborted;
  if (stopped()) return false;
  const limits = asLimits(await resolveLimits(providerId));
  // Both re-checks exist because of that await. resolveLimits can hit
  // the network on a cold cache, which is easily long enough for the run to be
  // stopped, or for slots to free or fill.
  if (stopped()) return false;
  const q = queueFor(providerId);
  // A re-entry goes to the front of the line (see the module comment), so the
  // line ahead of it is empty and only the counts decide. On a device its
  // model can have a free slot while a run on another model waits at the
  // front; parked there, it would wait for the next release for nothing.
  if ((q.waiting.length === 0 || priority) && admissible(q, { exclusive, model }, limits)) {
    take(q, model);
    if (exclusive) q.exclusive = true;
    onAdmitted?.();
    return true;
  }

  return new Promise<boolean>((resolve) => {
    const waiter: Waiter = {
      priority,
      exclusive,
      model,
      notify: onQueued,
      admit: () => {
        signal.removeEventListener("abort", waiter.onAbort);
        take(q, model);
        if (exclusive) q.exclusive = true;
        onAdmitted?.();
        resolve(true);
      },
      cancel: () => {
        signal.removeEventListener("abort", waiter.onAbort);
        resolve(false);
      },
      signal,
      onAbort: () => {
        const i = q.waiting.indexOf(waiter);
        if (i >= 0) q.waiting.splice(i, 1);
        waiter.cancel();
        // Someone leaving the middle of the line moves everyone behind them up.
        notifyPositions(q);
        // And a waiter that was holding the head of the line (an exclusive one
        // queues while `running < max`) leaving can make the next admissible:
        // without a pump it would wait out a release that has nothing to do
        // with it.
        pump(providerId);
      },
    };
    if (priority) q.waiting.unshift(waiter);
    else q.waiting.push(waiter);
    signal.addEventListener("abort", waiter.onAbort, { once: true });
    // An abort that fired during the await above has already run its
    // listeners, so registering one now would never hear it and the waiter
    // would sit in the queue forever — holding a place nobody is behind and
    // blocking nothing, but never resolving, so the run never ends. Checked
    // after registering rather than before, so an abort landing between the
    // two is caught by the listener instead.
    if (stopped()) {
      waiter.onAbort();
      return;
    }
    notifyPositions(q);
  });
}

/** Admits as many waiters as there is room for, on one provider's queue. */
function pump(providerId: string): void {
  void (async () => {
    const limits = asLimits(await resolveLimits(providerId));
    const q = queueFor(providerId);
    // Head of line: an exclusive waiter at the front waits for the running
    // runs to finish and lets nobody past it; an exclusive holder admits no
    // one; on a device, a run on another model waits for the device to drain.
    while (q.waiting.length > 0) {
      const next = q.waiting[0];
      if (!admissible(q, { exclusive: next.exclusive === true, model: next.model }, limits)) break;
      q.waiting.shift();
      next.admit();
    }
    notifyPositions(q);
  })();
}

/**
 * Re-examines a queue against the *current* limit.
 *
 * `pump()` otherwise runs only when a slot is released, so an admin raising
 * the limit from 1 to 4 to unstick three waiting chats changed nothing until
 * the run holding the one slot finished — from the settings screen the
 * control looked dead for exactly as long as the slow run it was reached for.
 * Called by the settings and provider routes after a write lands. Also
 * invalidates the backend probe, so lowering back to "follow the backend"
 * re-asks it.
 *
 * With no argument it kicks every queue: a provider write can change any of
 * them, and a provider that was just deleted has a queue that must not keep
 * its old limit.
 */
export function kickScheduler(providerId?: string): void {
  if (providerId === undefined) {
    for (const [id, q] of queues) {
      forgetProbes(q);
      pump(id);
    }
    // A provider added since the last run has no queue yet; it will resolve
    // its limit fresh when its first run arrives, so there is nothing to kick.
    return;
  }
  forgetProbes(queueFor(providerId));
  pump(providerId);
}

/** Tells every waiter where it now stands. 1-based: "#1" is next to run.
 *
 * One number, not a position plus a separate "runs ahead" count. With more than
 * one slot those two differ, and two numbers that can disagree is worse than
 * the one a client actually renders. */
function notifyPositions(q: Queue): void {
  q.waiting.forEach((w, i) => {
    try {
      w.notify(i + 1);
    } catch {
      // A listener that throws (a closed producer, say) must not stop the
      // rest of the queue from being told where it stands.
    }
  });
}

// ── How many runs may hold a backend at once ────────────

/** Long enough that the probe costs nothing per run, short enough that
 * restarting llama.cpp with a different `--parallel` is picked up without
 * restarting this server. */
const PROBE_TTL_MS = 60_000;

/**
 * Precedence, for the built-in backend: environment pin > admin setting >
 * what the backend says > **1**. For an added provider the row's own
 * `maxConcurrentRuns` comes first instead, since the deployment-wide setting
 * describes the deployment's own backend, not someone else's API.
 *
 * The floor is 1 rather than "unlimited" on purpose. Getting this wrong in the
 * permissive direction restores exactly the interleaving this module exists to
 * prevent, and does it invisibly — the symptom is every turn being slow, not an
 * error. A backend that will not say how many slots it has is therefore
 * assumed to have one, which is the truth for LM Studio and for llama.cpp's
 * own default.
 */
export async function resolveMaxConcurrent(providerId: string = DEFAULT_PROVIDER_ID): Promise<number> {
  // A user's device (#371): as many as it said it serves at once across its
  // models, or the floor. Its queue does not use this: it limits each model by
  // that model's own count (`resolveLimits`).
  const deviceId = deviceIdOfProvider(providerId);
  if (deviceId !== null) {
    const { liveNode } = await import("../devices/registry.ts");
    return liveNode(deviceId)?.slots ?? 1;
  }
  if (providerId === DEFAULT_PROVIDER_ID) {
    const { maxConcurrentRuns } = getInferenceSettings();
    if (maxConcurrentRuns !== null) return maxConcurrentRuns;
    return (await probeBackendSlots(providerId, undefined)) ?? 1;
  }

  const { getProviderById } = await import("./providers.ts");
  const provider = await getProviderById(providerId).catch(() => null);
  // A provider that cannot be resolved — deleted mid-run, a key that no longer
  // decrypts, a transient lookup failure — gets the floor, and is *not* probed.
  // `probeTotalSlots(undefined)` means "the built-in backend", so probing here
  // sized this provider's queue from local llama.cpp's `--parallel` and cached
  // the answer under this provider's key for a minute: on a `--parallel 8`
  // machine, eight concurrent runs against a backend assumed to be 1, which is
  // the invisible direction the floor exists to prevent. Not cached either, so
  // a transient failure costs one conservative answer rather than a window.
  if (!provider) return 1;
  if (provider.maxConcurrentRuns != null) return provider.maxConcurrentRuns;
  return (await probeBackendSlots(providerId, provider)) ?? 1;
}

/**
 * How many slots the backend has for a review sent to `model`, whatever limit
 * is configured over it; null when it does not say.
 *
 * Built-in: that model's own count from the router, which answers only for a
 * loaded model. Never `builtinSlots()`, which is null as soon as a second
 * model is servable: that is the right floor for how many runs to admit, and
 * the wrong answer to "does this loaded model have a slot to spare".
 * Added provider: the provider's own probe; one that cannot be resolved is
 * never probed (see `resolveMaxConcurrent`).
 */
async function reviewSlots(providerId: string, model: string): Promise<number | null> {
  // The device's count for this model, the same one its runs are limited by,
  // so it never runs a review beside a run past it.
  const deviceId = deviceIdOfProvider(providerId);
  if (deviceId !== null) {
    const { liveNode } = await import("../devices/registry.ts");
    return deviceModelSlots(liveNode(deviceId), modelKey(model));
  }
  if (providerId !== DEFAULT_PROVIDER_ID) {
    const { getProviderById } = await import("./providers.ts");
    const provider = await getProviderById(providerId).catch(() => null);
    return provider ? probeBackendSlots(providerId, provider) : null;
  }
  const id = parseModelRef(model).upstreamModel;
  const q = queueFor(providerId);
  const cached = q.modelSlots.get(id);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.value;
  const { routerEndpoint, routerModelProps } = await import("../llama/router.ts");
  const value = routerEndpoint() ? ((await routerModelProps(id))?.totalSlots ?? null) : null;
  q.modelSlots.set(id, { value, at: Date.now() });
  return value;
}

async function probeBackendSlots(providerId: string, provider: ResolvedProvider | undefined): Promise<number | null> {
  const q = queueFor(providerId);
  if (q.probed && Date.now() - q.probed.at < PROBE_TTL_MS) return q.probed.value;
  const { probeTotalSlots } = await import("./models.ts");
  const value = await probeTotalSlots(provider ?? undefined);
  q.probed = { value, at: Date.now() };
  return value;
}

/** Test seam: forget the cached backend probes. */
export function resetSlotProbe(): void {
  for (const q of queues.values()) forgetProbes(q);
}

function forgetProbes(q: Queue): void {
  q.probed = null;
  q.modelSlots.clear();
}

/** Test seam: the queues are process-global, so a suite that leaves waiters
 * behind would hang the next one. */
export function __resetSchedulerForTest(): void {
  for (const q of queues.values()) {
    for (const w of [...q.waiting]) w.cancel();
  }
  queues.clear();
}

/** Diagnostics: what a queue looks like right now. Defaults to the built-in
 * backend's, which is the one every existing caller means. */
export function schedulerState(providerId: string = DEFAULT_PROVIDER_ID): {
  running: number;
  waiting: number;
  exclusive: boolean;
  reviewLane: boolean;
} {
  const q = queues.get(providerId);
  return { running: q?.running ?? 0, waiting: q?.waiting.length ?? 0, exclusive: q?.exclusive ?? false, reviewLane: q?.reviewLane ?? false };
}
