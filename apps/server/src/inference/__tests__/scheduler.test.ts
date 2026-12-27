import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, eq } from "@loxaic/db";
import { DEFAULT_PROVIDER_ID } from "@loxaic/types";
import { localModels } from "@loxaic/db/schema";
import { invalidateLocalModelCache } from "../../llama/catalog.ts";
import {
  __resetSchedulerForTest,
  acquireExclusiveSlot,
  acquireRunSlot,
  admissible,
  kickScheduler,
  type Limits,
  RunSlotAbortedError,
  resolveMaxConcurrent,
  resetSlotProbe,
  schedulerState,
  tryAcquireReviewLane,
  tryAcquireRunSlot,
} from "../scheduler.ts";
import { reportBackendSlots } from "./fake-backend-slots.ts";

/**
 * The queue's job is to stop two conversations interleaving their requests to
 * a backend that can only hold one cached prompt prefix. These cases are about
 * the ordering guarantees that follow from that — and about the two places
 * where getting it wrong strands a run forever rather than merely slowing it.
 */
/**
 * The env pin is read at call time, so nothing here touches the shared
 * settings cache. Deliberately: `resetServerSettingsCache()` is process-global
 * and files run in one worker, so clearing it mid-run made another suite's
 * `updateSandboxSettings` see a changed value, sweep every live sandbox, and
 * fail four unrelated container tests.
 */
function pin(max: number) {
  process.env.INFERENCE_MAX_CONCURRENT_RUNS = String(max);
  resetSlotProbe();
}

const noop = () => undefined;

/** Point the built-in provider at a test backend, the way Compose's sidecar
 * is attached. Returns the undo. */
function attachBuiltin(url: string): () => void {
  const prev = { mode: process.env.LLAMA_MODE, url: process.env.LLAMA_ROUTER_URL };
  process.env.LLAMA_MODE = "attach";
  process.env.LLAMA_ROUTER_URL = url;
  resetSlotProbe();
  return () => {
    if (prev.mode === undefined) Reflect.deleteProperty(process.env, "LLAMA_MODE");
    else process.env.LLAMA_MODE = prev.mode;
    if (prev.url === undefined) Reflect.deleteProperty(process.env, "LLAMA_ROUTER_URL");
    else process.env.LLAMA_ROUTER_URL = prev.url;
    resetSlotProbe();
  };
}

beforeEach(() => {
  __resetSchedulerForTest();
  pin(1);
});

afterEach(() => {
  Reflect.deleteProperty(process.env, "INFERENCE_MAX_CONCURRENT_RUNS");
  __resetSchedulerForTest();
});

/** Waits until a run has actually joined the given queue. */
async function waitForWaiters(providerId?: string, count = 1): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (schedulerState(providerId).waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`no run joined the queue for ${providerId ?? "the built-in backend"}`);
}

/** A never-aborted signal, which is what an ordinary run has. */
function live(): AbortSignal {
  return new AbortController().signal;
}

