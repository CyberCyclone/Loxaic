/**
 * Who hears about a notification, and how much they hear.
 *
 * The three rules that matter are pinned here, because each has a specific way
 * of going wrong that no end-to-end test would catch:
 * - a device **looking at the thread** is not woken, while every other device
 *   of the same person is — suppression is per device, not per person;
 * - a person whose every device is looking gets **no activity mark either**, so
 *   a thread they are reading does not carry a dot;
 * - a payload carries **no content** for a person with previews off, even when
 *   another recipient of the same event has them on.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATION_PREFS, GENERIC_BODY, type NotificationPrefs } from "../copy.ts";
import { planNotification, type PlanRecipient } from "../plan.ts";
import type { NotificationDraft } from "../types.ts";

const CONV = "11111111-1111-4111-8111-111111111111";

function draft(overrides: Partial<NotificationDraft> = {}): NotificationDraft {
  return {
    trigger: "run_finished",
    conversationId: CONV,
    conversationTitle: "Fix the flaky test",
    surface: "chat",
    preview: "The migrations ran clean.",
    ...overrides,
  };
}

function device(id: string, deviceId: string, kind = "expo") {
  return { id, kind, token: `tok-${id}`, deviceId };
}

function recipient(overrides: Partial<PlanRecipient> = {}): PlanRecipient {
  return {
    userId: "user-1",
    prefs: null,
    devices: [device("d1", "phone")],
    isFocused: () => false,
    // Whether *any* of their screens is on this thread. Overridden below where a
    // case is about the dot rather than about a push.
    anyDeviceFocused: false,
    ...overrides,
  };
}

/** No key has ever been announced. */
const never = () => false;

