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
import { isServerNote, RUN_CONTINUE_NUDGE, type ContentBlock } from "@loxaic/types";
import { monotonicLamport } from "../streams/runs/engine.ts";
import { textOf, type AnsweredRow } from "./rewind.ts";

/** A continue that cannot be done, with the reason the person sees. */
export class ContinueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContinueError";
  }
}

export const NOTHING_TO_CONTINUE = "There is no failed reply to continue. Retry answers the message again.";

/** What a continue needs: the note the run answers, and the message whose turn
 * it carries on (its file checkpoints stay that turn's). */
export interface ContinuePoint {
  row: AnsweredRow;
  turnMessageId: string;
}

/**
 * Writes the continue note, for a caller that already holds the
 * conversation's claim. Refused unless the newest row is a failed reply: a
 * finished or stopped reply has nothing to pick up, and a message still
 * waiting for its answer is a retry's.
 */
export async function writeContinueNote(convId: string): Promise<ContinuePoint> {
  const rows = await db
    .select({ id: messages.id, lamport: messages.lamport, authorType: messages.authorType, status: messages.status })
    .from(messages)
    .where(and(eq(messages.conversationId, convId), isNull(messages.deletedAt)))
    .orderBy(desc(messages.lamport), desc(messages.createdAt))
    .limit(1);
  // Undefined on a conversation with no messages.
  const newest = rows.at(0);
  if (newest?.authorType !== "assistant" || newest.status !== "error") throw new ContinueError(NOTHING_TO_CONTINUE);
  const turnMessageId = await newestTypedId(convId);
  if (!turnMessageId) throw new ContinueError(NOTHING_TO_CONTINUE);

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
    row: { id, lamport, parentId: newest.id, text: RUN_CONTINUE_NUDGE, attachments: [] },
    turnMessageId,
  };
}

/** The newest user row a person typed: the turn a continue carries on. */
async function newestTypedId(convId: string): Promise<string | null> {
  const rows = await db
    .select({ id: messages.id, authorUserId: messages.authorUserId, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, convId), eq(messages.authorType, "user"), isNull(messages.deletedAt)))
    .orderBy(desc(messages.lamport), desc(messages.createdAt))
    .limit(50);
  const typed = rows.find((r) => !isServerNote(textOf(r.content as ContentBlock[]), r.authorUserId));
  return typed?.id ?? null;
}