describe("admissible (who gets in, given the counts)", () => {
  const counts = (byModel: Record<string, number>, exclusive = false) => {
    const map = new Map(Object.entries(byModel));
    return { running: [...map.values()].reduce((a, b) => a + b, 0), byModel: map, exclusive };
  };
  const provider = (max: number): Limits => ({ perModel: false, of: () => max });
  // A device whose model "a" has two slots and "b" none it could name (the floor).
  const device: Limits = { perModel: true, of: (m) => (m === "a" ? 2 : 1) };
  const run = (model: string | null) => ({ exclusive: false, model });

  it("a provider: fewer than its limit, whatever the models", () => {
    expect(admissible(counts({ a: 1 }), run("b"), provider(2))).toBe(true);
    expect(admissible(counts({ a: 1, b: 1 }), run("a"), provider(2))).toBe(false);
  });

  it("a device: up to the model's own slots, not the device's floor", () => {
    expect(admissible(counts({}), run("a"), device)).toBe(true);
    expect(admissible(counts({ a: 1 }), run("a"), device)).toBe(true);
    expect(admissible(counts({ a: 2 }), run("a"), device)).toBe(false);
    expect(admissible(counts({ b: 1 }), run("b"), device)).toBe(false);
  });

  it("a device: never a run on one model beside a run on another", () => {
    expect(admissible(counts({ a: 1 }), run("b"), device)).toBe(false);
    expect(admissible(counts({ b: 1 }), run("a"), device)).toBe(false);
    // A run that named no model counts as a model of its own.
    expect(admissible(counts({ "": 1 }), run("a"), device)).toBe(false);
    expect(admissible(counts({ a: 1 }), run(null), device)).toBe(false);
    // A model whose runs all finished holds nothing.
    expect(admissible(counts({ a: 0 }), run("b"), device)).toBe(true);
  });

  it("nothing past an exclusive holder; an exclusive entrant only into an idle backend", () => {
    expect(admissible(counts({}, true), run("a"), device)).toBe(false);
    expect(admissible(counts({}, true), run(null), provider(4))).toBe(false);
    expect(admissible(counts({}), { exclusive: true, model: null }, provider(4))).toBe(true);
    expect(admissible(counts({ a: 1 }), { exclusive: true, model: null }, provider(4))).toBe(false);
  });
});

describe("one slot", () => {
  it("admits the first run and makes the second wait", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop });
    expect(first).not.toBeNull();

    let secondAdmitted = false;
    const second = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => {
      secondAdmitted = true;
      return s;
    });

    await Promise.resolve();
    expect(secondAdmitted).toBe(false);
    expect(schedulerState()).toMatchObject({ running: 1, waiting: 1 });

    first?.release();
    expect(await second).not.toBeNull();
    expect(schedulerState().running).toBe(1);
  });

  it("admits waiters in the order they arrived", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop });
    const order: string[] = [];
    const a = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => { order.push("a"); return s; });
    const b = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => { order.push("b"); return s; });

    first?.release();
    (await a)?.release();
    (await b)?.release();

    expect(order).toEqual(["a", "b"]);
  });

  it("tells each waiter its place, and counts it down as the queue moves", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop });
    const positions: number[] = [];
    const a = acquireRunSlot({ signal: live(), onQueued: noop });
    const b = acquireRunSlot({ signal: live(), onQueued: (p) => positions.push(p) });

    // b joins behind a, then moves up when a is admitted. A single number sent
    // once would leave the client showing "#2" for the rest of the wait.
    await Promise.resolve();
    expect(positions[0]).toBe(2);

    first?.release();
    (await a)?.release();
    (await b)?.release();
    expect(positions).toContain(1);
  });
});

describe("onAdmitted — the queue end the thread list needs (#282)", () => {
  it("fires on the fast path, with no wait", async () => {
    let admitted = 0;
    const slot = await acquireRunSlot({ signal: live(), onQueued: noop, onAdmitted: () => { admitted++; } });
    expect(slot).not.toBeNull();
    expect(admitted).toBe(1);
    slot?.release();
  });

  it("fires when a queued run reaches the front", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop });
    let secondAdmitted = 0;
    const second = acquireRunSlot({
      signal: live(), onQueued: noop, onAdmitted: () => { secondAdmitted++; },
    });
    await Promise.resolve();
    // Waiting is not admitted: a row still says "Queued".
    expect(secondAdmitted).toBe(0);
    first?.release();
    const slot = await second;
    expect(secondAdmitted).toBe(1);
    slot?.release();
  });

  it("fires again when a yielded run takes the slot back", async () => {
    // The case that would otherwise leave a thread-list row saying "Queued"
    // forever: a run parked on an approval hands the slot back (its row says
    // "Awaiting approval"), then re-enters the queue on answer. `onQueued`
    // says "waiting" and never says "you're in" — without onAdmitted there
    // is no edge to undo the queue state on the way back.
    let admittedCount = 0;
    const held = await acquireRunSlot({
      signal: live(), onQueued: noop, onAdmitted: () => { admittedCount++; },
    });
    if (!held) throw new Error("not admitted");
    let releaseApproval: (() => void) | undefined;
    const approval = new Promise<void>((r) => { releaseApproval = () => { r(); }; });
    const yielded = held.yieldWhile(() => approval);
    releaseApproval?.();
    await yielded;
    // Once for the original admission, once for the return to the front.
    expect(admittedCount).toBe(2);
    held.release();
  });
});

