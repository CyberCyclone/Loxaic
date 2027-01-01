import { v4 as uuid } from "uuid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROVIDER_ID, deviceIdOfProvider, type ReviewAction, type ReviewVerdict, type RunReview, type Todo } from "@loxaic/types";
import type { CompletionResult } from "../../../inference/provider.ts";
import { __resetSchedulerForTest, resetSlotProbe, schedulerState, tryAcquireReviewLane, tryAcquireRunSlot } from "../../../inference/scheduler.ts";
import { reportBackendSlots } from "../../../inference/__tests__/fake-backend-slots.ts";
import {
  DEFAULT_REVIEW_PROMPT,
  DIGEST_PAST_REVIEWS,
  LONG_CALL_CHARS,
  PAUSED_STEP_REVIEW_MAX_CONTEXT,
  ProgressReviewer,
  REPLY_REVIEW_CHARS,
  TIME_REVIEW_STEPS,
  reviewCard,
  unattendedReplyChars,
  type ReviewModel,
  type ReviewRecord,
} from "../progress-review.ts";

/**
 * The reviewer's sequencing, driven directly: what it does with a decision
 * when the switch moves under it, the ceiling of a run nobody is watching, and
 * the looks it takes while a reply is still being written. The engine's own
 * use of it is progress-review-run.test.ts.
 *
 * The mock backend answers a review from keywords in the task
 * (inference/provider.ts): `review-stuck`, else progressing.
 */
process.env.MOCK_INFERENCE = "true";

const MODEL = "llama-3.1-8b-instruct";
const HOURS = 60 * 60 * 1000;

type Emitted =
  | { kind: "run.review.start"; mode: "alongside" | "paused"; review: RunReview }
  | { kind: "run.review.end"; verdict: ReviewVerdict | null; action: ReviewAction; reason?: string; review: RunReview };

/** A reviewer for a run that holds one of the backend's `slots`, as a real
 * run does: with one slot a review has to borrow the run's own. */