describe("planNotification", () => {
  it("reaches every device the person has registered", () => {
    const plan = planNotification(
      draft(),
      [recipient({ devices: [device("d1", "phone"), device("d2", "laptop")] })],
      undefined,
      never,
    );
    expect(plan.targets).toHaveLength(2);
  });

  it("does not wake a device that is looking at the very thread", () => {
    // It already has the answer on screen.
    const plan = planNotification(draft(), [recipient({ isFocused: (id) => id === "phone" })], undefined, never);
    expect(plan.targets).toHaveLength(0);
  });

  it("silences every device when the person is looking at the thread", () => {
    // One screen open on it means they are reading it. Per-device wake-up was the
    // first idea and the wrong one: a laptop on another thread buzzing about news
    // already on the phone is noise, not reach.
    const plan = planNotification(
      draft(),
      [recipient({ devices: [device("d1", "phone"), device("d2", "laptop")], isFocused: (id) => id === "phone", anyDeviceFocused: true })],
      undefined,
      never,
    );
    expect(plan.targets).toHaveLength(0);
    expect(plan.markActivity).toBe(false);
  });

  it("reaches a second device when nobody is looking at it", () => {
    const plan = planNotification(
      draft(),
      [recipient({ devices: [device("d1", "phone"), device("d2", "laptop")] })],
      undefined,
      never,
    );
    expect(plan.targets.map((t) => t.token)).toEqual(["tok-d1", "tok-d2"]);
  });

  it("marks the conversation only when nobody is looking", () => {
    const alone = planNotification(draft(), [recipient({ anyDeviceFocused: true })], undefined, never);
    expect(alone.markActivity).toBe(false);
    const busy = planNotification(draft(), [recipient()], undefined, never);
    expect(busy.markActivity).toBe(true);
  });

  it("marks it for one person even when another is looking", () => {
    // A shared thread: each reader is their own case.
    const plan = planNotification(
      draft(),
      [
        recipient({ userId: "a", isFocused: () => true, anyDeviceFocused: true }),
        recipient({ userId: "b", isFocused: () => false, anyDeviceFocused: false }),
      ],
      undefined,
      never,
    );
    expect(plan.markActivity).toBe(true);
    expect(plan.targets.map((t) => t.userId)).toEqual(["b"]);
  });

  it("does not mark a thread whose every reader is looking at it", () => {
    // The dot is suppressed by the person's screens, not by the devices a transport
    // can reach: a deployment with push off still has a phone open on the thread.
    const plan = planNotification(
      draft(),
      [recipient({ devices: [], anyDeviceFocused: true })],
      undefined,
      never,
    );
    expect(plan.markActivity).toBe(false);
    expect(plan.targets).toHaveLength(0);
  });

  it("sends nothing to a person who switched notifications off", () => {
    const prefs: NotificationPrefs = { ...DEFAULT_NOTIFICATION_PREFS, notifyEnabled: false };
    const plan = planNotification(draft(), [recipient({ prefs })], undefined, never);
    expect(plan.targets).toHaveLength(0);
    expect(plan.markActivity).toBe(false);
  });

  it("answers each trigger with its own switch", () => {
    const prefs: NotificationPrefs = { ...DEFAULT_NOTIFICATION_PREFS, notifyRunFinished: false };
    expect(planNotification(draft(), [recipient({ prefs })], undefined, never).targets).toHaveLength(0);
    expect(
      planNotification(draft({ trigger: "needs_you" }), [recipient({ prefs })], undefined, never).targets,
    ).toHaveLength(1);
  });

  it("gives previews to the person who asked and only them", () => {
    // One event, two people, one of whom let their content leave the network.
    const plan = planNotification(
      draft(),
      [
        recipient({ userId: "a", devices: [device("da", "pa")], prefs: { ...DEFAULT_NOTIFICATION_PREFS, notifyPreviews: true } }),
        recipient({ userId: "b", devices: [device("db", "pb")], prefs: { ...DEFAULT_NOTIFICATION_PREFS, notifyPreviews: false } }),
      ],
      undefined,
      never,
    );
    const a = plan.targets.find((t) => t.userId === "a");
    const b = plan.targets.find((t) => t.userId === "b");
    expect(a?.payload.body).toContain("migrations ran clean");
    expect(b?.payload.body).not.toContain("migrations");
    // Previews off is generic-only: even the title stays home, because the
    // payload goes to a third party and onto a lock screen.
    expect(b?.payload.body).toBe(GENERIC_BODY);
  });

  it("names the people to raise the banner on, once each", () => {
    // The notice is addressed rather than broadcast: a delivery that accepted any
    // socket able to read the conversation would reach every admin.
    const plan = planNotification(
      draft(),
      [
        recipient({ userId: "a", devices: [device("d1", "p1"), device("d2", "p2")] }),
        recipient({ userId: "b", devices: [device("d3", "p3")] }),
      ],
      undefined,
      never,
    );
    expect(plan.announceTo).toEqual(["a", "b"]);
  });

  it("leaves the banner out for a person whose switches refuse it", () => {
    const plan = planNotification(
      draft(),
      [
        recipient({ userId: "a" }),
        recipient({ userId: "b", prefs: { ...DEFAULT_NOTIFICATION_PREFS, notifyEnabled: false } }),
      ],
      undefined,
      never,
    );
    expect(plan.announceTo).toEqual(["a"]);
  });

  it("leaves the banner out for a person already reading it, but not the others", () => {
    const plan = planNotification(
      draft(),
      [
        recipient({ userId: "a", anyDeviceFocused: true }),
        recipient({ userId: "b" }),
      ],
      undefined,
      never,
    );
    expect(plan.announceTo).toEqual(["b"]);
    expect(plan.markActivity).toBe(true);
  });

  it("addresses nobody when everybody is reading, and marks nothing", () => {
    const plan = planNotification(draft(), [recipient({ anyDeviceFocused: true })], undefined, never);
    expect(plan.announceTo).toEqual([]);
    expect(plan.markActivity).toBe(false);
  });

  it("announces a person with no registered device — the banner needs no token", () => {
    // The whole point of separating the notice from `targets`.
    const plan = planNotification(draft(), [recipient({ devices: [] })], undefined, never);
    expect(plan.targets).toHaveLength(0);
    expect(plan.announceTo).toEqual(["user-1"]);
    expect(plan.markActivity).toBe(true);
  });

  it("says nothing at all for a repeat of the same pending question", () => {
    // The registry announces activity on every change, so a run parked on one
    // approval would buzz on each.
    const announced = new Set(["call_0"]);
    const plan = planNotification(draft({ trigger: "needs_you" }), [recipient()], "call_0", (key) => announced.has(key));
    expect(plan.targets).toHaveLength(0);
    expect(plan.markActivity).toBe(false);
  });

  it("announces a finished run twice on one thread — it can happen twice", () => {
    // A run with no key is never deduped: retrying a thread and getting an
    // answer both times is two real events.
    const plan = planNotification(draft(), [recipient()], undefined, never);
    expect(plan.targets).toHaveLength(1);
  });

  it("carries the conversation id and trigger on every target, for the tap", () => {
    const plan = planNotification(draft(), [recipient()], undefined, never);
    expect(plan.targets[0]?.payload.conversationId).toBe(CONV);
    expect(plan.targets[0]?.payload.trigger).toBe("run_finished");
  });

  it("keeps the token row's id, so a dead registration is deleted and no other", () => {
    const plan = planNotification(draft(), [recipient({ devices: [device("d1", "phone"), device("d2", "laptop")] })], undefined, never);
    expect(plan.targets.map((t) => t.tokenId)).toEqual(["d1", "d2"]);
  });
});
