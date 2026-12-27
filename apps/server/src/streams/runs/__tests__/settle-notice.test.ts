/**
 * Which settled run raises a "chat finished" notification.
 *
 * The duplicate this pins: every run's `onceSettled` called `notifyFinished`,
 * and a routine's scheduler *also* calls `notifyRoutineFinished` for the same
 * conversation — so a routine's completed run sent two notifications, "Chat
 * finished" and then one naming the routine.
 */
import { describe, expect, it } from "vitest";
import { shouldNotifyFinished } from "../settle-notice.ts";

describe("shouldNotifyFinished", () => {
  it("announces an ordinary finished run", () => {
    // What decides is the callback, never the conversation's kind: a run typed
    // into a routine's conversation has no `onSettled` and is news like any
    // other chat's, which is why the rule could not be `kind === "routine"`.
    expect(shouldNotifyFinished({ callerSettles: false, handedOver: false, status: "complete" })).toBe(true);
  });

  it("stays quiet when the caller settles the run itself", () => {
    // A routine: `settleRun` will notify with the routine's name. Two notices
    // for one run is the bug.
    expect(shouldNotifyFinished({ callerSettles: true, handedOver: false, status: "complete" })).toBe(false);
  });

  it("says nothing for a turn that handed over a question — already announced", () => {
    expect(shouldNotifyFinished({ callerSettles: false, handedOver: true, status: "complete" })).toBe(false);
  });

  it("says nothing for a stopped run or a failed one", () => {
    expect(shouldNotifyFinished({ callerSettles: false, handedOver: false, status: "cancelled" })).toBe(false);
    expect(shouldNotifyFinished({ callerSettles: false, handedOver: false, status: "error" })).toBe(false);
  });
});