async function make(over: {
  slots?: number;
  /** Other runs going on the same backend, each holding a run slot. */
  otherRuns?: number;
  everyMs?: number;
  everySteps?: number;
  enabled?: boolean;
  unattended?: boolean;
  subagent?: boolean;
  limitMs?: number | null;
  task?: string;
  todos?: Todo[];
  onStart?: () => void;
  ownProviderId?: string;
  /** The model chosen for reviews, as the engine would look it up. */
  pick?: () => Promise<ReviewModel | null>;
  /** What writing a review's record does; the default returns at once. */
  save?: (record: ReviewRecord) => Promise<void> | void;
}) {
  process.env.INFERENCE_MAX_CONCURRENT_RUNS = String(over.slots ?? 1);
  resetSlotProbe();
  for (let i = 0; i <= (over.otherRuns ?? 0); i++) {
    if (!(await tryAcquireRunSlot(DEFAULT_PROVIDER_ID))) throw new Error("a run's slot was not free");
  }
  const state = { worked: 0, off: false, realTime: null as number | null, task: over.task ?? "review-stuck: go round again" };
  const events: Emitted[] = [];
  const usage: CompletionResult[] = [];
  const usageModels: string[] = [];
  const records: ReviewRecord[] = [];
  // The newest row the run has written, as the engine would say it.
  const position = { lamport: 100 };
  const switchListeners = new Set<() => void>();
  const reviewer = new ProgressReviewer({
    prefs: {
      enabled: over.enabled ?? true,
      everyMs: over.everyMs ?? 8 * HOURS,
      everySteps: over.everySteps ?? 1,
      instructions: DEFAULT_REVIEW_PROMPT,
    },
    subagent: over.subagent ?? false,
    unattended: over.unattended ?? false,
    limitMs: over.limitMs ?? null,
    replyChars: over.unattended ? unattendedReplyChars() : null,
    get task() {
      return state.task;
    },
    todos: over.todos,
    own: { model: MODEL, providerId: over.ownProviderId ?? DEFAULT_PROVIDER_ID, thinking: {} },
    ...(over.pick ? { pick: over.pick } : {}),
    runSignal: new AbortController().signal,
    workedMs: () => (state.realTime === null ? state.worked : Date.now() - state.realTime),
    switchedOff: () => state.off,
    onSwitch: (listener) => {
      switchListeners.add(listener);
      return () => switchListeners.delete(listener);
    },
    onUsage: (result, model) => {
      usage.push(result);
      usageModels.push(model);
    },
    // A real reply is looked at every ten seconds; a test cannot wait that.
    replyPollMs: 100,
    streamId: "stream-1",
    position: () => position.lamport,
    onReview: (record) => {
      records.push(record);
      return over.save?.(record);
    },
    emit: (event) => {
      events.push(event);
      if (event.kind === "run.review.start") over.onStart?.();
    },
  });
  const step = (contextTokens: number | null = 1_000) => {
    reviewer.recordStep({ calls: [], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens });
  };
  /** A step that changed a file, or wrote the todo list with `done` of 3 done. */
  const write = (path: string, ok = true) => {
    reviewer.recordStep({ calls: [{ tool: "fs_edit", args: JSON.stringify({ path, oldText: "a", newText: "b" }), result: "Edited", ok }], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
  };
  const todo = (done: number, what = "item", of = 3) => {
    const todos = Array.from({ length: of }, (_, i) => ({ id: String(i), text: `${what} ${String(i)}`, status: i < done ? "completed" : "pending" }));
    reviewer.recordStep({ calls: [{ tool: "todo_write", args: JSON.stringify({ todos }), result: "ok", ok: true }], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
  };
  /** The switch as a person flips it, mid-run. */
  const flip = (off: boolean) => {
    state.off = off;
    for (const listener of [...switchListeners]) listener();
  };
  return { reviewer, flip, switchListeners, state, events, usage, usageModels, records, position, step, write, todo };
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const ended = (events: Emitted[]) => events.filter((e) => e.kind === "run.review.end");

describe("ProgressReviewer", () => {
  const made: ProgressReviewer[] = [];
  const track = async <T extends { reviewer: ProgressReviewer }>(making: Promise<T>): Promise<T> => {
    const m = await making;
    made.push(m.reviewer);
    return m;
  };

  afterEach(() => {
    for (const r of made.splice(0)) r.dispose();
    delete process.env.INFERENCE_MAX_CONCURRENT_RUNS;
    resetSlotProbe();
    __resetSchedulerForTest();
  });

  it("withdraws a decision that was waiting when the switch is turned off", async () => {
    const { reviewer, state, events, step } = await track(make({ slots: 2 }));
    step();
    // A spare slot: the review runs beside the run, and its decision waits.
    expect(await reviewer.atStepEnd()).toBeNull();
    await waitFor("the review to end", () => ended(events).length === 1);
    await waitFor("its decision to be waiting", () => reviewer.hasDecision());

    state.off = true;
    expect(reviewer.hasDecision()).toBe(false);
    expect(reviewer.takeReady()).toBeNull();
    // Gone for good: turning the switch back on does not bring it back.
    state.off = false;
    expect(reviewer.takeReady()).toBeNull();
  });

  describe("when checks are switched off while the run is paused for one", () => {
    it("carries on at once, and the check says why it has no verdict", async () => {
      const m = await track(make({ task: "review-slow: go round", onStart: () => setTimeout(() => { m.flip(true); }, 100) }));
      m.step();
      const asked = Date.now();
      expect(await m.reviewer.atStepEnd()).toBeNull();
      expect(Date.now() - asked).toBeLessThan(5_000);
      expect(ended(m.events)).toMatchObject([{ verdict: null, action: "none", reason: "Progress checks were switched off before this one had a verdict." }]);
      expect(m.records).toHaveLength(1);
      expect(m.switchListeners.size).toBe(0);
      // Back on, it is checked as ever.
      m.flip(false);
      m.state.task = "review-stuck: go round";
      m.step();
      expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
      expect(m.switchListeners.size).toBe(0);
    });

    it("does not hold it against the model chosen for checks", async () => {
      const m = await track(
        make({
          task: "review-slow: go round",
          pick: () => Promise.resolve({ model: "other-model", providerId: DEFAULT_PROVIDER_ID, thinking: {}, capsThinking: false }),
          onStart: () => { if (m.records.length === 0) setTimeout(() => { m.flip(true); }, 100); },
        }),
      );
      m.step();
      await m.reviewer.atStepEnd();
      m.flip(false);
      m.state.task = "review-stuck: go round";
      m.step();
      await m.reviewer.atStepEnd();
      expect(m.records.map((r) => r.model)).toEqual(["other-model", "other-model"]);
    });

    it("waits for the check when they are switched on", async () => {
      const m = await track(make({ task: "review-brief review-stuck: go round", onStart: () => setTimeout(() => { m.flip(false); }, 100) }));
      m.step();
      expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck" });
    });
  });

  it("does not count a verdict nobody acted on towards the next one", async () => {
    const m = await track(
      make({
        // The switch goes off as the first review starts, and so is off when
        // its verdict lands.
        onStart: () => {
          if (ended(m.events).length === 0) m.state.off = true;
        },
      }),
    );
    m.step();
    expect(await m.reviewer.atStepEnd()).toBeNull();
    expect(ended(m.events)).toMatchObject([{ verdict: "stuck", action: "none" }]);

    // Back on: the run was never told anything, so this is its first warning.
    m.state.off = false;
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
  });

  it("stops a warned run with nothing to show for it, and never one that was not warned", async () => {
    const { reviewer, step, records } = await track(make({}));
    step();
    expect(await reviewer.atStepEnd()).toMatchObject({ action: "steer" });
    step();
    expect(await reviewer.atStepEnd()).toMatchObject({ action: "answer" });
    // What the second was told: the first, and that nothing came of it.
    expect(records[1].digest).toMatch(/- after step 1: stuck, redirected — .+\n {2}Since then, 1 step: no new file changed with its file tools; no todo item done\./);
  });

  it("redirects a run as often as its reviewer asks, and never stops it for the number", async () => {
    const { reviewer, step, events } = await track(make({ task: "review-wanders: here and there" }));
    for (let i = 0; i < 5; i++) {
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
    }
    expect(ended(events)).toHaveLength(5);
  });

  it("does nothing to a run that got on with its work while the check was being written", async () => {
    // Beside the run, which the mock's `review-brief` gives two seconds to.
    const m = await track(make({ slots: 2, task: "review-stuck review-brief: go round" }));
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the first check", () => m.reviewer.hasDecision());
    expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });

    m.step();
    await m.reviewer.atStepEnd();
    // It asks for a stop, on a digest from before this.
    m.write("src/new.ts");
    const interrupt = vi.fn();
    m.reviewer.interrupt = interrupt;
    const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "hm", startedAt: Date.now() }));
    await waitFor("the second check", () => ended(m.events).length === 2);
    await new Promise((r) => setTimeout(r, 300));
    stop();
    expect(ended(m.events)[1]).toMatchObject({ verdict: "stuck", action: "none" });
    // Nor is its reply cut, which would leave the engine nothing to say.
    expect(interrupt).not.toHaveBeenCalled();
    expect(m.reviewer.takeReady()).toBeNull();

    // The same with nothing done meanwhile: the same file again is nothing.
    // Nobody has found it getting on, so it is still a run that was warned.
    m.step();
    await m.reviewer.atStepEnd();
    m.write("src/new.ts");
    await waitFor("the third check", () => m.reviewer.hasDecision());
    expect(m.reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "answer" });
  });

  it("withdraws a redirect when the step it waited for finished something new", async () => {
    const m = await track(make({ slots: 2 }));
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the redirect", () => m.reviewer.hasDecision());
    m.write("src/new.ts");
    expect(await m.reviewer.atStepEnd()).toBeNull();
    await waitFor("its card to say nothing was done", () => m.records.length >= 2 && m.records[1].id === m.records[0].id);
    expect(m.records.slice(0, 2)).toMatchObject([{ action: "steer" }, { verdict: "stuck", action: "none" }]);

    // It was told nothing, so the next check says so and cannot stop it.
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the next check", () => m.reviewer.hasDecision());
    expect(m.reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
    const digest = m.records.at(-1)?.digest;
    expect(digest).toContain("- after step 1: stuck — ");
    expect(digest).not.toContain(", redirected");
    expect(digest).toContain("none redirected it.");
    expect(digest).not.toContain("Since then");
  });

  describe("with a verdict on a call the check watched being written", () => {
    const args = (path: string, size: number) => JSON.stringify({ path, content: "" }).replace('""', `"${"w".repeat(size)}"`);
    interface Call { tool: string; args: string }
    /** A reply writing `calls`, and a check of it that takes two seconds
     * ("review-brief") and has seen `seen` characters of the last. */
    async function checkedWhile(calls: Call[], seen: number, warned = false) {
      const m = await track(make({ slots: 2, everyMs: 300, everySteps: 1, task: "review-stuck: go round" }));
      if (warned) {
        m.step();
        await m.reviewer.atStepEnd();
        await waitFor("the warning", () => m.reviewer.hasDecision());
        expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
        m.events.length = 0;
        m.records.length = 0;
      }
      m.state.task = "review-stuck review-brief: go round";
      // Work for the time cadence to look at.
      m.step();
      const live = calls.map((c, i) => ({ tool: c.tool, text: i === calls.length - 1 ? c.args.slice(0, seen) : c.args }));
      m.state.realTime = Date.now();
      const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "", calls: live, startedAt: Date.now() }));
      await waitFor("the look", () => m.events.length === 1);
      m.state.realTime = null;
      const record = (all: Call[]) => {
        m.reviewer.recordStep({ calls: all.map((c) => ({ ...c, result: "ok", ok: true })), toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
      };
      return { ...m, stop, record, verdict: () => waitFor("the verdict", () => ended(m.events).length >= 1) };
    }
    const file = (path = "src/new.ts"): Call => ({ tool: "fs_write", args: args(path, 10_000) });

    it("redirects the run though the file was finished before the verdict", async () => {
      const m = await checkedWhile([file()], LONG_CALL_CHARS);
      m.stop();
      m.record([file()]);
      await m.verdict();
      expect(m.records).toMatchObject([{ verdict: "stuck", action: "steer" }]);
      expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
    });

    it("redirects it when the file lands while the decision waits for the step to end", async () => {
      const m = await checkedWhile([file()], LONG_CALL_CHARS);
      m.stop();
      await m.verdict();
      m.record([file()]);
      expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
      expect(m.records).toHaveLength(1);
    });

    it.each(["before the verdict", "while the decision waits"])("does not stop a warned run for a file it saw part of, finished %s", async (when) => {
      const m = await checkedWhile([file()], LONG_CALL_CHARS, true);
      m.stop();
      if (when === "before the verdict") m.record([file()]);
      await m.verdict();
      expect(m.records).toMatchObject([{ verdict: "stuck", action: when === "before the verdict" ? "steer" : "answer" }]);
      if (when !== "before the verdict") m.record([file()]);
      expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
    });

    it("stops a warned run on a check that was shown all of the call", async () => {
      const m = await checkedWhile([file()], file().args.length, true);
      m.stop();
      m.record([file()]);
      await m.verdict();
      expect(m.reviewer.takeReady()).toMatchObject({ action: "answer" });
    });

    it("counts a short call it was shown all of", async () => {
      const list: Call = { tool: "todo_write", args: JSON.stringify({ todos: [{ id: "1", text: "First", status: "completed" }] }) };
      const m = await checkedWhile([list], list.args.length);
      m.stop();
      m.record([list]);
      await m.verdict();
      expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
    });

    it.each([
      ["it saw only the first characters of", async () => {
        const m = await checkedWhile([file()], 41);
        m.stop();
        m.record([file()]);
        return m;
      }],
      ["it was shown only a little of", async () => {
        const calls = [file(), { tool: "bash", args: args("", LONG_CALL_CHARS) }];
        const m = await checkedWhile(calls, LONG_CALL_CHARS);
        m.stop();
        m.record(calls);
        return m;
      }],
      ["the reply went on to after it", async () => {
        const old = { tool: "bash", args: args("", LONG_CALL_CHARS) };
        const m = await checkedWhile([old], LONG_CALL_CHARS);
        m.stop();
        m.record([old, file()]);
        return m;
      }],
      ["another reply wrote", async () => {
        const m = await checkedWhile([file("src/one.ts")], LONG_CALL_CHARS);
        m.stop();
        m.reviewer.watchRequest(() => ({ text: "", thinking: "", startedAt: Date.now() }))();
        m.record([file("src/two.ts")]);
        return m;
      }],
    ] as const)("still drops it for a file %s", async (_, run) => {
      const m = await run();
      await m.verdict();
      expect(m.records).toMatchObject([{ verdict: "stuck", action: "none" }]);
      expect(m.reviewer.takeReady()).toBeNull();
    });
  });

  it.each([[true, "ok: «Shared their location.»"], [false, "failed: «Did not share their location.»"]])("gives the reviewer no location result, only whether one was shared (shared: %s)", async (ok, said) => {
    const m = await track(make({}));
    const result = ok ? "Approximate location: Brisbane, Queensland, Australia (city-level)." : "The user chose not to share.\nLocal time: 14:00 (Australia/Brisbane).";
    m.reviewer.recordStep({ calls: [{ tool: "get_location", args: "{}", result, ok, location: ok ? "shared" : "declined" }], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
    await m.reviewer.atStepEnd();
    expect(m.records[0].digest).toContain(`- get_location «{}»\n  ${said}`);
    expect(m.records[0].digest).not.toContain("Brisbane");
  });

  it("shows the reviewer why a location call failed when nobody was asked", async () => {
    const m = await track(make({}));
    const result = 'Unknown tool "get_location". Available tools: see the tool list.';
    m.reviewer.recordStep({ calls: [{ tool: "get_location", args: "{}", result, ok: false }], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
    await m.reviewer.atStepEnd();
    expect(m.records[0].digest).toContain(`- get_location «{}»\n  failed: «${result}»`);
    expect(m.records[0].digest).not.toContain("share their location");
  });

  describe("with a run that goes round one bug and writes a new file every time", () => {
    /** A check asked for after a step, and the step it is late for. */
    async function late(m: Awaited<ReturnType<typeof make>>, path: string) {
      m.step();
      await m.reviewer.atStepEnd();
      const before = ended(m.events).length;
      m.write(path);
      await waitFor("the check", () => ended(m.events).length > before);
    }
    /** Two seconds to decide ("review-brief"): always longer than a step. */
    const going = () => track(make({ slots: 2, task: "review-stuck review-brief: go round" }));

    it("redirects it on the second late verdict in a row, whose check was shown what the first was late for", async () => {
      const m = await going();
      await late(m, "debug1.py");
      expect(m.reviewer.takeReady()).toBeNull();
      await late(m, "debug2.py");
      expect(m.records.at(-1)?.digest).toContain("debug1.py");
      expect(m.reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
      expect(m.records.map((r) => r.action)).toEqual(["none", "steer"]);

      // Told: it starts again, and the next late one is dropped like the first.
      await late(m, "debug3.py");
      expect(m.reviewer.takeReady()).toBeNull();
      // Warned, so this one asks for a stop, on part of its work: a redirect.
      await late(m, "debug4.py");
      expect(m.reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
      expect(m.records.map((r) => r.action)).toEqual(["none", "steer", "none", "steer"]);
    });

    it("keeps the second when the new file comes while it waits, and softens a stop", async () => {
      const m = await track(make({ slots: 2 }));
      const decided = async () => {
        m.step();
        await m.reviewer.atStepEnd();
        await waitFor("the decision", () => m.reviewer.hasDecision());
      };
      await decided();
      expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
      await decided();
      m.write("debug1.py");
      expect(m.reviewer.hasDecision()).toBe(false);
      await decided();
      expect(m.records.at(-1)).toMatchObject({ action: "answer" });
      m.write("debug2.py");
      expect(m.reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
      // Its card and record say what it was told.
      await waitFor("the card to be put right", () => ended(m.events).at(-1)?.action === "steer");
      expect(m.records.at(-1)).toMatchObject({ action: "steer" });
    });

    it("drops the next late one again once a check found it getting on", async () => {
      const m = await going();
      await late(m, "debug1.py");
      expect(m.reviewer.takeReady()).toBeNull();
      m.state.task = "review-brief: an ordinary task";
      await late(m, "debug2.py");
      m.state.task = "review-stuck review-brief: go round";
      await late(m, "debug3.py");
      expect(m.records.map((r) => r.verdict)).toEqual(["stuck", "progressing", "stuck"]);
      expect(m.reviewer.takeReady()).toBeNull();
    });
  });

  it("does not stop a run whose step finished something new while the decision waited for it", async () => {
    const m = await track(make({ slots: 2 }));
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the warning", () => m.reviewer.hasDecision());
    expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });

    // The stop is decided while a step's tools run: nothing new is known yet.
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the stop", () => m.reviewer.hasDecision());
    expect(ended(m.events).at(-1)).toMatchObject({ action: "answer" });
    m.write("src/new.ts");
    expect(m.reviewer.takeReady()).toBeNull();

    // Its record and its card say what the run was told, not what was decided.
    await waitFor("the card to be put right", () => ended(m.events).length === 3);
    expect(ended(m.events)[2].review).toEqual({ ...ended(m.events)[1].review, action: "none" });
    expect(m.records.map((r) => r.action)).toEqual(["steer", "answer", "none"]);
    expect(m.records[2].id).toBe(m.records[1].id);
  });

  it("does not take a warning the run was never given for one", async () => {
    const m = await track(make({ slots: 2 }));
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the warning", () => m.reviewer.hasDecision());
    // Withdrawn while it waited for the step to end, then on again.
    m.state.off = true;
    expect(m.reviewer.hasDecision()).toBe(false);
    m.state.off = false;
    await waitFor("its card to say nothing was done", () => ended(m.events).length === 2);
    expect(ended(m.events)[1]).toMatchObject({ verdict: "stuck", action: "none" });

    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the next check", () => m.reviewer.hasDecision());
    expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });
    expect(m.records.at(-1)?.digest).toContain("- after step 1: stuck — ");
    expect(m.records.at(-1)?.digest).not.toContain(", redirected");
    expect(m.records.at(-1)?.digest).toContain("none redirected it.");
  });

  it("does not count steps from before a warning was given as done after it", async () => {
    const m = await track(make({ slots: 2 }));
    m.write("src/before.ts");
    await m.reviewer.atStepEnd();
    // Decided while a step's tools run, and given to the run once they are done:
    // the same file again is nothing new, so it stands.
    await waitFor("the warning", () => m.reviewer.hasDecision());
    m.write("src/before.ts");
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "steer" });

    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the next check", () => m.reviewer.hasDecision());
    expect(m.records.at(-1)?.digest).toMatch(/- after step 2: stuck, redirected — .+\n {2}Since then, 1 step: no new file changed with its file tools;/);
    expect(m.reviewer.takeReady()).toMatchObject({ action: "answer" });
  });

  it("does not stop a run for want of work it did while a reviewer was being found", async () => {
    const m = await track(
      make({
        slots: 2,
        pick: () => {
          if (finding) m.write("src/new.ts");
          return Promise.resolve(null);
        },
      }),
    );
    let finding = false;
    m.step();
    await m.reviewer.atStepEnd();
    await waitFor("the warning", () => m.reviewer.hasDecision());
    expect(m.reviewer.takeReady()).toMatchObject({ action: "steer" });

    // The digest of this look is already written when the file is.
    finding = true;
    const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "z".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() }));
    await waitFor("the look to decide", () => ended(m.events).length === 2);
    stop();
    expect(m.records.at(-1)?.digest).not.toContain("src/new.ts");
    expect(m.records.at(-1)).toMatchObject({ verdict: "stuck", action: "none" });
    expect(m.reviewer.takeReady()).toBeNull();
  });

  it("forgets a warning once a check finds the run getting on", async () => {
    const m = await track(make({}));
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "steer" });
    m.state.task = "an ordinary task";
    m.step();
    expect(await m.reviewer.atStepEnd()).toBeNull();
    // Called stuck again, and the reviewer asks for a stop: one verdict against
    // the last costs a note, and only the next one the run.
    m.state.task = "review-stuck: go round again";
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "answer" });
  });

  it("keeps a warning through a check that failed", async () => {
    const m = await track(make({}));
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "steer" });
    m.state.task = "review-garbage";
    m.step();
    expect(await m.reviewer.atStepEnd()).toBeNull();
    m.state.task = "review-stuck: go round again";
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "answer" });
  });

  it("counts todo items as they are finished, through a list written anew", async () => {
    const m = await track(make({ todos: [{ id: "9", text: "From before", status: "completed" }, { id: "10", text: "Left", status: "pending" }] }));
    m.todo(2);
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "steer" });
    // A shorter list, with fewer done than the last one had.
    m.todo(1, "other", 2);
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "answer" });
    expect(m.records[1].digest).toContain("Since then, 1 step: no new file changed with its file tools; 1 todo item done.");
    // The same list again, and one an earlier turn finished, are nothing new.
    m.todo(1, "other", 2);
    m.reviewer.recordStep({ calls: [{ tool: "todo_write", args: JSON.stringify({ todos: [{ id: "1", text: "From  before", status: "completed" }] }), result: "ok", ok: true }], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
    await m.reviewer.atStepEnd();
    expect(m.records[2].digest.match(/todo items? done/g)?.length).toBe(1);
  });

  it("keeps a warning in front of the reviewer through any number of failed checks", async () => {
    const m = await track(make({}));
    m.step();
    expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "steer" });
    m.state.task = "review-garbage: no verdict in it";
    for (let i = 0; i < DIGEST_PAST_REVIEWS + 1; i++) {
      m.write(`src/${String(i)}.ts`);
      expect(await m.reviewer.atStepEnd()).toBeNull();
    }
    m.step();
    await m.reviewer.atStepEnd();
    const digest = m.records.at(-1)?.digest ?? "";
    expect(digest).toContain("- after step 1: stuck, redirected — ");
    expect(digest).toContain("Since then, 7 steps: 6 files changed for the first time");
    expect(digest.match(/: the check failed/g)).toHaveLength(DIGEST_PAST_REVIEWS - 1);
  });

  it("tells the reviewer of the shell commands and sub-agents a warned run used", async () => {
    const m = await track(make({}));
    m.step();
    await m.reviewer.atStepEnd();
    // However each ended: a command can write a file and then fail its test.
    const call = (tool: string, ok = true) => ({ tool, args: "{}", result: "ok", ok });
    m.reviewer.recordStep({ calls: [call("bash", false), call("subagent"), call("subagent", false)], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
    await m.reviewer.atStepEnd();
    expect(m.records[1].digest).toContain("it also ran 1 shell command and 2 sub-agents, and what those changed is not known here.");
  });

  it("does not count a command that was never let run as work", async () => {
    const m = await track(make({}));
    m.step();
    await m.reviewer.atStepEnd();
    const denied = { tool: "bash", args: "{}", result: "User denied this tool call.", ok: false, notStarted: true };
    m.reviewer.recordStep({ calls: [denied, { ...denied, tool: "subagent" }], toolMs: 1, thinkingChars: 0, completionTokens: 1 }, { text: "", thinking: "", contextTokens: 1_000 });
    await m.reviewer.atStepEnd();
    expect(m.records[1].digest).toContain("no todo item done.");
    expect(m.records[1].digest).not.toContain("it also ran");
  });

  it("starts from an earlier turn's todo list only while it has work left in it", async () => {
    const list = (last: "completed" | "pending"): Todo[] => [
      { id: "1", text: "Earlier work", status: "completed" },
      { id: "2", text: "The rest of it", status: last },
    ];
    const going = await track(make({ task: "carry on", todos: list("pending") }));
    going.step();
    await going.reviewer.atStepEnd();
    expect(going.records[0].digest).toContain("a todo list left from an earlier message, which may have nothing to do with this task, 1 of 2 done:");
    __resetSchedulerForTest();
    // All of it done: it says nothing about what was asked since, and a real
    // reviewer shown it called runs finished that had just begun.
    const over = await track(make({ task: "a new question", todos: list("completed") }));
    over.step();
    await over.reviewer.atStepEnd();
    expect(over.records[0].digest).not.toContain("todo list");
    // One this run finishes itself is its own, and stays.
    over.todo(3);
    await over.reviewer.atStepEnd();
    expect(over.records[1].digest).toContain("its todo list, 3 of 3 done:");
  });

  it("keeps the whole run's files and todo list for the reviewer, long after the steps are out of sight", async () => {
    const m = await track(make({ everySteps: 16, task: "an ordinary task" }));
    m.write("src/schema.ts");
    m.write("src/failed.ts", false);
    m.todo(1);
    m.write("src/schema.ts");
    for (let i = 0; i < 12; i++) m.step();
    await m.reviewer.atStepEnd();
    const { digest } = m.records[0];
    // The last ten steps show none of it.
    expect(digest).not.toContain("- fs_edit");
    expect(digest).toContain("its todo list, 1 of 3 done:");
    expect(digest).toContain("files changed with its file tools, 1 (");
    expect(digest).toContain("- «src/schema.ts» (2 times, steps 1 to 4)");
    expect(digest).toContain("16 steps done, about 16 tokens written");
  });

  it("holds a run nobody is watching to its working time, whatever its user's setting", async () => {
    const { reviewer, state, events, usage, records, step } = await track(
      make({ unattended: true, subagent: true, enabled: false, limitMs: 4 * HOURS, everySteps: 500, task: "an ordinary task" }),
    );
    state.worked = 4 * HOURS - 1;
    step();
    expect(await reviewer.atStepEnd()).toBeNull();
    state.worked = 4 * HOURS;
    step();
    const over = await reviewer.atStepEnd();
    expect(over).toMatchObject({ verdict: null, action: "answer", forced: true });
    expect(over?.reason).toBe("This sub-agent has been working for 4.0 h, the most a run nobody is watching gets.");
    // Said once, and not by a review: nothing was sent to a model.
    step();
    expect(await reviewer.atStepEnd()).toBeNull();
    expect(usage).toEqual([]);
    // It is recorded and carded like a review all the same, so the thread
    // says why the run ended: an end with no start, and no model or digest.
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ mode: null, trigger: "limit", step: 2, workedMs: 4 * HOURS, lamport: 100, forced: true, action: "answer", digest: "", result: null });
    expect(events).toEqual([
      { kind: "run.review.end", verdict: null, reason: over?.reason, action: "answer", review: reviewCard("stream-1", records[0]) },
    ]);
    expect(events[0].review).toMatchObject({ trigger: "limit", forced: true, mode: null });
  });

  it("ends a check the run is paused for when its working time is used up, and has it answer", async () => {
    const { reviewer, state, events, records, step } = await track(
      make({ unattended: true, subagent: true, limitMs: 400, task: "review-slow: wait" }),
    );
    state.realTime = Date.now();
    step();
    const told = await reviewer.atStepEnd();
    expect(Date.now() - state.realTime).toBeLessThan(5_000);
    expect(told).toMatchObject({ verdict: null, action: "answer", forced: true });
    // The check said nothing, so only the limit has a record; its card takes
    // the place of the one still under way.
    expect(records.map((r) => r.trigger)).toEqual(["limit"]);
    expect(events.map((e) => e.kind)).toEqual(["run.review.start", "run.review.end"]);
  });

  it("lets the limit have the last word over a verdict that took the last of the time", async () => {
    const { reviewer, state, records, step } = await track(
      make({ unattended: true, subagent: true, limitMs: 1_000, onStart: () => { state.worked = 1_000; } }),
    );
    step();
    expect(await reviewer.atStepEnd()).toMatchObject({ action: "answer", forced: true });
    await waitFor("the verdict to be taken back", () => records.some((r) => r.verdict === "stuck" && r.action === "none"));
  });

  describe("with a reply that has no end", () => {
    const LONG = "round and round ".repeat(100);
    /** One request, until the reviewer cuts it: what the run is then told. */
    const cut = async (reviewer: ProgressReviewer, reply: { text?: string; thinking?: string; calls?: { tool: string; text: string }[] }) => {
      const interrupt = vi.fn();
      reviewer.interrupt = interrupt;
      const stop = reviewer.watchRequest(() => ({ text: "", thinking: "", startedAt: Date.now(), ...reply }));
      await waitFor("the reply to be cut", () => interrupt.mock.calls.length > 0);
      stop();
      return reviewer.takeReady();
    };
    beforeEach(() => {
      process.env.UNATTENDED_REPLY_CHARS = "1000";
    });
    afterEach(() => {
      delete process.env.UNATTENDED_REPLY_CHARS;
    });

    it("has four hundred thousand characters for one, unless the operator says otherwise", () => {
      expect(unattendedReplyChars()).toBe(1_000);
      for (const bad of ["", "0", "-5", "lots"]) {
        process.env.UNATTENDED_REPLY_CHARS = bad;
        expect(unattendedReplyChars()).toBe(400_000);
      }
    });

    it.each([
      ["its answer, which no check may touch", { text: LONG }],
      ["its thinking", { thinking: LONG }],
      ["several calls", { calls: [{ tool: "fs_write", text: LONG.slice(0, 600) }, { tool: "fs_write", text: LONG.slice(0, 600) }] }],
    ])("cuts %s with no slot to spare, and sends it another way first", async (_, reply) => {
      const { reviewer, records, events, usage } = await track(make({ unattended: true, subagent: true, everySteps: 500 }));
      expect(await cut(reviewer, reply)).toMatchObject({ verdict: "stuck", action: "steer" });
      // Shown as a check that found it stuck, which asked no model.
      expect(records).toMatchObject([{ mode: null, trigger: "in-reply", verdict: "stuck", action: "steer", forced: false, model: null, result: null }]);
      expect(records[0].reason).toBe("One reply ran to 1,000 characters without coming to an end, the most one gets in a run nobody is watching.");
      expect(events.map((e) => e.kind)).toEqual(["run.review.end"]);
      expect(events[0].review).not.toHaveProperty("forced");
      expect(usage).toEqual([]);
    });

    it("gives the run a whole cadence to act on that before it is checked", async () => {
      const m = await track(make({ slots: 2, unattended: true, everyMs: 30 * 60_000, everySteps: 20 }));
      // The last check was over half an hour of work ago, and the reply that is
      // cut alone is more than enough work to make one due.
      m.state.worked = 33 * 60_000;
      expect((await cut(m.reviewer, { text: LONG.repeat(20) }))?.action).toBe("steer");
      const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "another way", startedAt: Date.now() }));
      await new Promise((r) => setTimeout(r, 500));
      stop();
      m.step();
      expect(await m.reviewer.atStepEnd()).toBeNull();
      expect(m.records.map((r) => r.model)).toEqual([null]);
      // And then it is, as ever.
      m.state.worked = 70 * 60_000;
      for (let i = 0; i < 9; i++) m.step();
      await m.reviewer.atStepEnd();
      await waitFor("the next check", () => m.records.length === 2);
    });

    it.each([["with a slot to spare", 2], ["with none", 1]])("is checked all the same when it does that again and again, a step in between: %s", async (_, slots) => {
      const m = await track(make({ slots, unattended: true, everyMs: 30 * 60_000, everySteps: 25 }));
      // Half an hour of work a reply, and one small step after each.
      const round = async () => {
        m.state.worked += 33 * 60_000;
        expect((await cut(m.reviewer, { text: LONG.repeat(20) }))?.action).toBe("steer");
        m.step();
        const said = await m.reviewer.atStepEnd();
        return said;
      };
      expect(await round()).toBeNull();
      expect(m.records.map((r) => r.model)).toEqual([null]);
      // The mock asks for a stop, and it was warned.
      const said = await round();
      await waitFor("a check by a model", () => m.records.some((r) => r.model === MODEL));
      expect(m.records.find((r) => r.model === MODEL)?.digest).toContain("2 redirected it");
      if (slots === 1) expect(said).toMatchObject({ action: "answer" });
      else {
        await waitFor("its decision", () => m.reviewer.hasDecision());
        expect(m.reviewer.takeReady()).toMatchObject({ action: "answer" });
      }
    });

    it("has a whole cadence again for the first one cut after a check", async () => {
      const m = await track(make({ slots: 2, unattended: true, everyMs: 30 * 60_000, everySteps: 25, task: "an ordinary task" }));
      const round = async () => {
        m.state.worked += 33 * 60_000;
        expect((await cut(m.reviewer, { text: LONG.repeat(20) }))?.action).toBe("steer");
        m.step();
        expect(await m.reviewer.atStepEnd()).toBeNull();
      };
      const byModel = () => ended(m.events).filter((r) => r.verdict === "progressing").length;
      await round();
      await round();
      await waitFor("the check of the second", () => byModel() === 1);
      await round();
      await new Promise((r) => setTimeout(r, 300));
      expect(byModel()).toBe(1);
      await round();
      await waitFor("the check of the fourth", () => byModel() === 2);
    });

    it("does not have a reply that has only begun checked for the one cut before it", async () => {
      const m = await track(make({ slots: 2, unattended: true, everyMs: 30 * 60_000, everySteps: 25 }));
      m.state.worked = 33 * 60_000;
      await cut(m.reviewer, { text: LONG.repeat(20) });
      m.step();
      await m.reviewer.atStepEnd();
      m.state.worked = 66 * 60_000;
      await cut(m.reviewer, { text: LONG.repeat(20) });
      const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "another way", startedAt: Date.now() }));
      await new Promise((r) => setTimeout(r, 500));
      stop();
      expect(m.records.map((r) => r.model)).toEqual([null, null]);
    });

    describe("while a check is under way beside it", () => {
      const underWay = async (over: Parameters<typeof make>[0] = {}) => {
        const m = await track(make({ slots: 2, unattended: true, task: "review-slow: go round", ...over }));
        m.step();
        await m.reviewer.atStepEnd();
        await waitFor("the check to start", () => m.events.length === 1);
        return m;
      };
      it("ends that check's card when the run is told to answer, and keeps a record of it", async () => {
        const m = await underWay();
        m.reviewer.toldToAnswer();
        expect(ended(m.events)).toMatchObject([{ verdict: null, action: "none", review: { id: m.events[0].review.id } }]);
        expect(m.records).toMatchObject([{ id: m.events[0].review.id, verdict: null, action: "none", model: MODEL, reason: "The run was told to answer before this check had a verdict." }]);
        expect(m.records[0].digest).toContain("review-slow");
        // And nothing more when the request it left behind ends.
        await new Promise((r) => setTimeout(r, 200));
        expect(m.events).toHaveLength(2);
      });
      it("ends it with its own verdict when that was only being written down", async () => {
        let written = (): void => undefined;
        const m = await underWay({ task: "review-stuck: go round", save: () => new Promise<void>((r) => { written = r; }) });
        await waitFor("its record", () => m.records.length === 1);
        m.reviewer.toldToAnswer();
        written();
        await new Promise((r) => setTimeout(r, 100));
        expect(m.records).toHaveLength(1);
        expect(ended(m.events)).toMatchObject([{ verdict: "stuck" }]);
      });
      it("leaves it to the limit's card when that is what ended the run", async () => {
        const m = await underWay({ limitMs: HOURS });
        m.state.worked = 2 * HOURS;
        expect(await m.reviewer.atStepEnd()).toMatchObject({ action: "answer", verdict: null });
        m.reviewer.toldToAnswer();
        expect(ended(m.events)).toMatchObject([{ review: { trigger: "limit" } }]);
      });
    });

    it("still says why it cut one when checks were switched off meanwhile", async () => {
      const { reviewer, state } = await track(make({ unattended: true, enabled: false, everySteps: 500 }));
      state.off = true;
      // Nothing to say would leave the run a cut reply and no reason for it.
      expect(await cut(reviewer, { text: LONG })).toMatchObject({ verdict: "stuck", action: "steer" });
    });

    it("has the run answer when the very next reply does it again", async () => {
      const { reviewer } = await track(make({ unattended: true, everySteps: 500 }));
      expect((await cut(reviewer, { text: LONG }))?.action).toBe("steer");
      expect((await cut(reviewer, { text: LONG }))?.action).toBe("answer");
    });

    it("only sends it another way again when it finished a step in between, and tells the next check", async () => {
      const m = await track(make({ unattended: true, everySteps: 2, task: "an ordinary task" }));
      expect((await cut(m.reviewer, { text: LONG }))?.action).toBe("steer");
      m.step();
      expect((await cut(m.reviewer, { text: LONG }))?.action).toBe("steer");
      m.step();
      await m.reviewer.atStepEnd();
      const { digest } = m.records.at(-1) ?? { digest: "" };
      expect(digest).toContain("- after step 0: stuck, redirected — «One reply ran to 1,000 characters");
      expect(digest).toContain("Of the earlier checks listed above, 2 redirected it.");
    });

    it.each([
      ["a shorter reply", true, LONG.slice(0, 999)],
      ["any reply of a run a person started", false, LONG],
    ])("leaves %s alone", async (_, unattended, text) => {
      const { reviewer, records } = await track(make({ unattended, everySteps: 500 }));
      const interrupt = vi.fn();
      reviewer.interrupt = interrupt;
      const stop = reviewer.watchRequest(() => ({ text, thinking: "", startedAt: Date.now() }));
      await new Promise((r) => setTimeout(r, 400));
      stop();
      expect(interrupt).not.toHaveBeenCalled();
      expect(records).toEqual([]);
    });
  });

  it("gives a run a person started no ceiling", async () => {
    const { reviewer, state, step } = await track(make({ everySteps: 2, task: "an ordinary task" }));
    state.worked = 100 * HOURS;
    step();
    // Due on time, so it is reviewed (progressing), but never cut off.
    expect(await reviewer.atStepEnd()).toBeNull();
  });

  it("reviews a run nobody is watching even when its user turned reviews off, and warns it first", async () => {
    const { reviewer, step } = await track(make({ unattended: true, subagent: true, enabled: false }));
    step();
    expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
    step();
    expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "answer" });
  });

  it("does not review a watched run whose user turned reviews off", async () => {
    const { reviewer, events, step } = await track(make({ enabled: false }));
    step();
    expect(await reviewer.atStepEnd()).toBeNull();
    expect(events).toEqual([]);
  });

  it("cuts a reply short at the ceiling, with no slot to spare and the switch off", async () => {
    const { reviewer, state } = await track(make({ unattended: true, limitMs: 300, enabled: false, everySteps: 500 }));
    state.realTime = Date.now();
    state.off = true;
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const stop = reviewer.watchRequest(() => ({ text: "", thinking: "still going", startedAt: Date.now() }));
    await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
    stop();
    // The ceiling is not a review's opinion: the switch does not withdraw it.
    expect(reviewer.hasDecision()).toBe(true);
    expect(reviewer.takeReady()).toMatchObject({ action: "answer", forced: true });
  });

  it("reviews a reply that outlasts the time cadence, beside it, and cuts it short on the verdict", async () => {
    const { reviewer, state, events, step } = await track(make({ slots: 2, everyMs: 300, everySteps: 4 }));
    step();
    step();
    state.realTime = Date.now();
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const stop = reviewer.watchRequest(() => ({ text: "", thinking: "round and round", startedAt: Date.now() }));
    await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
    stop();
    expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
    expect(ended(events)).toMatchObject([{ verdict: "stuck", action: "steer" }]);
    expect(reviewer.takeReady()).toMatchObject({ action: "steer" });
  });

  it("reviews a reply each time it has written a lot without acting, however little time has passed", async () => {
    // Eight hours between reviews on the clock: only the reply's size is due.
    const { reviewer, events } = await track(make({ slots: 2, everySteps: 500, task: "an ordinary task" }));
    const reply = { text: "", thinking: "x".repeat(REPLY_REVIEW_CHARS - 1), startedAt: Date.now() };
    const stop = reviewer.watchRequest(() => reply);
    await new Promise((r) => setTimeout(r, 400));
    // Just short of it: left alone.
    expect(events).toEqual([]);

    reply.thinking += "x";
    await waitFor("the review of the reply", () => ended(events).length === 1);
    expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
    // Looked at then: not again for writing a little more...
    reply.thinking += "x".repeat(REPLY_REVIEW_CHARS - 1);
    await new Promise((r) => setTimeout(r, 400));
    expect(ended(events)).toHaveLength(1);
    // ...but again once it has written as much again.
    reply.thinking += "x";
    await waitFor("the second review of the reply", () => ended(events).length === 2);
    stop();
  });

  it("cuts a reply that is going round short on the verdict of a look at it", async () => {
    const { reviewer, events } = await track(make({ slots: 2, everySteps: 500 }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const stop = reviewer.watchRequest(() => ({ text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() }));
    await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
    stop();
    expect(ended(events)).toMatchObject([{ verdict: "stuck", action: "steer" }]);
  });

  it("does not review a reply that has started writing its answer, on the clock or by size", async () => {
    // A slot to spare and both cadences due: only the words hold it back.
    const { reviewer, state, events } = await track(make({ slots: 2, everyMs: 200, everySteps: 500 }));
    state.realTime = Date.now();
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const reply = { text: "Section 1. The design", thinking: "y".repeat(REPLY_REVIEW_CHARS * 2), startedAt: Date.now() };
    const stop = reviewer.watchRequest(() => reply);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(events).toEqual([]);
    expect(interrupt).not.toHaveBeenCalled();
    // The same reply with nothing but blank space written is still only
    // thinking, and is reviewed.
    reply.text = " \n";
    await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
    stop();
    expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
  });

  it("reviews a reply that wrote a line and has been writing a tool call since, by how much it has written", async () => {
    const { reviewer, events, records } = await track(make({ slots: 2, everySteps: 500 }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const words = "Let me write it.";
    const call = { tool: "fs_write", text: "x".repeat(REPLY_REVIEW_CHARS - 1) };
    const stop = reviewer.watchRequest(() => ({ text: words, thinking: "", calls: [call], startedAt: Date.now() }));
    await new Promise((r) => setTimeout(r, 500));
    // Words before a call and a long file are both ordinary: not yet.
    expect(events).toEqual([]);
    call.text += "x";
    await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
    stop();
    expect(records[0]).toMatchObject({ trigger: "in-reply", verdict: "stuck", action: "steer" });
    expect(records[0].digest).toContain("### The call it is writing: fs_write");
  });

  it("counts every call of a reply towards its size, and none of its words", async () => {
    const { reviewer, events } = await track(make({ slots: 2, everySteps: 500 }));
    const part = { tool: "fs_write", text: "z".repeat(REPLY_REVIEW_CHARS / 3) };
    let calls = [part, part];
    // Two thirds of the size in calls, and words that would make up the rest.
    const stop = reviewer.watchRequest(() => ({ text: "x".repeat(900), thinking: "y".repeat(REPLY_REVIEW_CHARS / 3 - 100), calls, startedAt: Date.now() }));
    await new Promise((r) => setTimeout(r, 400));
    expect(events).toEqual([]);
    calls = [part, part, part];
    await waitFor("the review", () => ended(events).length === 1);
    stop();
  });

  it("does not throw away a call on the word of a check that never saw it, and checks the call itself", async () => {
    const { reviewer, events, records, step } = await track(make({ slots: 2 }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const reply = { text: "Let me write it.", calls: [] as { tool: string; text: string }[] };
    const stop = reviewer.watchRequest(() => ({ ...reply, thinking: "", startedAt: Date.now() }));
    // On what the run did before this reply: nothing in it of the file.
    step();
    await reviewer.atStepEnd();
    await waitFor("the first decision", () => ended(events).length === 1);
    expect(reviewer.hasDecision()).toBe(true);
    reply.calls = [{ tool: "fs_write", text: "z".repeat(REPLY_REVIEW_CHARS - 1) }];
    await new Promise((r) => setTimeout(r, 400));
    expect(interrupt).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);

    // As long as any reply may grow unlooked at: a check of its own, which is
    // not told that the run heard the first.
    reply.calls = [{ tool: "fs_write", text: "z".repeat(REPLY_REVIEW_CHARS) }];
    await waitFor("the reply to be cut", () => interrupt.mock.calls.length > 0);
    stop();
    const second = records.find((r) => r.trigger === "in-reply");
    expect(second?.digest).toContain("### The call it is writing: fs_write");
    expect(second?.digest).toContain("- after step 1: stuck — ");
    expect(second?.digest).not.toContain(", redirected");
    expect(second?.digest).toContain("none redirected it.");
    // The first was never given, and says so; the second is what the run hears.
    await waitFor("the first to be withdrawn", () => records.some((r) => r.id === records[0].id && r.action === "none"));
    expect(reviewer.takeReady()).toMatchObject({ action: "steer" });
  });

  it("does not take one reply's call for another's", async () => {
    // Two seconds to decide ("review-brief"): the reply it looked at is over.
    const { reviewer, records, events } = await track(make({ slots: 2, everySteps: 500, task: "review-stuck review-brief: go round" }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const writing = (chars: number) => () => ({ text: "", thinking: "", calls: [{ tool: "fs_write", text: "z".repeat(chars) }], startedAt: Date.now() });
    const first = reviewer.watchRequest(writing(REPLY_REVIEW_CHARS));
    await waitFor("the look", () => events.length === 1);
    first();
    const second = reviewer.watchRequest(writing(5_000));
    await waitFor("the decision", () => records.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    second();
    expect(interrupt).not.toHaveBeenCalled();
    expect(reviewer.hasDecision()).toBe(true);
  });

  it("does not take the first of a reply's calls for the ones after it", async () => {
    // Two seconds to decide ("review-brief"): time for a second call to begin.
    const { reviewer, records, events } = await track(make({ slots: 2, everySteps: 500, task: "review-stuck review-brief: go round" }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const calls = [{ tool: "bash", text: "z".repeat(LONG_CALL_CHARS - 1) }];
    const thinking = "y".repeat(REPLY_REVIEW_CHARS);
    const stop = reviewer.watchRequest(() => ({ text: "", thinking, calls, startedAt: Date.now() }));
    await waitFor("the look", () => events.length === 1);
    calls.push({ tool: "fs_write", text: "z".repeat(6_000) });
    await waitFor("the decision", () => ended(events).length === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(records[0].digest).not.toContain("fs_write");
    expect(interrupt).not.toHaveBeenCalled();
    expect(reviewer.hasDecision()).toBe(true);
    // The later call is still due a check of its own, which may cut it.
    calls[1].text = "z".repeat(REPLY_REVIEW_CHARS);
    await waitFor("the reply to be cut", () => interrupt.mock.calls.length > 0);
    stop();
    expect(records.some((r) => r.id !== records[0].id && r.digest.includes("### The call it is writing: fs_write"))).toBe(true);
  });

  it("does not throw away a finished file on the word of a check that was shown only a little of it", async () => {
    const { reviewer, records, events } = await track(make({ slots: 2, everySteps: 500 }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const calls = [
      { tool: "fs_write", text: "w".repeat(REPLY_REVIEW_CHARS - LONG_CALL_CHARS) },
      { tool: "bash", text: "z".repeat(LONG_CALL_CHARS) },
    ];
    const stop = reviewer.watchRequest(() => ({ text: "", thinking: "", calls, startedAt: Date.now() }));
    await waitFor("the decision", () => ended(events).length === 1);
    await new Promise((r) => setTimeout(r, 400));
    stop();
    expect(records[0].digest).toContain(`- fs_write, ${String(REPLY_REVIEW_CHARS - LONG_CALL_CHARS)} characters: «www`);
    expect(records[0].digest).not.toContain("w".repeat(300));
    expect(interrupt).not.toHaveBeenCalled();
    // It waits for the reply to end, and the run is told then.
    expect(reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
  });

  describe("with a reply that goes round where no check sees all of it", () => {
    interface Call { tool: string; text: string }
    /** A reply writing `calls`, which the test adds to as it goes. */
    async function going(calls: Call[], task = "review-stuck: go round", thinking = "") {
      const m = await track(make({ slots: 2, everySteps: 500, task }));
      const interrupt = vi.fn();
      m.reviewer.interrupt = interrupt;
      const stop = m.reviewer.watchRequest(() => ({ text: "", thinking, calls, startedAt: Date.now() }));
      /** Waits for the `n`th check, and long enough to see whether it cut. */
      const checked = async (n: number): Promise<boolean> => {
        // One that is taken back ends twice.
        await waitFor(`check ${String(n)}`, () => new Set(ended(m.events).map((e) => e.review.id)).size >= n);
        await new Promise((r) => setTimeout(r, 300));
        return interrupt.mock.calls.length > 0;
      };
      return { ...m, interrupt, stop, checked };
    }
    const file = (chars: number): Call => ({ tool: "fs_write", text: "w".repeat(chars) });

    it("cuts a call that goes round after a finished file, on the second check to say so", async () => {
      const calls = [file(5_000), { tool: "bash", text: "z".repeat(REPLY_REVIEW_CHARS - 5_000) }];
      const { reviewer, records, stop, checked } = await going(calls);
      expect(await checked(1)).toBe(false);
      expect(reviewer.hasDecision()).toBe(true);
      // Not again for writing a little more.
      calls[1].text = "z".repeat(REPLY_REVIEW_CHARS * 2 - 5_001);
      expect(await checked(1)).toBe(false);
      calls[1].text += "z";
      expect(await checked(2)).toBe(true);
      stop();
      expect(records.filter((r) => r.trigger === "in-reply" && r.action === "steer")).toHaveLength(2);
      // Told once, by the second: the first was never given.
      expect(records.at(-1)).toMatchObject({ id: records[0].id, action: "none" });
      expect(reviewer.takeReady()).toMatchObject({ action: "steer" });
    });

    it("cuts one that writes the same file over and over, each as long as the last", async () => {
      const calls = Array.from({ length: 5 }, () => file(5_000));
      const { stop, checked } = await going(calls);
      expect(await checked(1)).toBe(false);
      calls.push(...Array.from({ length: 5 }, () => file(5_000)));
      expect(await checked(2)).toBe(true);
      stop();
    });

    it("cuts one that begins short calls faster than they can be checked", async () => {
      // Two seconds to decide ("review-brief"), and more calls by then.
      const calls = Array.from({ length: 24 }, () => file(1_000));
      const { events, stop, checked } = await going(calls, "review-stuck review-brief: go round");
      const starts = (n: number) => () => events.filter((e) => e.kind === "run.review.start").length === n;
      await waitFor("the first look", starts(1));
      calls.push(file(1_000));
      expect(await checked(1)).toBe(false);
      calls.push(...Array.from({ length: 23 }, () => file(1_000)));
      await waitFor("the second look", starts(2));
      calls.push(file(1_000));
      expect(await checked(2)).toBe(true);
      stop();
    });

    it("starts again when a check finds the reply getting on", async () => {
      const calls = [file(5_000), file(REPLY_REVIEW_CHARS - 5_000)];
      const { reviewer, state, stop, checked } = await going(calls);
      expect(await checked(1)).toBe(false);
      state.task = "an ordinary task";
      calls[1] = file(REPLY_REVIEW_CHARS * 2 - 5_000);
      expect(await checked(2)).toBe(false);
      expect(reviewer.hasDecision()).toBe(false);
      state.task = "review-stuck: go round";
      calls[1] = file(REPLY_REVIEW_CHARS * 3 - 5_000);
      expect(await checked(3)).toBe(false);
      calls[1] = file(REPLY_REVIEW_CHARS * 4 - 5_000);
      expect(await checked(4)).toBe(true);
      stop();
    });

    it("does not count a check that saw the reply only think", async () => {
      // Two seconds to decide ("review-brief"): time to write a whole file.
      const calls: Call[] = [];
      const { reviewer, events, stop, checked } = await going(calls, "review-stuck review-brief: go round", "y".repeat(REPLY_REVIEW_CHARS));
      await waitFor("the first look", () => events.length === 1);
      calls.push(file(REPLY_REVIEW_CHARS - LONG_CALL_CHARS));
      expect(await checked(1)).toBe(false);
      // The first to be told of the file, and shown only a little of it.
      calls.push({ tool: "bash", text: "z".repeat(LONG_CALL_CHARS) });
      expect(await checked(2)).toBe(false);
      expect(reviewer.hasDecision()).toBe(true);
      calls[1].text = "z".repeat(LONG_CALL_CHARS + REPLY_REVIEW_CHARS);
      expect(await checked(3)).toBe(true);
      stop();
    });

    it("does not count a check of the reply before", async () => {
      // Two seconds to decide ("review-brief"): it lands in the next reply.
      const { reviewer, events, stop, checked } = await going([file(REPLY_REVIEW_CHARS)], "review-stuck review-brief: go round");
      await waitFor("the first look", () => events.length === 1);
      stop();
      const calls = [file(5_000), file(REPLY_REVIEW_CHARS - 5_001)];
      const over = reviewer.watchRequest(() => ({ text: "", thinking: "", calls, startedAt: Date.now() }));
      expect(await checked(1)).toBe(false);
      calls[1] = file(REPLY_REVIEW_CHARS - 5_000);
      expect(await checked(2)).toBe(false);
      calls[1] = file(REPLY_REVIEW_CHARS * 2 - 5_000);
      expect(await checked(3)).toBe(true);
      over();
    });

    it("does not count a check of what the run did before the reply", async () => {
      const calls: Call[] = [];
      const { reviewer, events, interrupt, step, stop, checked } = await going(calls);
      for (let i = 0; i < 500; i++) step();
      await reviewer.atStepEnd();
      await waitFor("the first decision", () => ended(events).length === 1);
      interrupt.mockClear();
      calls.push(file(5_000), file(REPLY_REVIEW_CHARS - 5_000));
      expect(await checked(2)).toBe(false);
      calls[1] = file(REPLY_REVIEW_CHARS * 2 - 5_000);
      expect(await checked(3)).toBe(true);
      stop();
    });
  });

  describe("with a check that saw only the start of a call", () => {
    /** A look that comes due on time, `chars` into a call; two seconds to decide ("review-brief"). */
    async function look(chars: number) {
      const m = await track(make({ slots: 2, everyMs: 300, everySteps: 500, task: "review-stuck review-brief: go round" }));
      const interrupt = vi.fn();
      m.reviewer.interrupt = interrupt;
      const call = { tool: "fs_write", text: "z".repeat(chars) };
      // Work for the time cadence to look at.
      for (let i = 0; i < TIME_REVIEW_STEPS; i++) m.step();
      m.state.realTime = Date.now();
      const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "", calls: [call], startedAt: Date.now() }));
      await waitFor("the look", () => m.events.length === 1);
      // No other comes due on time: only by how much is written.
      m.state.realTime = null;
      return { ...m, interrupt, call, stop };
    }

    it("does not throw away the rest of it, and checks the call again once it is long", async () => {
      const { reviewer, records, events, interrupt, call, stop } = await look(41);
      call.text = "z".repeat(REPLY_REVIEW_CHARS - 1);
      await waitFor("the decision", () => ended(events).length === 1);
      await new Promise((r) => setTimeout(r, 400));
      expect(records).toMatchObject([{ trigger: "time", verdict: "stuck", action: "steer" }]);
      expect(interrupt).not.toHaveBeenCalled();
      expect(reviewer.hasDecision()).toBe(true);
      call.text = "z".repeat(REPLY_REVIEW_CHARS + 41);
      await waitFor("the reply to be cut", () => interrupt.mock.calls.length > 0);
      stop();
      expect(ended(events).filter((e) => e.review.trigger === "in-reply")).toHaveLength(1);
    });

    it("cuts one it had enough of, however much longer it has got since", async () => {
      const { interrupt, call, stop } = await look(LONG_CALL_CHARS);
      call.text = "z".repeat(REPLY_REVIEW_CHARS - 1);
      await waitFor("the reply to be cut", () => interrupt.mock.calls.length > 0);
      stop();
    });

    it("cuts a short one that has not grown since: the model stalled there", async () => {
      const { interrupt, stop } = await look(41);
      await waitFor("the reply to be cut", () => interrupt.mock.calls.length > 0);
      stop();
    });
  });

  describe("with a decision waiting while a call it never saw is checked", () => {
    /** A redirect waits, and a second check, of `task`, has begun. */
    async function second(task: string, save?: (record: ReviewRecord) => Promise<void> | void) {
      const m = await track(make({ slots: 2, save }));
      const interrupt = vi.fn();
      m.reviewer.interrupt = interrupt;
      m.step();
      await m.reviewer.atStepEnd();
      await waitFor("the first decision", () => m.reviewer.hasDecision());
      // It landed between two replies, where there is nothing to spare.
      interrupt.mockClear();
      m.state.task = task;
      const stop = m.reviewer.watchRequest(() => ({ text: "", thinking: "", calls: [{ tool: "bash", text: "z".repeat(REPLY_REVIEW_CHARS) }], startedAt: Date.now() }));
      await waitFor("the second check", () => m.events.filter((e) => e.kind === "run.review.start").length === 2);
      /** The next reply: only thinking, so anything may cut it. */
      const next = () => {
        stop();
        return m.reviewer.watchRequest(() => ({ text: "", thinking: "hm", startedAt: Date.now() }));
      };
      return { ...m, interrupt, next };
    }

    it("does not redirect or stop a run on a check of what it did before it was told", async () => {
      const { reviewer, records, events, interrupt, step, next } = await second("review-stuck review-brief: go round");
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ action: "steer" });
      const stop = next();
      await waitFor("the second to land", () => ended(events).length === 2);
      await new Promise((r) => setTimeout(r, 300));
      stop();
      expect(interrupt).not.toHaveBeenCalled();
      expect(reviewer.hasDecision()).toBe(false);
      expect(records).toMatchObject([{ action: "steer" }, { verdict: "stuck", action: "none" }]);
    });

    it("keeps the warning when that check finds it getting on", async () => {
      const { reviewer, state, events, step } = await second("review-brief: an ordinary task");
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ action: "steer" });
      await waitFor("the second to land", () => ended(events).length === 2);
      state.task = "review-stuck: go round again";
      step();
      await reviewer.atStepEnd();
      await waitFor("the third", () => reviewer.hasDecision());
      expect(reviewer.takeReady()).toMatchObject({ action: "answer" });
    });

    it("withdraws a second decision when the first is given while its record is written", async () => {
      let written = (): void => undefined;
      const { reviewer, records, interrupt, step, next } = await second("review-stuck: go round", (record) =>
        record.trigger === "in-reply" && record.action !== "none" ? new Promise((r) => (written = r)) : undefined,
      );
      await waitFor("the second's record", () => records.length === 2);
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ action: "steer" });
      const stop = next();
      written();
      await waitFor("it to be withdrawn", () => records.length === 3);
      await new Promise((r) => setTimeout(r, 300));
      stop();
      expect(interrupt).not.toHaveBeenCalled();
      expect(reviewer.hasDecision()).toBe(false);
      expect(records[2]).toMatchObject({ id: records[1].id, action: "none" });
    });

    it("tells the next reviewer what a warned run did, though a check failed before it was told", async () => {
      const { reviewer, records, events, state, step, write } = await second("review-garbage");
      await waitFor("the second to land", () => ended(events).length === 2);
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ action: "steer" });
      state.task = "review-stuck: go round again";
      write("new.ts");
      await reviewer.atStepEnd();
      await waitFor("the third", () => records.length === 3);
      expect(records[2].digest).toMatch(/- after step 1: the check failed.*\n(?:.*\n)*- after step 2: stuck, redirected — .+\n {2}Since then, 1 step: 1 file changed for the first time/);
      expect(records[2].digest).not.toContain("-1 step");
    });

    it("tells the next reviewer what a warned run did, and not that a check overtaken by the warning came after it", async () => {
      const { reviewer, records, events, state, step, write } = await second("review-stuck review-brief: go round");
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ action: "steer" });
      await waitFor("the second to land", () => ended(events).length === 2);
      state.task = "review-stuck: go round again";
      write("new.ts");
      await reviewer.atStepEnd();
      await waitFor("the third", () => records.length === 3);
      expect(records[2].digest).toMatch(/- after step 2: stuck, redirected — .+\n {2}Since then, 1 step: 1 file changed for the first time/);
    });

    it("keeps the first when the second gives no verdict", async () => {
      const { reviewer, records, events } = await second("review-garbage");
      await waitFor("the second to land", () => ended(events).length === 2);
      await new Promise((r) => setTimeout(r, 300));
      expect(records).toMatchObject([{ action: "steer" }, { verdict: null, action: "none" }]);
      expect(reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
    });
  });

  it("does not cut a reply that began its answer while the review of its thinking ran", async () => {
    // The mock's reviewer takes two seconds ("review-brief") to say stuck.
    const { reviewer, events, step } = await track(make({ slots: 2, everySteps: 500, task: "review-stuck review-brief: go round" }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const reply = { text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() };
    const stop = reviewer.watchRequest(() => reply);
    await waitFor("the review to start", () => events.some((e) => e.kind === "run.review.start"));
    reply.text = "Here is the document.";
    await waitFor("the review to end", () => ended(events).length === 1);
    await new Promise((r) => setTimeout(r, 100));
    // The verdict stands and is said, but the reply is left to finish.
    expect(ended(events)).toMatchObject([{ verdict: "stuck", action: "steer" }]);
    expect(interrupt).not.toHaveBeenCalled();
    // It waits for the step's end, like a decision that lands between requests.
    expect(reviewer.hasDecision()).toBe(true);
    stop();
    step();
    expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
  });

  it("leaves a reply its short last call when the verdict lands during it", async () => {
    const { reviewer, events, step } = await track(make({ slots: 2 }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const stop = reviewer.watchRequest(() => ({ text: "Fixed, and the tests pass.", thinking: "", calls: [{ tool: "todo_write", text: "{" }], startedAt: Date.now() }));
    step();
    await reviewer.atStepEnd();
    await waitFor("the decision", () => ended(events).length === 1);
    await new Promise((r) => setTimeout(r, 300));
    stop();
    expect(interrupt).not.toHaveBeenCalled();
    expect(reviewer.hasDecision()).toBe(true);
  });

  it("still cuts a reply that is only thinking when the verdict lands", async () => {
    const { reviewer, events } = await track(make({ slots: 2, everySteps: 500, task: "review-stuck review-brief: go round" }));
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const reply = { text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() };
    const stop = reviewer.watchRequest(() => reply);
    await waitFor("the review to start", () => events.some((e) => e.kind === "run.review.start"));
    reply.thinking += " and more of the same";
    await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
    stop();
    expect(reviewer.takeReady()).toMatchObject({ action: "steer" });
  });

  it("cuts a reply at the ceiling even when it is writing its answer", async () => {
    const { reviewer, state } = await track(make({ slots: 2, unattended: true, subagent: true, limitMs: 300, everySteps: 500 }));
    state.realTime = Date.now();
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const stop = reviewer.watchRequest(() => ({ text: "Half the report is written", thinking: "", startedAt: Date.now() }));
    await waitFor("the ceiling to cut the reply", () => interrupt.mock.calls.length > 0);
    stop();
    expect(reviewer.takeReady()).toMatchObject({ action: "answer", forced: true });
  });

  it("leaves a long reply alone when there is no slot to review it on", async () => {
    const { reviewer, state, events } = await track(make({ slots: 1, everyMs: 200, everySteps: 500 }));
    state.realTime = Date.now();
    const interrupt = vi.fn();
    reviewer.interrupt = interrupt;
    const stop = reviewer.watchRequest(() => ({ text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS * 2), startedAt: Date.now() }));
    await new Promise((r) => setTimeout(r, 1_000));
    stop();
    // The one slot is the run's own, and a reply cannot be paused half-written.
    expect(events).toEqual([]);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("does not review a run for the time alone: not a few slow steps, nor a prompt still being read", async () => {
    const { reviewer, state, events, step } = await track(make({ slots: 2, everyMs: 200, everySteps: 20 }));
    state.realTime = Date.now() - 5 * HOURS;
    step();
    step();
    expect(await reviewer.atStepEnd()).toBeNull();
    const reply = { text: "", thinking: "", startedAt: Date.now() };
    const stop = reviewer.watchRequest(() => reply);
    await new Promise((r) => setTimeout(r, 600));
    expect(events).toEqual([]);
    // Nor for ten steps while the next prompt is read: nothing is new since.
    for (let i = 0; i < 8; i++) step();
    await new Promise((r) => setTimeout(r, 600));
    expect(events).toEqual([]);
    // Its first words are enough, with ten steps behind them.
    reply.thinking = "So,";
    await waitFor("the review", () => events.length > 0);
    stop();
    expect(events[0]).toMatchObject({ kind: "run.review.start", review: { trigger: "time", step: 10 } });
  });

  it("counts what a reply wrote before it was cut short once, and not against the next", async () => {
    const { reviewer, state, records } = await track(make({ slots: 2, everyMs: 200, everySteps: 500, task: "an ordinary task" }));
    state.realTime = Date.now();
    const reply = { text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() };
    let stop = reviewer.watchRequest(() => reply);
    await waitFor("the first review", () => records.length === 1);
    stop();
    // The next reply is due once it has written as much itself.
    const next = { text: "", thinking: "z".repeat(REPLY_REVIEW_CHARS - 1), startedAt: Date.now() };
    stop = reviewer.watchRequest(() => next);
    await new Promise((r) => setTimeout(r, 600));
    expect(records).toHaveLength(1);
    next.thinking += "z";
    await waitFor("the second review", () => records.length === 2);
    stop();
  });

  it("stops looking once the request is over", async () => {
    const { reviewer, state, events } = await track(make({ slots: 2, everyMs: 300, everySteps: 500 }));
    state.realTime = Date.now();
    reviewer.watchRequest(() => ({ text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS * 2), startedAt: Date.now() }))();
    await new Promise((r) => setTimeout(r, 800));
    expect(events).toEqual([]);
  });

  it("pauses a run with a large context for the time cadence only", async () => {
    const big = PAUSED_STEP_REVIEW_MAX_CONTEXT + 1;
    // One slot, so a review would have to take the run's own.
    const m = await track(make({ slots: 1, everyMs: 30 * 60_000, everySteps: 1 }));
    m.step(big);
    // Due on steps: not worth making the run read 100K tokens again.
    expect(await m.reviewer.atStepEnd()).toBeNull();
    expect(m.events).toEqual([]);
    // Due on time: it is.
    m.state.worked = 30 * 60_000;
    expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
    expect(m.events[0]).toMatchObject({ kind: "run.review.start", mode: "paused" });

    // A small context pauses for either.
    __resetSchedulerForTest();
    const small = await track(make({ slots: 1, everySteps: 1 }));
    small.step(PAUSED_STEP_REVIEW_MAX_CONTEXT);
    expect(await small.reviewer.atStepEnd()).toMatchObject({ action: "steer" });
  });

  it("reviews a large context on the step cadence when a slot is spare", async () => {
    const { reviewer, events, step } = await track(make({ slots: 2, everySteps: 1 }));
    step(PAUSED_STEP_REVIEW_MAX_CONTEXT * 5);
    expect(await reviewer.atStepEnd()).toBeNull();
    await waitFor("the review to end", () => ended(events).length === 1);
    expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
  });

  describe("with every run slot taken", () => {
    // Two runs allowed and both going, as on the box this was found on.
    let undo: (() => Promise<void>) | null = null;
    afterEach(async () => {
      await undo?.();
      undo = null;
    });
    /** The run's model loaded with `slots` slots, on a router that also
     * serves a second model, not loaded. */
    const modelSlots = async (slots: number) => (await reportBackendSlots([{ id: MODEL, slots }, { slots: null }])).undo;

    it("reviews beside the run at a step boundary when the backend has slots the limit leaves idle", async () => {
      undo = await modelSlots(4);
      const lane: boolean[] = [];
      const { reviewer, events, step } = await track(
        make({ slots: 2, otherRuns: 1, everySteps: 1, onStart: () => lane.push(schedulerState().reviewLane) }),
      );
      step();
      // Not paused: nothing is handed back to wait on.
      expect(await reviewer.atStepEnd()).toBeNull();
      await waitFor("the review to end", () => ended(events).length === 1);
      expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
      expect(reviewer.takeReady()).toMatchObject({ verdict: "stuck", action: "steer" });
      // On the lane, beside both runs, and given back when it ended.
      expect(lane).toEqual([true]);
      await waitFor("the lane to be free", () => !schedulerState().reviewLane);
      expect(schedulerState().running).toBe(2);
    });

    it("looks at a long reply while it is written, which nothing did before", async () => {
      undo = await modelSlots(4);
      const { reviewer, events } = await track(make({ slots: 2, otherRuns: 1, everySteps: 500 }));
      const interrupt = vi.fn();
      reviewer.interrupt = interrupt;
      const stop = reviewer.watchRequest(() => ({ text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() }));
      await waitFor("the reply to be cut short", () => interrupt.mock.calls.length > 0);
      stop();
      expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
      expect(ended(events)).toMatchObject([{ verdict: "stuck", action: "steer" }]);
    });

    it("takes a spare run slot before the lane when there is one", async () => {
      undo = await modelSlots(4);
      const lane: boolean[] = [];
      const { reviewer, events, step } = await track(make({ slots: 2, everySteps: 1, onStart: () => lane.push(schedulerState().reviewLane) }));
      step();
      expect(await reviewer.atStepEnd()).toBeNull();
      await waitFor("the review to end", () => ended(events).length === 1);
      expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "alongside" });
      expect(lane).toEqual([false]);
    });

    it("pauses the run as before when the backend has no more slots than the limit", async () => {
      undo = await modelSlots(2);
      const { reviewer, state, events, step } = await track(make({ slots: 2, otherRuns: 1, everyMs: 200, everySteps: 1 }));
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
      expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "paused" });
      // And a reply being written has nowhere to be reviewed.
      state.realTime = Date.now();
      const interrupt = vi.fn();
      reviewer.interrupt = interrupt;
      const stop = reviewer.watchRequest(() => ({ text: "", thinking: "y".repeat(REPLY_REVIEW_CHARS * 2), startedAt: Date.now() }));
      await new Promise((r) => setTimeout(r, 1_000));
      stop();
      expect(events.filter((e) => e.kind === "run.review.start")).toHaveLength(1);
      expect(interrupt).not.toHaveBeenCalled();
    });

    it("pauses the run when its own model is not the loaded one with slots to spare", async () => {
      // Four slots, but on the other model: nothing says this run's has any.
      undo = (await reportBackendSlots([{ id: MODEL, slots: null }, { slots: 4 }])).undo;
      const { reviewer, events, step } = await track(make({ slots: 2, otherRuns: 1, everySteps: 1 }));
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
      expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "paused" });
    });

    it("pauses the run when another review already has the lane", async () => {
      undo = await modelSlots(4);
      const { reviewer, events, step } = await track(make({ slots: 2, otherRuns: 1, everySteps: 1 }));
      const taken = await tryAcquireReviewLane(DEFAULT_PROVIDER_ID, MODEL);
      expect(taken).not.toBeNull();
      step();
      expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });
      expect(events[0]).toMatchObject({ kind: "run.review.start", mode: "paused" });
      taken?.release();
    });
  });

  describe("a review's record", () => {
    it("says where the run stood when the review started, what was read and what came of it", async () => {
      const { reviewer, state, events, records, position, step } = await track(make({ everySteps: 2 }));
      state.worked = 1_234;
      step();
      expect(await reviewer.atStepEnd()).toBeNull();
      step();
      position.lamport = 250;
      const before = Date.now();
      expect(await reviewer.atStepEnd()).toMatchObject({ verdict: "stuck", action: "steer" });

      expect(records).toHaveLength(1);
      const [record] = records;
      expect(record).toMatchObject({ mode: "paused", trigger: "steps", step: 2, workedMs: 1_234, lamport: 250, verdict: "stuck", action: "steer", forced: false });
      expect(record.reason).toContain("says stuck");
      expect(record.startedAt).toBeGreaterThanOrEqual(before);
      expect(record.endedAt).toBeGreaterThanOrEqual(record.startedAt);
      // The digest the reviewer read, and the request it cost.
      expect(record.digest).toContain("review-stuck: go round again");
      expect(record.digest).not.toContain(DEFAULT_REVIEW_PROMPT.slice(0, 40));
      expect(record.result?.usage.completion_tokens).toBeGreaterThan(0);

      // Its card: under way at the start, the same id finished at the end.
      const [start, end] = events;
      expect(start).toEqual({
        kind: "run.review.start",
        mode: "paused",
        review: { id: record.id, stream_id: "stream-1", lamport: 250, step: 2, worked_ms: 1_234, mode: "paused", trigger: "steps", model: MODEL, started_at: record.startedAt },
      });
      expect(end.review).toEqual({ ...start.review, ended_at: record.endedAt, verdict: "stuck", reason: record.reason, action: "steer" });
      expect(end.review).toEqual(reviewCard("stream-1", record));
    });

    it("is written before the review is said to have ended", async () => {
      let saved = false;
      const m = await track(
        make({
          save: async () => {
            await new Promise((r) => setTimeout(r, 150));
            saved = true;
          },
        }),
      );
      m.step();
      const deciding = m.reviewer.atStepEnd();
      await waitFor("the record to be handed over", () => m.records.length === 1);
      expect(ended(m.events)).toEqual([]);
      await deciding;
      expect(saved).toBe(true);
      expect(ended(m.events)).toHaveLength(1);
    });

    it("says nothing when the run ended while it was being written", async () => {
      const m = await track(
        make({
          slots: 2,
          save: async () => {
            m.reviewer.dispose();
            await new Promise((r) => setTimeout(r, 50));
          },
        }),
      );
      m.step();
      expect(await m.reviewer.atStepEnd()).toBeNull();
      await waitFor("the record to be handed over", () => m.records.length === 1);
      await new Promise((r) => setTimeout(r, 200));
      expect(ended(m.events)).toEqual([]);
      expect(m.reviewer.hasDecision()).toBe(false);
    });

    it("names the cadence that made it due: time at a step, time or size mid-reply", async () => {
      const onTime = await track(make({ everyMs: 1_000, everySteps: 2, task: "an ordinary task" }));
      onTime.state.worked = 1_000;
      onTime.step();
      await onTime.reviewer.atStepEnd();
      expect(onTime.records.map((r) => [r.trigger, r.mode, r.verdict, r.action])).toEqual([["time", "paused", "progressing", "none"]]);

      __resetSchedulerForTest();
      const bySize = await track(make({ slots: 2, everySteps: 500, task: "an ordinary task" }));
      const stopSize = bySize.reviewer.watchRequest(() => ({ text: "", thinking: "x".repeat(REPLY_REVIEW_CHARS), startedAt: Date.now() }));
      await waitFor("the review of the reply", () => bySize.records.length === 1);
      stopSize();
      expect(bySize.records.map((r) => [r.trigger, r.mode, r.step])).toEqual([["in-reply", "alongside", 0]]);
      // The digest it read had the reply still being written in it.
      expect(bySize.records[0].digest).toContain("xxxxxxxx");

      __resetSchedulerForTest();
      const midReply = await track(make({ slots: 2, everyMs: 300, everySteps: 2, task: "an ordinary task" }));
      midReply.step();
      midReply.state.realTime = Date.now();
      const stopTime = midReply.reviewer.watchRequest(() => ({ text: "", thinking: "short", startedAt: Date.now() }));
      await waitFor("the review on time", () => midReply.records.length === 1);
      stopTime();
      expect(midReply.records.map((r) => [r.trigger, r.mode])).toEqual([["time", "alongside"]]);
    });

    it("is not kept for a review a stop abandoned", async () => {
      const m = await track(make({ task: "review-slow: wait" }));
      m.step();
      const deciding = m.reviewer.atStepEnd();
      await waitFor("the review to start", () => m.events.length === 1);
      m.reviewer.dispose();
      expect(await deciding).toBeNull();
      expect(m.records).toEqual([]);
      expect(ended(m.events)).toEqual([]);
    });
  });

  describe("the model chosen for reviews", () => {
    const OTHER = "qwen2.5-14b-instruct";
    /** On a backend of its own, so its slots are not the run's. */
    const elsewhere: ReviewModel = { model: OTHER, providerId: "another-provider", thinking: {} };

    it("reviews on it beside the run, which keeps its own only slot", async () => {
      const m = await track(make({ slots: 1, pick: () => Promise.resolve(elsewhere) }));
      m.step();
      expect(await m.reviewer.atStepEnd()).toBeNull();
      await waitFor("the review to end", () => m.records.length === 1);
      expect(m.records[0]).toMatchObject({ mode: "alongside", model: OTHER, verdict: "stuck" });
      expect(m.events.map((e) => e.review.model)).toEqual([OTHER, OTHER]);
      expect(m.usageModels).toEqual([OTHER]);
    });

    it("falls back to the run's own model when it has no slot to spare", async () => {
      const m = await track(make({ slots: 1, pick: () => Promise.resolve(elsewhere) }));
      // Everything that backend has, the review lane included.
      while (await tryAcquireRunSlot(elsewhere.providerId, OTHER)) continue;
      while (await tryAcquireReviewLane(elsewhere.providerId, OTHER)) continue;
      m.step();
      expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck" });
      expect(m.records[0]).toMatchObject({ mode: "paused", model: MODEL });
    });

    it("pauses the run and uses its slot when both are on one backend with none to spare", async () => {
      const m = await track(make({ slots: 1, pick: () => Promise.resolve({ ...elsewhere, providerId: DEFAULT_PROVIDER_ID }) }));
      m.step();
      expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck" });
      expect(m.records[0]).toMatchObject({ mode: "paused", model: OTHER });
      expect(schedulerState().running).toBe(1);
    });

    it("never puts a second model on a device the run is using", async () => {
      const device = `device:${uuid()}`;
      expect(deviceIdOfProvider(device)).not.toBeNull();
      const m = await track(make({ slots: 1, ownProviderId: device, pick: () => Promise.resolve({ ...elsewhere, providerId: device }) }));
      // The run's own slot there.
      expect(await tryAcquireRunSlot(device, MODEL)).not.toBeNull();
      m.step();
      await m.reviewer.atStepEnd();
      expect(m.records[0]).toMatchObject({ mode: "paused", model: MODEL });
    });

    it("falls back when it cannot be used at all", async () => {
      const m = await track(make({ slots: 1, pick: () => Promise.reject(new Error("offline")) }));
      m.step();
      expect(await m.reviewer.atStepEnd()).toMatchObject({ verdict: "stuck" });
      expect(m.records[0]).toMatchObject({ model: MODEL });
    });

    it("never ends a sub-agent because it gave no answer: the run's own model takes the next review", async () => {
      const broken: ReviewModel = { model: "gone-provider::a-model", providerId: "another-provider", thinking: {} };
      const m = await track(make({ slots: 1, subagent: true, unattended: true, task: "an ordinary task", pick: () => Promise.resolve(broken) }));
      m.step();
      expect(await m.reviewer.atStepEnd()).toBeNull();
      await waitFor("the failed review to end", () => m.records.length === 1);
      expect(m.records[0]).toMatchObject({ model: broken.model, verdict: null, action: "none" });
      expect(m.records[0].reason).toContain("gave no answer");
      expect(m.reviewer.hasDecision()).toBe(false);
      m.step();
      await m.reviewer.atStepEnd();
      expect(m.records[1]).toMatchObject({ model: MODEL, verdict: "progressing" });
    });

    it("asks it again after one that failed, and leaves it out for longer each time it fails again", async () => {
      const broken: ReviewModel = { model: "gone-provider::a-model", providerId: "another-provider", thinking: {} };
      let pick = broken;
      const m = await track(make({ slots: 1, task: "an ordinary task", pick: () => Promise.resolve(pick) }));
      const reviews = async (upTo: number): Promise<(string | null)[]> => {
        while (m.records.length < upTo) {
          const had = m.records.length;
          m.step();
          await m.reviewer.atStepEnd();
          await waitFor("the review to end", () => m.records.length > had);
        }
        return m.records.map((r) => (r.model === MODEL ? "own" : r.model));
      };
      expect(await reviews(6)).toEqual([broken.model, "own", broken.model, "own", "own", broken.model]);
      // One that answers is forgiven what came before.
      pick = elsewhere;
      expect((await reviews(8)).slice(6)).toEqual([OTHER, OTHER]);
    });

    it("keeps the run's own model in the run's own slot at another effort", async () => {
      const own: ReviewModel = { model: MODEL, providerId: DEFAULT_PROVIDER_ID, thinking: { reasoning_effort: "high" } };
      const m = await track(make({ slots: 1, task: "an ordinary task", pick: () => Promise.resolve(own) }));
      m.step();
      await m.reviewer.atStepEnd();
      expect(m.records[0]).toMatchObject({ mode: "paused", model: MODEL });
    });
  });

  it("hands every finished review's usage on, once", async () => {
    const { reviewer, usage, step } = await track(make({}));
    step();
    await reviewer.atStepEnd();
    step();
    await reviewer.atStepEnd();
    expect(usage).toHaveLength(2);
    expect(usage[0].usage.completion_tokens).toBeGreaterThan(0);
  });
});
