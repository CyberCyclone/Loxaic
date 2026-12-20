/**
 * Turning a thing that happened in a run into a `NotificationDraft`.
 *
 * The engine calls these at four points and knows nothing about channels,
 * preferences or suppression; every rule about *what* a notification says lives
 * here or in `copy.ts`. Each function is fire-and-forget and never throws,
 * because they are called from inside the tool loop, whose promise has no
 * unhandled-rejection handler (`streams/AGENTS.md`).
 *
 * What each preview carries is deliberately small: the question a person is
 * being asked, or the tool they are being asked about. A finished run's preview
 * is the reply's last line, because "here is what it said" is the one thing
 * worth having on a lock screen — and it is behind the previews switch for that
 * reason.
 */
import { db, desc, eq } from "@loxaic/db";
import { conversations, messages } from "@loxaic/db/schema";
import { notify, notifyNtfy } from "./dispatch.ts";
import type { NotificationDraft } from "./types.ts";

/** The text of a question or a tool argument, whatever shape the model used.
 * Bounded here as well as in `copy.ts`'s truncation: an argument can hold a
 * whole file, and it never belongs in a notification. */
export function previewText(value: unknown, max = 200): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed ? trimmed.slice(0, max) : undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  // The question tools and `get_location` all carry their words under one of
  // these; trying them in that order keeps a preview useful whichever one the
  // model reached for.
  for (const key of ["question", "questions", "prompt", "ask", "reason", "message", "text"]) {
    const found = previewText((value as Record<string, unknown>)[key], max);
    if (found) return found;
  }
  return undefined;
}

/** A one-line summary of what a tool wants to do, for an approval's preview:
 * the tool's name and, where it has one, its command or path. */
export function approvalPreview(tool: string, args: Record<string, unknown>): string | undefined {
  const detail = previewText(args.command ?? args.path ?? args.file_path ?? args.url ?? args.pattern) ?? previewText(args);
  return detail ? `${tool}: ${detail}` : tool;
}

/** The reply a run just wrote, newest first — the preview of a finished run.
 *
 * Ordered by `(lamport, created_at)`, the thread's own order: a positional read
 * without one has no order, and "the last thing it said" would then be whatever
 * the heap returned. */
