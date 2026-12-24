/**
 * Which model a review runs on, and how hard it thinks: auto mode's
 * permission check (check.ts) and the progress review (streams/runs/
 * progress-review.ts).
 *
 * The model comes from the first of these that names one: what the person chose
 * for this chat's permission checks, their own setting, the server's default (the permission check only), the run's own
 * model. The effort goes with the model it was chosen for, so one layer's
 * effort is never applied to another layer's model; the one exception is a
 * person who set only an effort, for a chat or for all of them, which says how
 * hard they want whatever model is used to think.
 *
 * With no effort chosen it is the least the model allows: a review is a few
 * lines of judgement, and at the run's own level a slow model spends minutes
 * on each.
 */
import { isThinkingLevel, type ThinkingLevel } from "@loxaic/types";

export interface ReviewerPick {
  model: string | null;
  effort: ThinkingLevel | null;
}

export interface ReviewerChoice {
  model: string;
  /** What was asked for; `thinkingFields` clamps it to the model. */
  effort: ThinkingLevel;
}

export const LEAST_EFFORT: ThinkingLevel = "None";

export const NO_PICK: ReviewerPick = { model: null, effort: null };

/** A stored pick, read safely: a level no longer known counts as none. */
export function reviewerPick(model: string | null | undefined, effort: unknown): ReviewerPick {
  return { model: model === "" ? null : (model ?? null), effort: isThinkingLevel(effort) ? effort : null };
}

export function chooseReviewer(input: {
  runModel: string;
  /** This person's choice for this one chat, permission checks only. */
  chat?: ReviewerPick;
  mine: ReviewerPick;
  server?: ReviewerPick;
}): ReviewerChoice {
  const { runModel, mine } = input;
  const chat = input.chat ?? NO_PICK;
  const server = input.server ?? NO_PICK;
  if (chat.model) return { model: chat.model, effort: chat.effort ?? LEAST_EFFORT };
  if (mine.model) return { model: mine.model, effort: chat.effort ?? mine.effort ?? LEAST_EFFORT };
  return { model: server.model ?? runModel, effort: chat.effort ?? mine.effort ?? server.effort ?? LEAST_EFFORT };
}
