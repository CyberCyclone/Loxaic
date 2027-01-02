import type { Message } from '@/lib/types';

/**
 * What the newest message's live counter — "Thinking… 12s", the elapsed time
 * under a reply, the typing indicator's wait — counts from.
 *
 * It used to be the run's start for all of them. A run is a whole turn, and an
 * agent turn is many messages, one per tool iteration: fifty iterations in,
 * a reply seconds old read "Thinking… 1955s". So the counter belongs to the
 * message — its `startedAt` — and the run's start is only what it falls back
 * to: before this turn has a reply of its own (the first queue wait and
 * prefill, while the newest message is still the person's), and for a message
 * whose start nobody reported (an older server, history).
 *
 * Never earlier than the run's start, which a message of this run cannot
 * precede: that keeps a previous turn's reply, or a clock reading that
 * disagrees by a hair, from making a counter jump back.
 *
 * Null when nothing is running.
 */
export function liveCounterStart(
  newest: Pick<Message, 'role' | 'startedAt'> | undefined,
  runStartedAt: number | null | undefined,
): number | null {
  if (!runStartedAt) return null;
  if (!newest || newest.role === 'user' || newest.startedAt === undefined) return runStartedAt;
  return Math.max(newest.startedAt, runStartedAt);
}

/**
 * A reply that has nothing to show yet, which the typing indicator stands in
 * for during model load and prompt processing.
 *
 * Nothing means no thinking, no text **and no tool calls**. A reply that is
 * only a tool call — a model that calls `subagent` or `bash` without a word —
 * used to count as empty, so its card was hidden behind "Processing prompt…"
 * for as long as the tools ran, counting the whole run's age.
 */
export function isEmptyGenerating(msg: Pick<Message, 'role' | 'thinking' | 'text' | 'tools' | 'writing'> | undefined): boolean {
  return !!msg && msg.role === 'assistant' && !msg.thinking && !msg.text && !msg.tools?.length && !msg.writing;
}

/** "Writing fs_write · 12K characters": what a reply is doing between its
 * last word and the card of a call that takes minutes to write. */
export function writingLabel(writing: NonNullable<Message['writing']>): string {
  const { chars, tool } = writing;
  const size = chars < 1000 ? String(chars) : `${chars < 10_000 ? (Math.floor(chars / 100) / 10).toFixed(1) : String(Math.floor(chars / 1000))}K`;
  return `Writing ${tool} · ${size} characters`;
}

/**
 * Whether the typing indicator speaks for the newest message, so the thread
 * still says what the run is doing when the reply itself cannot.
 *
 * Before anything is written (no thinking, no text, no call made or begun) it
 * always does: that is model load and prefill, which only the indicator reports.
 *
 * A reply that has made its tool calls has their cards on screen, and while
 * its tools run the cards are the whole story: a "Processing prompt…" line
 * under a two-minute `bash` claims work that is not happening. But a run can
 * go back to waiting with that reply still the newest: an approval hands its
 * slot back and re-enters the queue, and on Chat the indicator is the only
 * place "Queued · #N" and "Loading model…" are shown. So a reply with calls
 * gets the indicator exactly while the run reports one of those, whatever it
 * wrote or thought before them. Prompt stats need no case here: `tool.call`
 * clears them, and the next request's arrive after its own `message.start`,
 * on a new, empty message.
 */
export function typingIndicatorFor(
  newest: Pick<Message, 'role' | 'thinking' | 'text' | 'tools' | 'writing'> | undefined,
  run: { queuePosition?: number | null; loadingModel?: boolean },
): boolean {
  if (!newest || newest.role === 'user') return true;
  if (newest.role !== 'assistant') return false;
  if (newest.tools?.length) return !!run.queuePosition || !!run.loadingModel;
  return !newest.thinking && !newest.text && !newest.writing;
}