export async function lastAssistantText(conversationId: string): Promise<string | undefined> {
  try {
    const rows = await db
      .select({ content: messages.content })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.lamport), desc(messages.createdAt))
      .limit(12);
    for (const row of rows) {
      const blocks = Array.isArray(row.content) ? (row.content as Record<string, unknown>[]) : [];
      // Newest first, so the first text block found is the newest words; a
      // tool result or an attachment block says nothing a person wants to read.
      for (const block of [...blocks].reverse()) {
        if (block.kind !== "text" || typeof block.text !== "string") continue;
        const trimmed = block.text.replace(/\s+/g, " ").trim();
        if (trimmed) return trimmed;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function conversationTitle(conversationId: string): Promise<string> {
  try {
    const rows = await db
      .select({ title: conversations.title })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    return rows[0]?.title ?? "Conversation";
  } catch {
    return "Conversation";
  }
}

/**
 * A run stopped and is waiting on a person.
 *
 * `waitKey` is the pending request's call id, which is what makes a second
 * announcement of the same question silent: the registry announces activity on
 * every change, and a mode switch under a waiting approval re-offers it.
 */
export function notifyApproval(input: {
  conversationId: string;
  tool: string;
  args: Record<string, unknown>;
  callId: string;
}): void {
  void (async () => {
    const title = await conversationTitle(input.conversationId);
    const draft: NotificationDraft = {
      trigger: "needs_you",
      conversationId: input.conversationId,
      conversationTitle: title,
      surface: "chat",
      preview: approvalPreview(input.tool, input.args),
      waitKey: input.callId,
    };
    await notify(draft, input.callId);
    await notifyNtfyOwner(draft, input.conversationId);
  })();
}

/** The same, for a `get_location` question the sender's person must answer. */
export function notifyLocationAsk(input: {
  conversationId: string;
  ask?: string;
  callId: string;
}): void {
  void (async () => {
    const title = await conversationTitle(input.conversationId);
    const draft: NotificationDraft = {
      trigger: "needs_you",
      conversationId: input.conversationId,
      conversationTitle: title,
      surface: "chat",
      preview: previewText(input.ask) ?? "The agent wants to know where you are",
      waitKey: input.callId,
    };
    await notify(draft, input.callId);
    await notifyNtfyOwner(draft, input.conversationId);
  })();
}

/**
 * A turn ended with a plan or questions the person has to answer.
 *
 * Not an approval: the run is over and nothing is parked in the registry, so
 * there is no `call_id` to dedupe on and the thread's newest message is the
 * question. `streamId` is used as the key anyway — one hand-over per run, and
 * a retry of the same run is a genuinely new question.
 */
export function notifyHandover(input: { conversationId: string; streamId: string }): void {
  void (async () => {
    const title = await conversationTitle(input.conversationId);
    const preview = await lastAssistantText(input.conversationId);
    const draft: NotificationDraft = {
      trigger: "needs_you",
      conversationId: input.conversationId,
      conversationTitle: title,
      surface: "chat",
      preview,
      waitKey: undefined,
    };
    // Keyed on the run, so a hand-over and the finish of the same run do not
    // both fire: the turn ends *complete* here, and `notifyRunFinished` skips
    // handed-over runs.
    await notify(draft, `handover:${input.streamId}`);
  })();
}

/**
 * Which runs ended their turn with a plan or questions, rather than with an
 * answer. `startRunOnRow` reads this when the stream settles: those runs have
 * already been announced as a question, and announcing them again as "finished"
 * would put the same event on every phone twice.
 *
 * Process-wide rather than in the run's own closure, because the notification
 * fires when the stream settles — after the loop has returned. Bounded like
 * `announced` in `dispatch.ts`: an entry only has to outlive its run.
 */
export const handedOverRuns = new Set<string>();
const HANDED_OVER_MAX = 2_000;

export function rememberHandover(streamId: string): void {
  handedOverRuns.add(streamId);
  if (handedOverRuns.size > HANDED_OVER_MAX) {
    for (const stale of [...handedOverRuns].slice(0, handedOverRuns.size - HANDED_OVER_MAX)) {
      handedOverRuns.delete(stale);
    }
  }
}

/**
 * A chat or agent run finished answering.
 *
 * Never called for a stop — a person who pressed Stop knows — and never for a
 * handed-over turn, which has already been announced as a question. An error is
 * not announced either: the thread carries an error row and the device that was
 * watching already has the toast, and a run nobody watched is out of scope for
 * this feature.
 */
export function notifyFinished(input: {
  conversationId: string;
  streamId: string;
  status: "complete" | "error" | "cancelled";
  handedOver: boolean;
}): void {
  if (input.status !== "complete" || input.handedOver) return;
  handedOverRuns.delete(input.streamId);
  void (async () => {
    const title = await conversationTitle(input.conversationId);
    const draft: NotificationDraft = {
      trigger: "run_finished",
      conversationId: input.conversationId,
      conversationTitle: title,
      surface: "chat",
      preview: await lastAssistantText(input.conversationId),
    };
    await notify(draft);
  })();
}

/**
 * A routine finished or failed.
 *
 * The routine's own run already went through `notifyRunFinished`'s machinery
 * for the conversation, but a routine's conversations are not listed, so its
 * draft is built here instead with the routine's name — the thing the person
 * scheduled and remembers.
 */
export function notifyRoutineFinished(input: {
  conversationId: string;
  routineName: string;
  outcome: "completed" | "failed";
  error?: string;
  ownerId: string;
}): void {
  void (async () => {
    const draft: NotificationDraft = {
      trigger: input.outcome === "completed" ? "run_finished" : "needs_you",
      conversationId: input.conversationId,
      conversationTitle: input.routineName,
      surface: "routine",
      // A failure says it failed: "Chat finished" about a run that died would
      // be the one notification that misleads.
      preview:
        input.outcome === "failed"
          ? `Routine failed: ${input.error ?? "unknown error"}`
          : await lastAssistantText(input.conversationId),
    };
    await notify(draft);
    await notifyNtfyOwner(draft, input.conversationId, input.ownerId);
  })();
}

/**
 * The ntfy copy, for the one transport that needs no credentials.
 *
 * Owner only: a shared thread's viewer has their own devices and their own
 * topics, and sending to the owner's topic about a conversation they share
 * would tell them what their share-holder already knows.
 */
async function notifyNtfyOwner(
  draft: NotificationDraft,
  conversationId: string,
  ownerId?: string,
): Promise<void> {
  const owner =
    ownerId ??
    (await db
      .select({ ownerId: conversations.ownerId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1)
      .then((rows) => rows[0]?.ownerId));
  if (!owner) return;
  await notifyNtfy(owner, draft);
}