describe("more slots than runs", () => {
  it("does not queue at all when the backend can hold several prefixes", async () => {
    pin(3);
    const slots = await Promise.all([
      acquireRunSlot({ signal: live(), onQueued: noop }),
      acquireRunSlot({ signal: live(), onQueued: noop }),
      acquireRunSlot({ signal: live(), onQueued: noop }),
    ]);
    expect(slots.every(Boolean)).toBe(true);
    expect(schedulerState()).toMatchObject({ running: 3, waiting: 0 });
  });
});

describe("waiting for a human", () => {
  it("frees the slot during an approval and takes it back at the front", async () => {
    const held = await acquireRunSlot({ signal: live(), onQueued: noop });
    if (!held) throw new Error("not admitted");

    // Someone else is already queued behind the approving run.
    const queuedOrder: string[] = [];
    const other = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => {
      queuedOrder.push("other");
      return s;
    });

    let approvalResolved: (() => void) | undefined;
    const approval = new Promise<boolean>((r) => { approvalResolved = () => { r(true); }; });
    const yielded = held.yieldWhile(() => approval).then(() => { queuedOrder.push("approver"); });

    // With the slot handed back, the waiting run gets to work — that is the
    // point of yielding rather than holding through a wait measured in the
    // time a person takes to click.
    expect(await other).not.toBeNull();

    approvalResolved?.();
    (await other)?.release();
    await yielded;

    // The approver came back ahead of anything that queued behind it, so
    // answering a prompt never costs the user their place.
    expect(queuedOrder).toEqual(["other", "approver"]);
    held.release();
  });

  it("re-takes the slot even when the awaited work throws, so it is released once", async () => {
    const held = await acquireRunSlot({ signal: live(), onQueued: noop });
    if (!held) throw new Error("not admitted");

    await expect(
      held.yieldWhile(() => Promise.reject(new Error("tool blew up"))),
    ).rejects.toThrow("tool blew up");

    // Still exactly one run holding the backend: releasing now must take it to
    // zero, not to minus one (which would let two runs in forever after).
    expect(schedulerState().running).toBe(1);
    held.release();
    expect(schedulerState().running).toBe(0);
  });
});

describe("a stopped run does not hold up the queue", () => {
  it("gives up its place when aborted while waiting", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop });
    const stopping = new AbortController();
    const abandoned = acquireRunSlot({ signal: stopping.signal, onQueued: noop });

    stopping.abort();
    // Null rather than a rejection: the run starters call the engine
    // fire-and-forget, so a throw here would surface as an unhandled rejection
    // instead of a cancelled turn.
    expect(await abandoned).toBeNull();
    expect(schedulerState().waiting).toBe(0);

    first?.release();
    expect(schedulerState()).toMatchObject({ running: 0, waiting: 0 });
  });

  it("does not admit a run that was already stopped before it asked", async () => {
    const stopping = new AbortController();
    stopping.abort();
    expect(await acquireRunSlot({ signal: stopping.signal, onQueued: noop })).toBeNull();
    expect(schedulerState()).toMatchObject({ running: 0, waiting: 0 });
  });

  it("throws out of an approval wait when the run is stopped meanwhile", async () => {
    const stopping = new AbortController();
    const held = await acquireRunSlot({ signal: stopping.signal, onQueued: noop });
    if (!held) throw new Error("not admitted");
    // Another run takes the slot the moment it is handed back, so the stopped
    // one cannot simply walk back in.
    const blocker = held.yieldWhile(async () => {
      const other = await acquireRunSlot({ signal: live(), onQueued: noop });
      stopping.abort();
      return other;
    });
    await expect(blocker).rejects.toBeInstanceOf(RunSlotAbortedError);
  });
});

