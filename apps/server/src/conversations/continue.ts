/**
 * Continue: pick up a reply that failed where it stopped (a lost connection to
 * the model, a server restart), keeping every step it finished. The opposite
 * of a retry, which removes the reply and answers the message again.
 *
 * Nothing is removed. A `RUN_CONTINUE_NUDGE` row goes after the failed reply
 * and the new run answers it, so the prompt is the failed one's plus that line
 * and the backend's prompt cache still holds almost all of it. The failed row
 * itself is never replayed (`loadHistory` reads only complete rows).
 */
import { v4 as uuid } from "uuid";
import { and, db, desc, eq, isNull } from "@loxaic/db";
import { messages } from "@loxaic/db/schema";
import { RUN_CONTINUE_NUDGE, type ContentBlock } from "@loxaic/types";
import { monotonicLamport } from "../streams/runs/engine.ts";
import { newestTyped, type AnsweredRow } from "./rewind.ts";

/** A continue that cannot be done, with the reason the person sees. */
export class ContinueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContinueError";
  }
}

export const NOTHING_TO_CONTINUE = "There is no failed reply to continue. Retry answers the message again.";
export const CANNOT_FIT = "This reply failed because the conversation is too long for the model, so continuing would fail the same way. Edit the message or compact the conversation.";

/** What a continue needs: the note the run answers, and the message whose turn
 * it carries on (its file checkpoints stay that turn's). */
export interface ContinuePoint {
  /** Nobody wrote the note: the run's `message.start` says so, as a progress
   * note's does, so a client never draws it as someone's message. */
  row: AnsweredRow & { authorUserId: null };
  turnMessageId: string;
}

/**
 * Writes the continue note, for a caller that already holds the
 * conversation's claim. Refused unless the newest row is a failed reply: a
 * finished or stopped reply has nothing to pick up, and a message still
 * waiting for its answer is a retry's. Nor one refused as too long for the
 * model's context: a continue would only fail the same way.
 */
export async function writeContinueNote(convId: string): Promise<ContinuePoint> {
  const rows = await db
    .select({
      id: messages.id,
      lamport: messages.lamport,
      authorType: messages.authorType,
      status: messages.status,
      errorCode: messages.errorCode,
    })
    .from(messages)
    .where(and(eq(messages.conversationId, convId), isNull(messages.deletedAt)))
    .orderBy(desc(messages.lamport), desc(messages.createdAt))
    .limit(1);
  // Undefined on a conversation with no messages.
  const newest = rows.at(0);
  if (newest?.authorType !== "assistant" || newest.status !== "error") throw new ContinueError(NOTHING_TO_CONTINUE);
  if (newest.errorCode === "context_cannot_fit" || newest.errorCode === "context_overflow") throw new ContinueError(CANNOT_FIT);
  const typed = await newestTyped(convId);
  if (!typed) throw new ContinueError(NOTHING_TO_CONTINUE);

  const id = uuid();
  // After every row the failed run wrote, whatever the clock says now.
  const lamport = monotonicLamport(newest.lamport);
  await db.insert(messages).values({
    id,
    conversationId: convId,
    parentId: newest.id,
    authorType: "user",
    authorUserId: null,
    origin: "server",
    lamport,
    content: [{ kind: "text", text: RUN_CONTINUE_NUDGE }] as ContentBlock[],
    status: "complete",
    createdAt: new Date(),
  });
  return {
    row: { id, lamport, parentId: newest.id, text: RUN_CONTINUE_NUDGE, attachments: [], authorUserId: null },
    turnMessageId: typed.id,
  };
}

