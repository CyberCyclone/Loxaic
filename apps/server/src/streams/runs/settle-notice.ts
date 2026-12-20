/**
 * Whether a settled run raises its own "chat finished" notification — pure, so
 * the rule is pinned without starting a run.
 *
 * This exists because of a duplicate: `start-run.ts` wires `onceSettled` for
 * every run, and the routine scheduler's `settleRun` *also* calls
 * `notifyRoutineFinished` for the same conversation. Both announcing sent
 * "Chat finished" and then the routine's own notice for one run.
 *
 * The deciding fact is whether the caller settles the run itself (it supplies
 * `onSettled`), not what kind of conversation it is: a person typing into a
 * routine's conversation from its chat screen starts a run the scheduler never
 * touched, nobody settles it, and its finish is ordinary chat news.
 */
export function shouldNotifyFinished(input: {
  /** The caller passed an `onSettled` callback, so it announces the run itself
   * — a routine's scheduler, with the routine's name on the notice. */
  callerSettles: boolean;
  /** The turn ended by handing over a plan or questions, already announced as
   * a question when the break happened. */
  handedOver: boolean;
  /** The run's own outcome. */
  status: "complete" | "error" | "cancelled";
}): boolean {
  // A stop is not news (the person pressed Stop) and an error is not in this
  // feature's set (the thread carries the error row); `notifyFinished` decides
  // this for itself too, and answering false here keeps the marker's cleanup
  // and the decision in one place.
  if (input.status !== "complete") return false;
  if (input.handedOver) return false;
  return !input.callerSettles;
}
