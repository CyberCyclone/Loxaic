/**
 * The reads behind reviewer-choice.ts: what a person picked for each review,
 * and where a chosen model's request goes with which thinking fields. Read
 * when a review is due, never at the start of the run, so a change in
 * Settings reaches a run already going at its next review.
 */
import { db, eq } from "@loxaic/db";
import { userPrefs } from "@loxaic/db/schema";
import { effectiveThinkingLevel, type ModelThinking, type ThinkingLevel } from "@loxaic/types";
import { modelRunInfo } from "../inference/models.ts";
import { resolveModelRef } from "../inference/providers.ts";
import { thinkingFields } from "../inference/thinking.ts";
import { NO_PICK, reviewerPick, type ReviewerChoice, type ReviewerPick } from "./reviewer-choice.ts";

export interface ReviewerTarget {
  model: string;
  providerId: string;
  thinking: Record<string, unknown>;
  /** The level really asked for, clamped to the model, in the model's own
   * word as Settings offers it ("On", "xhigh"); null when it takes none, so
   * nothing claims an effort that was never sent. */
  effort: string | null;
  /** What bounds its reply: see `checkMaxTokens`. */
  limits: { hostModel: boolean; thinks: boolean; windowTokens: number | null };
}

/** As `thinkingOptions` in the app words it (apps/mobile/lib/thinking.ts). */
function effortWord(capability: ModelThinking, level: ThinkingLevel): string {
  return capability.labels?.[level] ?? (level === "None" ? "Off" : capability.toggle ? "On" : level);
}

/** What this person picked for each review. A read that fails is no pick:
 * the review still runs, on the defaults. */
export async function loadReviewerPicks(userId: string): Promise<{ check: ReviewerPick; progress: ReviewerPick }> {
  try {
    const row = await db.query.userPrefs.findFirst({
      where: eq(userPrefs.userId, userId),
      columns: { permissionCheckModel: true, permissionCheckEffort: true, progressReviewModel: true, progressReviewEffort: true },
    });
    return {
      check: reviewerPick(row?.permissionCheckModel, row?.permissionCheckEffort),
      progress: reviewerPick(row?.progressReviewModel, row?.progressReviewEffort),
    };
  } catch {
    return { check: NO_PICK, progress: NO_PICK };
  }
}

/** Throws `ModelRefError` for a model this person may not use, or that no
 * longer resolves. */
export async function reviewerTarget(choice: ReviewerChoice, userId: string): Promise<ReviewerTarget> {
  const { provider } = await resolveModelRef(choice.model, { userId });
  const info = await modelRunInfo(choice.model).catch(() => null);
  const capability = info?.thinking ?? null;
  const thinks = capability !== null && capability.levels.length > 0;
  return {
    model: choice.model,
    providerId: provider.id,
    thinking: thinkingFields(capability, choice.effort),
    effort: thinks ? effortWord(capability, effectiveThinkingLevel(capability, choice.effort)) : null,
    limits: { hostModel: info?.hostModel ?? false, thinks, windowTokens: info?.windowTokens ?? null },
  };
}
