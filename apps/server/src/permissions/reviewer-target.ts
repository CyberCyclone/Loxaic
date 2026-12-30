/**
 * The reads behind reviewer-choice.ts: what a person picked for each review,
 * and where a chosen model's request goes with which thinking fields. Read
 * when a review is due, never at the start of the run, so a change in
 * Settings reaches a run already going at its next review.
 */
import { and, db, eq, isNull, sql } from "@loxaic/db";
import { conversations, userPrefs } from "@loxaic/db/schema";
import { effectiveThinkingLevel, type ModelThinking, type ThinkingLevel } from "@loxaic/types";
import { modelRunInfo } from "../inference/models.ts";
import { assertModelResolvable, isOnOthersDevice, resolveModelRef } from "../inference/providers.ts";
import { thinkingFields } from "../inference/thinking.ts";
import { NO_PICK, reviewerPick, type ReviewerChoice, type ReviewerPick } from "./reviewer-choice.ts";

export interface ReviewerTarget {
  model: string;
  providerId: string;
  thinking: Record<string, unknown>;
  /** Its backend is a local runtime, so its thinking can be capped
   * (`StreamOptions.thinkingBudget`). */
  capsThinking: boolean;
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

/**
 * What this person chose for one chat's permission checks, or null. Stored on
 * the thread, by person: a check runs under its sender's access, so nobody's
 * choice there is anybody else's.
 */
export async function storedChatPick(conversationId: string, userId: string): Promise<ReviewerPick | null> {
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
    columns: { permissionCheckChoice: true },
  });
  const picks = row?.permissionCheckChoice as Record<string, { model?: unknown; effort?: unknown } | undefined> | null | undefined;
  const mine = picks?.[userId];
  if (!mine) return null;
  return reviewerPick(typeof mine.model === "string" ? mine.model : null, mine.effort);
}

/** The same for a check: a read that fails is no pick, as above. */
export async function chatCheckPick(conversationId: string, userId: string): Promise<ReviewerPick> {
  return (await storedChatPick(conversationId, userId).catch(() => null)) ?? NO_PICK;
}

/** Changes one person's choice for a chat and no one else's; null clears it. */
export async function saveChatPick(conversationId: string, userId: string, pick: ReviewerPick | null): Promise<void> {
  const others = sql`COALESCE(${conversations.permissionCheckChoice}, '{}'::jsonb) - ${userId}::text`;
  await db
    .update(conversations)
    .set({
      // Not activity: the list keeps its order (`updatedAt` is left alone).
      permissionCheckChoice: pick ? sql`(${others}) || jsonb_build_object(${userId}::text, ${JSON.stringify(pick)}::jsonb)` : sql`NULLIF(${others}, '{}'::jsonb)`,
    })
    .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)));
}

/** Why `model`, sent as `field`, can't be saved for this person's reviews, or
 * null when it can. */
export async function reviewerModelRefusal(model: unknown, userId: string, field: string): Promise<string | null> {
  if (typeof model !== "string" || !model || model === "default") return `${field} must be a model reference, or null`;
  try {
    await assertModelResolvable(model, { userId });
  } catch (err) {
    return (err as Error).message;
  }
  // A device someone shares may run this person's chats, but not judge them:
  // its owner's model would be deciding what runs here.
  return (await isOnOthersDevice(model, userId))
    ? "A review can't run on someone else's device. Pick a model on this server, a provider or your own device."
    : null;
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
    capsThinking: info?.nativeRuntime ?? false,
    effort: thinks ? effortWord(capability, effectiveThinkingLevel(capability, choice.effort)) : null,
    limits: { hostModel: info?.hostModel ?? false, thinks, windowTokens: info?.windowTokens ?? null },
  };
}