describe("raising the limit applies at once", () => {
  // The queue used to re-check its limit only when a slot was released, so
  // an admin raising it to unstick waiting chats changed nothing until the
  // one run holding the slot finished — from the settings screen, a dead
  // control for exactly as long as the slow run they reached for it over.
  it("admits a waiter when the limit goes up, without waiting for a release", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop });
    expect(first).not.toBeNull();

    let secondAdmitted = false;
    const second = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => {
      secondAdmitted = true;
      return s;
    });
    await Promise.resolve();
    expect(secondAdmitted).toBe(false);

    pin(2);
    kickScheduler();
    expect(await second).not.toBeNull();
    expect(schedulerState()).toMatchObject({ running: 2, waiting: 0 });
    first?.release();
  });
});

describe("how many runs are allowed at once", () => {
  it("prefers the environment pin over everything else", async () => {
    pin(7);
    await expect(resolveMaxConcurrent()).resolves.toBe(7);
  });

  it("falls back to one when the backend will not say how many slots it has", async () => {
    Reflect.deleteProperty(process.env, "INFERENCE_MAX_CONCURRENT_RUNS");
    // Nothing pinned, nothing persisted, and the probe pointed at a port with
    // no backend on it — which is the same answer LM Studio gives on a live
    // one, since it reports nothing about slots on any endpoint. Driven
    // through the real probe rather than a module mock: mocking an ES export
    // means resetting the module registry, which every other suite sharing
    // this worker then inherits.
    const restore = attachBuiltin("http://127.0.0.1:1");
    try {
      await expect(resolveMaxConcurrent()).resolves.toBe(1);
    } finally {
      restore();
    }
  });
});

describe("one queue per backend", () => {
  /**
   * The thing being protected is *one backend's* cached prefix and *one
   * backend's* capacity. Sharing a queue across backends would make a chat on
   * a hosted provider — which has no prefix cache to protect and plenty of
   * headroom — wait for a local run's tool work to finish, while the backend
   * it was queued behind sat idle.
   */
  it("does not make one provider's run wait for another's", async () => {
    // One slot each, and the built-in backend's is taken.
    const local = await acquireRunSlot({ signal: live(), onQueued: noop });
    expect(local).not.toBeNull();

    // A run on another provider is admitted immediately, not queued.
    const remote = await acquireRunSlot({ signal: live(), onQueued: noop, providerId: "prov-a" });
    expect(remote).not.toBeNull();
    expect(schedulerState("prov-a")).toMatchObject({ running: 1, waiting: 0 });
    // And the built-in queue is untouched by it.
    expect(schedulerState()).toMatchObject({ running: 1, waiting: 0 });

    local?.release();
    remote?.release();
  });

  it("still queues a second run on the same provider", async () => {
    const first = await acquireRunSlot({ signal: live(), onQueued: noop, providerId: "prov-b" });
    expect(first).not.toBeNull();

    let admitted = false;
    const second = acquireRunSlot({ signal: live(), onQueued: noop, providerId: "prov-b" }).then((s) => {
      admitted = true;
      return s;
    });
    // Polled rather than given one microtask: resolving a non-default
    // provider's limit reads the provider cache, so joining the queue takes
    // more than a tick and a fixed wait would be a race either way.
    await waitForWaiters("prov-b");
    expect(admitted).toBe(false);
    expect(schedulerState("prov-b")).toMatchObject({ running: 1, waiting: 1 });

    first?.release();
    const slot = await second;
    expect(slot).not.toBeNull();
    slot?.release();
  });

  it("reports an untouched provider as idle rather than inventing a queue", () => {
    expect(schedulerState("never-used")).toMatchObject({ running: 0, waiting: 0 });
  });

  it("gives an unresolvable provider the floor, not the built-in backend's slot count", async () => {
    // Review finding. A provider that cannot be resolved used to fall through
    // to `probeTotalSlots(undefined)`, which means "the built-in backend" — so
    // its queue was sized from local llama.cpp's `--parallel` and cached for a
    // minute. The probe target here answers /props with eight slots; an
    // unresolvable provider must still get one.
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ total_slots: 8 }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const restore = attachBuiltin(`http://127.0.0.1:${String(port)}`);
    Reflect.deleteProperty(process.env, "INFERENCE_MAX_CONCURRENT_RUNS");
    // The router answers /props per model, so the built-in provider's slots
    // are its one servable model's — this suite's own, under its own host id.
    const host = `test-scheduler-${String(port)}`;
    const previousHost = process.env.LOXAIC_INSTANCE_ID;
    process.env.LOXAIC_INSTANCE_ID = host;
    await db.insert(localModels).values({
      id: "sched/one:Q4",
      hostId: host,
      repo: "sched/one",
      revision: "0".repeat(40),
      quant: "Q4",
      files: [],
      sizeBytes: 0,
      status: "ready",
      enabled: true,
      displayName: "one",
      publisher: "sched",
    });
    invalidateLocalModelCache();
    try {
      // The built-in backend really does report eight — so the probe works,
      // and the next assertion is not passing by accident.
      await expect(resolveMaxConcurrent()).resolves.toBe(8);
      await expect(resolveMaxConcurrent("00000000-0000-4000-8000-000000000000")).resolves.toBe(1);
    } finally {
      restore();
      await db.delete(localModels).where(eq(localModels.hostId, host));
      if (previousHost === undefined) Reflect.deleteProperty(process.env, "LOXAIC_INSTANCE_ID");
      else process.env.LOXAIC_INSTANCE_ID = previousHost;
      invalidateLocalModelCache();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  });

  it("applies the environment pin to the built-in backend only", async () => {
    // INFERENCE_MAX_CONCURRENT_RUNS describes the deployment's own backend.
    // Someone else's API is not it, and has its own per-row setting instead.
    pin(1);
    await expect(resolveMaxConcurrent()).resolves.toBe(1);
    // An unknown provider id resolves through the probe and lands on the
    // floor of 1 — never "unlimited", which would restore the interleaving
    // invisibly.
    await expect(resolveMaxConcurrent("prov-unknown")).resolves.toBe(1);
  });
});

describe("taking the whole backend (a context-stage switch)", () => {
  it("waits for every running run, even with slots to spare", async () => {
    pin(4);
    const a = await acquireRunSlot({ signal: live(), onQueued: noop });
    const b = await acquireRunSlot({ signal: live(), onQueued: noop });
    let held = false;
    const exclusive = acquireExclusiveSlot({ signal: live(), onQueued: noop }).then((s) => { held = true; return s; });
    await waitForWaiters();
    a?.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(held).toBe(false);
    b?.release();
    const slot = await exclusive;
    expect(slot).not.toBeNull();
    expect(schedulerState()).toMatchObject({ running: 1, exclusive: true });
    slot?.release();
    expect(schedulerState()).toMatchObject({ running: 0, exclusive: false });
  });

  it("lets nothing start behind it — a stream of new runs cannot starve it", async () => {
    pin(4);
    const running = await acquireRunSlot({ signal: live(), onQueued: noop });
    const exclusive = acquireExclusiveSlot({ signal: live(), onQueued: noop });
    await waitForWaiters();
    // Slots are free, but the switch is at the front of the line.
    let laterAdmitted = false;
    const later = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => { laterAdmitted = true; return s; });
    await waitForWaiters(undefined, 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(laterAdmitted).toBe(false);

    running?.release();
    const slot = await exclusive;
    await new Promise((r) => setTimeout(r, 20));
    // Still nothing while the switch holds the backend...
    expect(laterAdmitted).toBe(false);
    slot?.release();
    // ...and the run behind it goes as soon as it lets go.
    expect(await later).not.toBeNull();
  });

  it("is admitted at once on an idle backend, and gives way when stopped in line", async () => {
    const idle = await acquireExclusiveSlot({ signal: live(), onQueued: noop });
    expect(idle).not.toBeNull();
    idle?.release();

    const running = await acquireRunSlot({ signal: live(), onQueued: noop });
    const stop = new AbortController();
    const exclusive = acquireExclusiveSlot({ signal: stop.signal, onQueued: noop });
    const behind = acquireRunSlot({ signal: live(), onQueued: noop });
    await waitForWaiters(undefined, 2);
    stop.abort();
    expect(await exclusive).toBeNull();
    running?.release();
    // With the switch gone, the run that queued behind it is not stranded.
    expect(await behind).not.toBeNull();
  });

  it("admits the run behind a cancelled switch at once when a slot is free — no release needed", async () => {
    pin(2);
    // One ordinary run holds a slot; the other is free.
    const running = await acquireRunSlot({ signal: live(), onQueued: noop });
    const stop = new AbortController();
    const exclusive = acquireExclusiveSlot({ signal: stop.signal, onQueued: noop });
    await waitForWaiters();
    // The fast path refuses it: a switch is at the front of the line.
    let admitted = false;
    const behind = acquireRunSlot({ signal: live(), onQueued: noop }).then((s) => { admitted = true; return s; });
    await waitForWaiters(undefined, 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(admitted).toBe(false);

    stop.abort();
    expect(await exclusive).toBeNull();
    // The running run has not finished and nothing else released; the run that
    // was held back must not wait for one.
    expect(await Promise.race([behind, new Promise((r) => setTimeout(() => { r("stranded"); }, 1000))])).not.toBe("stranded");
    expect(schedulerState()).toMatchObject({ running: 2 });
    (await behind)?.release();
    running?.release();
  });
});

describe("tryAcquireRunSlot (a progress review beside its run)", () => {
  it("takes a spare slot, and gives it back", async () => {
    pin(2);
    const run = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    const spare = await tryAcquireRunSlot();
    expect(spare).not.toBeNull();
    expect(schedulerState().running).toBe(2);
    spare?.release();
    spare?.release();
    expect(schedulerState().running).toBe(1);
    run?.release();
  });

  it("never waits: no spare slot is null, and the run lends its own", async () => {
    pin(1);
    const run = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    expect(await tryAcquireRunSlot()).toBeNull();
    expect(schedulerState()).toMatchObject({ running: 1, waiting: 0 });
    run?.release();
  });

  it("does not jump ahead of someone's queued chat", async () => {
    pin(2);
    const a = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    const b = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    const queued = acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    await new Promise((r) => setTimeout(r, 10));
    expect(schedulerState().waiting).toBe(1);
    // A slot frees and the waiter takes it; with the waiter gone, the queue is
    // full again and a review still gets nothing.
    a?.release();
    const c = await queued;
    expect(await tryAcquireRunSlot()).toBeNull();
    b?.release();
    c?.release();
  });

  it("hands a freed slot to a waiter, not to a review", async () => {
    pin(1);
    const run = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    const queued = acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    await new Promise((r) => setTimeout(r, 10));
    pin(2);
    // Room now, but someone is in line: the review must not take it first.
    expect(await tryAcquireRunSlot()).toBeNull();
    kickScheduler();
    const next = await queued;
    run?.release();
    next?.release();
  });
});

describe("tryAcquireReviewLane (a review on a backend slot the run limit leaves idle)", () => {
  let undo: (() => Promise<void>) | null = null;
  /**
   * The box this was found on, in small: a router serving two models, the
   * first loaded with `slots` slots and the second not loaded, under a run
   * limit of `limit`. Returns both ids and how often each was asked about.
   */
  async function backend(slots: number, limit: number) {
    const router = await reportBackendSlots([{ slots }, { slots: null }]);
    undo = router.undo;
    pin(limit);
    return { loaded: router.ids[0], unloaded: router.ids[1], asked: router.asked };
  }
  afterEach(async () => {
    await undo?.();
    undo = null;
  });
  const run = () => acquireRunSlot({ signal: live(), onQueued: noop });
  const lane = (model: string, providerId: string = DEFAULT_PROVIDER_ID) => tryAcquireReviewLane(providerId, model);

  it("is open for a loaded model with more slots than the limit, on a backend serving several models", async () => {
    const { loaded } = await backend(4, 2);
    const a = await run();
    const b = await run();
    // No run slot to spare: what a review found before, every time.
    expect(await tryAcquireRunSlot()).toBeNull();
    const held = await lane(loaded);
    expect(held).not.toBeNull();
    // Beside the runs, not one of them.
    expect(schedulerState()).toMatchObject({ running: 2, waiting: 0, reviewLane: true });
    held?.release();
    a?.release();
    b?.release();
    // The limit itself is what it was: with several models and nothing
    // pinned, the backend as a whole still will not say, and that means one.
    await expect(resolveMaxConcurrent()).resolves.toBe(2);
    Reflect.deleteProperty(process.env, "INFERENCE_MAX_CONCURRENT_RUNS");
    resetSlotProbe();
    await expect(resolveMaxConcurrent()).resolves.toBe(1);
  });

  it("is shut for a model that is not loaded, and for one the router does not know", async () => {
    const { loaded, unloaded } = await backend(4, 2);
    expect(await lane(unloaded)).toBeNull();
    expect(await lane("llama-3.1-8b-instruct")).toBeNull();
    expect(schedulerState().reviewLane).toBe(false);
    // The loaded one beside it still has its lane.
    const held = await lane(loaded);
    expect(held).not.toBeNull();
    held?.release();
  });

  it("is shut when the model has no more slots than the limit", async () => {
    const { loaded } = await backend(2, 2);
    expect(await lane(loaded)).toBeNull();
    // Nor when the limit was set above what the model holds.
    pin(3);
    expect(await lane(loaded)).toBeNull();
    // One more than the limit is enough.
    pin(1);
    const held = await lane(loaded);
    expect(held).not.toBeNull();
    held?.release();
  });

  it("asks the router about a model once a minute, not at every look", async () => {
    const { loaded, unloaded, asked } = await backend(4, 2);
    for (let i = 0; i < 3; i++) (await lane(loaded))?.release();
    expect(asked(loaded)).toBe(1);
    // "Not loaded" is remembered too.
    for (let i = 0; i < 3; i++) expect(await lane(unloaded)).toBeNull();
    expect(asked(unloaded)).toBe(1);
    resetSlotProbe();
    (await lane(loaded))?.release();
    expect(asked(loaded)).toBe(2);
  });

  it("is open below the limit too, and leaves the run slots as they were", async () => {
    const { loaded } = await backend(4, 2);
    const a = await run();
    const held = await lane(loaded);
    expect(held).not.toBeNull();
    expect(schedulerState()).toMatchObject({ running: 1, reviewLane: true });
    // The spare run slot is still there for a run or a review to take.
    const spare = await tryAcquireRunSlot();
    expect(spare).not.toBeNull();
    spare?.release();
    held?.release();
    a?.release();
  });

  it("is one review wide, and free again once released", async () => {
    const { loaded } = await backend(4, 2);
    const first = await lane(loaded);
    expect(first).not.toBeNull();
    expect(await lane(loaded)).toBeNull();
    first?.release();
    expect(schedulerState().reviewLane).toBe(false);
    const second = await lane(loaded);
    expect(second).not.toBeNull();
    // Released twice, the first holder does not free the second's lane.
    first?.release();
    expect(schedulerState().reviewLane).toBe(true);
    expect(await lane(loaded)).toBeNull();
    second?.release();
  });

  it("does not exist on a backend that will not answer", async () => {
    // A limit of two, set by hand, over a backend that answers nothing.
    const restore = attachBuiltin("http://127.0.0.1:1");
    pin(2);
    try {
      expect(await lane("slots/any:Q4")).toBeNull();
      expect(schedulerState().reviewLane).toBe(false);
    } finally {
      restore();
    }
  });

  it("does not exist when the limit follows the backend: every slot is a run's", async () => {
    // One model, so the backend's count is the limit itself.
    const router = await reportBackendSlots([{ slots: 4 }]);
    undo = router.undo;
    Reflect.deleteProperty(process.env, "INFERENCE_MAX_CONCURRENT_RUNS");
    await expect(resolveMaxConcurrent()).resolves.toBe(4);
    expect(await lane(router.ids[0])).toBeNull();
  });

  it("does not exist for a provider that cannot be resolved", async () => {
    const { loaded } = await backend(8, 1);
    expect(await lane(loaded, "00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("is shut while the backend is held exclusively, and while a switch waits for it", async () => {
    const { loaded } = await backend(4, 2);
    const exclusive = await acquireExclusiveSlot({ signal: live(), onQueued: noop });
    expect(await lane(loaded)).toBeNull();
    exclusive?.release();

    const a = await run();
    const switching = acquireExclusiveSlot({ signal: live(), onQueued: noop });
    await waitForWaiters();
    // The reload is coming as soon as the run ends: no review starts under it.
    expect(await lane(loaded)).toBeNull();
    a?.release();
    (await switching)?.release();
    const held = await lane(loaded);
    expect(held).not.toBeNull();
    held?.release();
  });

  it("neither delays a run waiting in line nor is refused because of one", async () => {
    const { loaded } = await backend(4, 1);
    const a = await run();
    let admitted = false;
    const queued = run().then((slot) => {
      admitted = true;
      return slot;
    });
    await waitForWaiters();
    const held = await lane(loaded);
    expect(held).not.toBeNull();
    // The waiter is where it was, and gets the slot the moment it frees,
    // with the lane still taken.
    expect(schedulerState()).toMatchObject({ running: 1, waiting: 1, reviewLane: true });
    a?.release();
    const b = await queued;
    expect(admitted).toBe(true);
    expect(schedulerState()).toMatchObject({ running: 1, waiting: 0, reviewLane: true });
    // Nor does it hold back a switch: nothing is running once the run ends.
    b?.release();
    const switched = await acquireExclusiveSlot({ signal: live(), onQueued: noop });
    expect(schedulerState()).toMatchObject({ exclusive: true, reviewLane: true });
    switched?.release();
    held?.release();
  });
});

describe("RunSlot.parkedMs (a run's working time)", () => {
  it("counts the time out of the slot, including getting back in", async () => {
    pin(1);
    const slot = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    if (!slot) throw new Error("no slot");
    expect(slot.parkedMs()).toBe(0);
    // Someone else holds the backend while this run waits for a person, so
    // re-entry waits too.
    let other: { release(): void } | null = null;
    await slot.yieldWhile(async () => {
      other = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
      await new Promise((r) => setTimeout(r, 60));
      setTimeout(() => other?.release(), 60);
    });
    expect(slot.parkedMs()).toBeGreaterThanOrEqual(110);
    const before = slot.parkedMs();
    await slot.yieldWhile(async () => new Promise((r) => setTimeout(r, 30)));
    expect(slot.parkedMs()).toBeGreaterThanOrEqual(before + 25);
    slot.release();
  });

  it("does not count what a model did for the run meanwhile, only the waits around it", async () => {
    pin(1);
    const slot = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    if (!slot) throw new Error("no slot");
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const said = await slot.yieldWhile(async (working) => {
      await pause(50);
      return working(async () => {
        await pause(300);
        return "verdict";
      });
    });
    expect(said).toBe("verdict");
    await expect(
      slot.yieldWhile((working) =>
        working(async () => {
          await pause(300);
          throw new Error("the model failed");
        }),
      ),
    ).rejects.toThrow("the model failed");
    expect(slot.parkedMs()).toBeGreaterThanOrEqual(45);
    expect(slot.parkedMs()).toBeLessThan(250);
    slot.release();
  });

  it("counts a wait that failed", async () => {
    pin(1);
    const slot = await acquireRunSlot({ signal: new AbortController().signal, onQueued: noop });
    if (!slot) throw new Error("no slot");
    await expect(
      slot.yieldWhile(async () => {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("approval failed");
      }),
    ).rejects.toThrow("approval failed");
    expect(slot.parkedMs()).toBeGreaterThanOrEqual(35);
    slot.release();
  });
});
