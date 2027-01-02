/**
 * The progress review: every so often a second model call looks at a run and
 * decides whether it is still getting somewhere. It replaced the mechanical
 * loop detector and the step-limit check-in, and it asks nobody: each review
 * decides whether the run is left alone, told to change approach, or told to
 * answer. No count of reviews decides it. A run that keeps getting somewhere is
 * never stopped, however often it was told it was going round.
 *
 * Why a model and not a rule: the run that prompted this went 91 steps over
 * eight hours without repeating a single tool call. It had its answer by step
 * seventy-five and kept re-verifying it. No count of repeats sees that; a
 * reader of its last few steps does.
 *
 * The reviewer is shown a digest, never the run's own context: a few thousand
 * tokens it can read in a minute or two on a slow local backend, where the
 * run's context can be past 150K. It holds the run's last steps, and of the
 * whole run what its todo list says, which files it changed, and what came of
 * each earlier warning. It runs beside the run on a spare inference
 * slot when the backend has one (`slotBesideRun`), and otherwise the run
 * pauses at a step boundary and lends it its own.
 *
 * Nothing here is decided by the clock alone. A slow model, or a machine this
 * run shares with other conversations and with its own reviewer, makes every
 * part of a run take longer and none of it worse, so a review waits for work
 * to look at, is waited for however long it takes, and is never told how long
 * anything took the model.
 *
 * A run nobody is watching (a sub-agent, a routine) is reviewed whatever its
 * user's settings say, and no one reply of it may run on for good
 * (`unattendedReplyChars`). An operator can cap its working time besides
 * (`unattendedRunLimitMs`).
 *
 * Everything that decides is pure and exported for the unit tests; the
 * `ProgressReviewer` class only sequences them for the engine.
 */
import {
  DEFAULT_PROGRESS_CHECK_MS,
  DEFAULT_PROGRESS_CHECK_STEPS,
  MAX_PROGRESS_CHECK_MS,
  MAX_PROGRESS_CHECK_STEPS,
  MAX_PROGRESS_REVIEW_PROMPT_CHARS,
  MIN_PROGRESS_CHECK_MS,
  MIN_PROGRESS_CHECK_STEPS,
  LOCATION_NOT_SHARED_ELSEWHERE,
  LOCATION_SHARED_ELSEWHERE,
  PLAN_ACCEPTED_MESSAGE,
  deviceIdOfProvider,
  hasUnfinishedTodos,
  isNudgeText,
  parseTodoList,
  type LocationOutcome,
  type ReviewAction,
  type ReviewMode,
  type ReviewTrigger,
  type ReviewVerdict,
  type RunReview,
  type Todo,
} from "@loxaic/types";
import { randomUUID } from "node:crypto";
import { RequestRefusedError } from "../../inference/request-refused.ts";
import { jsonbSafe } from "./jsonb-safe.ts";
import { PLAN_TOOL_NAME, SUBAGENT_TOOL_NAME } from "@loxaic/agent";
import { MAX_THINKING_BUDGET_TOKENS, streamCompletion, textOfContent, type ChatMessage, type CompletionResult, type ThinkingBudget } from "../../inference/provider.ts";
import { tryAcquireReviewLane, tryAcquireRunSlot } from "../../inference/scheduler.ts";
import { REVIEW_OUTPUT_CONTRACT } from "./review-marker.ts";

/** The reviewer's instructions when the user has not written their own. */
export const DEFAULT_REVIEW_PROMPT = [
  "You are checking on an AI agent partway through a task, to decide whether it is still making progress.",
  "You are shown its task, its todo list, the files it has changed, its most recent steps, the end of its latest thinking, and what earlier checks like this one said.",
  "",
  "Decide one of:",
  "- progressing: it is doing new, useful work towards the task.",
  "- stuck: it is repeating itself, going round in circles, retrying something that keeps failing the same way, or drifting away from the task.",
  "- finished: it already has what it needs to answer (a result, or an explanation its evidence supports) and is only re-checking, collecting more confirmation or polishing. A task that asks for work to be done is not finished while parts of that work, or items on its todo list, are not done.",
  "",
  "An agent rarely notices by itself that it is finished: each further check looks useful to it. So judge the direction, not one step. If earlier checks already said it was confirming a conclusion or gathering a last piece of evidence, and it is still confirming that same conclusion, it is finished.",
  "Judge what it has done, not how long it took: it may be on a slow machine, or one it shares. A slow step is not a fault, and few steps in a long time are not either.",
  "Reading is work when it leads somewhere: a large task needs many files read before the first is changed. Reading the same thing again, or reading on when the last check already said to start, does not.",
  "After a warning, look at what it did next. New files changed and todo items done mean it got on with the work, even if it now pauses to read or think about the next part. The same files changed over and over for the same failure do not.",
  "Sometimes you are shown a reply it is still writing, with how its thinking began, where it was half way, and where it is now. Thinking that keeps moving to new ground is progressing, however long. Thinking that has come back to the question it started from, or keeps weighing the same possibilities without settling one, is stuck; thinking that has already reached its conclusion and goes on checking it is finished. When you are told that much of its thinking repeats itself word for word, it is going round: stuck.",
  "A tool call it is still writing is judged by what it adds. A long file is long, and data, tests, markup and generated code repeat by nature: a call that goes on to new entries is progressing. One that adds only what it has already written is stuck.",
  "Waiting on something that is still running is progressing too: an agent that runs the same command to poll a build, a test run or a download is not stuck while that job is still going or its output is still changing. It is stuck only when the thing it waits for has ended or stopped moving and it keeps polling anyway.",
  "Write the reason as one sentence to the agent itself, naming what it keeps repeating, or what it already has.",
].join("\n");

// Appended after the instructions, whoever wrote them, so a tweaked prompt
// cannot break the one thing `parseVerdict` needs. The mock backend recognises
// a review request by it.
export { REVIEW_OUTPUT_CONTRACT };

/** The working time between reviews when the user has not chosen one: the
 * operator's `PROGRESS_CHECK_MS`, else 30 minutes. No lower bound, so a test
 * can set a few seconds; read at call time for the same reason. */
export function serverDefaultProgressCheckMs(): number {
  const raw = Number(process.env.PROGRESS_CHECK_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_PROGRESS_CHECK_MS) : DEFAULT_PROGRESS_CHECK_MS;
}

/** As `serverDefaultProgressCheckMs`, for steps: `PROGRESS_CHECK_STEPS`. */
export function serverDefaultProgressCheckSteps(): number {
  const raw = Number(process.env.PROGRESS_CHECK_STEPS);
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_PROGRESS_CHECK_STEPS) : DEFAULT_PROGRESS_CHECK_STEPS;
}

/**
 * The most working time a sub-agent or a routine gets, when the operator sets
 * one (`UNATTENDED_RUN_LIMIT_MS`); null, for none, when not. Past it the run is
 * told to answer, whatever its reviews said and whatever its user's settings
 * are.
 *
 * None by default: it was four hours, which a healthy run on a slow model, or
 * on a machine it shares, can need. What a run has done says whether to stop
 * it (the reviews), and a model that has gone silent is given up on for that
 * (`INFERENCE_TIMEOUT_CEILING_MS`). Not a user setting on purpose. Read at
 * call time.
 */
export function unattendedRunLimitMs(): number | null {
  const raw = Number(process.env.UNATTENDED_RUN_LIMIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * How much one reply of a run nobody is watching may write, thinking, words
 * and calls together, before it is cut: the operator's `UNATTENDED_REPLY_CHARS`,
 * else 400,000 characters, about 100,000 tokens.
 *
 * For the replies no check can reach: one going round in its answer, which
 * nothing reviews, and any reply at all on a backend with no slot to spare,
 * where a check waits for a step that never ends. Nobody is there to press
 * Stop, and every other conversation on the machine queues behind it. Work and
 * not time, so a slow model has as much room as a fast one. Read at call time,
 * so a test can make it small.
 */
export function unattendedReplyChars(): number {
  const raw = Number(process.env.UNATTENDED_REPLY_CHARS);
  return Number.isFinite(raw) && raw > 0 ? raw : 400_000;
}

/** Stored values made safe, on read as well as on write: the columns are
 * plain data. Null stays null — it means the server's default. */
export function clampProgressCheckMs(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.min(MAX_PROGRESS_CHECK_MS, Math.max(MIN_PROGRESS_CHECK_MS, Math.round(value)));
}
export function clampProgressCheckSteps(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.min(MAX_PROGRESS_CHECK_STEPS, Math.max(MIN_PROGRESS_CHECK_STEPS, Math.round(value)));
}
/** A stored prompt that is blank or too long is not used. */
export function usableReviewPrompt(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PROGRESS_REVIEW_PROMPT_CHARS) return null;
  return value;
}

/** What a run needs to know about its user's review settings, resolved. */
export interface ReviewPrefs {
  enabled: boolean;
  everyMs: number;
  everySteps: number;
  instructions: string;
}

export function resolveReviewPrefs(row: {
  progressReview?: boolean | null;
  progressCheckMs?: number | null;
  progressCheckSteps?: number | null;
  progressReviewPrompt?: string | null;
} | null | undefined): ReviewPrefs {
  return {
    enabled: row?.progressReview ?? true,
    everyMs: clampProgressCheckMs(row?.progressCheckMs) ?? serverDefaultProgressCheckMs(),
    everySteps: clampProgressCheckSteps(row?.progressCheckSteps) ?? serverDefaultProgressCheckSteps(),
    instructions: usableReviewPrompt(row?.progressReviewPrompt) ?? DEFAULT_REVIEW_PROMPT,
  };
}

/** Whether a run is reviewed at all. Its user's setting decides for a run
 * they are in; a run nobody is watching is always reviewed. */
export function reviewsOn(prefs: Pick<ReviewPrefs, "enabled">, unattended: boolean): boolean {
  return prefs.enabled || unattended;
}

interface DueInput {
  stepsSinceReview: number;
  /** Characters written since the last review, thinking, words and tool calls
   * together, a reply still being written included. */
  charsSinceReview: number;
  workedMsSinceReview: number;
  everyMs: number;
  everySteps: number;
}

/** The steps that are enough work for the time cadence to look at. */
export const TIME_REVIEW_STEPS = 10;

/**
 * Whether a run has done enough since its last review for time to make the
 * next one due: half its step cadence, `TIME_REVIEW_STEPS` at most, or as much
 * writing as a long reply. Time alone used to, and on a busy machine reviewed
 * a run after two or three steps, or while its prompt was still being read:
 * every review that then ran out of time, and the "89 minutes and 5 steps"
 * that called a run stuck, came of that.
 */
function enoughToReview(input: Pick<DueInput, "stepsSinceReview" | "charsSinceReview" | "everySteps">): boolean {
  return input.stepsSinceReview >= Math.min(TIME_REVIEW_STEPS, Math.ceil(input.everySteps / 2)) || input.charsSinceReview >= REPLY_REVIEW_CHARS;
}

/** Which cadence makes a review due, if either: `everyMs` of working time with
 * enough done in it, or `everySteps` steps since the last one. Time is named
 * when both do. */
export function reviewTrigger(input: DueInput): "time" | "steps" | null {
  if (input.workedMsSinceReview >= input.everyMs && enoughToReview(input)) return "time";
  return input.stepsSinceReview >= input.everySteps ? "steps" : null;
}

/** Whether a review is due, on either cadence. */
export function reviewDue(input: DueInput): boolean {
  return reviewTrigger(input) !== null;
}

/**
 * How much one reply may write, thinking and words together, before a review
 * looks at it while it is still being written — and again each time it has
 * written that much more.
 *
 * By size and not by time: it is what the run that prompted all this had and
 * healthy ones did not. Its replies ran to 20–93K characters of thinking with
 * nothing in them repeated word for word (so no count of repeats sees it),
 * where two long runs that were getting on with their work never wrote 8K in
 * one reply. And it is the same on a backend ten times as fast.
 */
export const REPLY_REVIEW_CHARS = 24_000;

/** Whether a reply has written enough since it was last looked at. */
export function replyReviewDue(writtenChars: number, charsAtLastLook: number): boolean {
  return writtenChars - charsAtLastLook >= REPLY_REVIEW_CHARS;
}

/**
 * How much of a cut reply's thinking, and of its words, the note that cut it
 * carries to the run's next request.
 *
 * A reply a review cuts short is stored `cancelled`, and no replay sends a
 * cancelled row. A run that only thinks therefore lost everything at each
 * note: one had written 61,786 characters of thinking when it was steered,
 * and its next request held the user's prompt and the note alone. It decided
 * the note described work it had never done, and started again from nothing.
 * The end of the thinking is where a model's conclusions are; the whole of it
 * would put back the very context the review exists to stop growing.
 */
export const CARRIED_REPLY_CHARS = 6_000;

/**
 * What a reply had got to when it was cut, for the note that cut it
 * (`progressNoteText`'s `carried`). Empty for a reply cut before its first
 * token, which adds nothing. Goes into a persisted row, so everything here is
 * a function of the reply alone.
 */
export function carriedReply(reply: { text: string; thinking: string; calls?: readonly WritingCall[] }): string {
  const end = (said: string): string => (said.length > CARRIED_REPLY_CHARS ? `[…] ${said.slice(said.length - CARRIED_REPLY_CHARS).trimStart()}` : said);
  const thinking = reply.thinking.trim();
  const text = reply.text.trim();
  const parts: string[] = [];
  if (thinking) parts.push(`Your reply was interrupted. Its thinking ended with:\n${end(thinking)}`);
  if (text) parts.push(`${thinking ? "It" : "Your reply was interrupted. It"} had written:\n${end(text)}`);
  const calls = reply.calls ?? [];
  const last = calls.at(-1);
  if (last) {
    const n = String(last.text.length);
    // Every one of them: the row that held them is never replayed, and thinking
    // that speaks of a file it was writing reads as if the file were there.
    parts.push(
      `${parts.length > 0 ? "It" : "Your reply was interrupted. It"} was writing a call to ${last.tool}, cut off after ${n} characters` +
        (calls.length === 1 ? ". That call never ran." : `, and had written ${plural(calls.length - 1, "call")} before it (${callNames(calls.slice(0, -1))}). None of them ran.`),
    );
  }
  return parts.join("\n\n");
}

/**
 * Whether an answering reply that came to nothing got at least as far as the
 * `best` one before it, for the note that closes the run. Its thinking says
 * how far: any text it has is a tool call spelled out (`answerWritten`), and a
 * long script nobody ran must not stand in for what the other reply found. The
 * text counts only when neither thought at all.
 */
export function gotAsFar(reply: { text: string; thinking: string }, best: { text: string; thinking: string }): boolean {
  const thought = reply.thinking.trim().length;
  const bestThought = best.thinking.trim().length;
  if (thought || bestThought) return thought >= bestThought;
  return reply.text.trim().length >= best.text.trim().length;
}

/**
 * How much a run told to answer may think before it has written a word: the
 * operator's `ANSWER_THINKING_CHARS`, else `REPLY_REVIEW_CHARS`, the size at
 * which any other reply is looked at. Nothing reviews the answering request
 * (the reviewer is done once it says "answer"), and one ran for 43 minutes
 * and 96,000 characters of thinking without a word of answer. Read at call
 * time, so a test can make it small.
 */
export function answerThinkingChars(): number {
  const raw = Number(process.env.ANSWER_THINKING_CHARS);
  return Number.isFinite(raw) && raw > 0 ? raw : REPLY_REVIEW_CHARS;
}

const ANSWER_CUT_SHORT = "\n\nI can't use tools any more. I'll write my final answer now, in words, from what I have.\n";
/** A token is about four characters of thinking. At six to a token the budget
 * below is spent well before the characters above it are. */
const ANSWER_CHARS_PER_TOKEN = 6;
const LAST_ANSWER_TOKENS = 256;

/**
 * The same bound, kept by the backend where it can (`StreamOptions.
 * thinkingBudget`): at the limit the thinking is ended and the model writes its
 * answer from it, where the character budget above can only cut the reply and
 * lose it. That one stays behind this, for a backend or a chat template the
 * token budget does not reach. So this follows it, whatever an operator set:
 * 4,000 tokens for its default. The last request gets just enough to choose
 * its words: it follows an answer that was thought about and never written.
 */
export function answerThinkingBudget(last: boolean): ThinkingBudget {
  const tokens = Math.min(MAX_THINKING_BUDGET_TOKENS, Math.max(1, Math.floor(answerThinkingChars() / ANSWER_CHARS_PER_TOKEN)));
  return { tokens: last ? Math.min(LAST_ANSWER_TOKENS, tokens) : tokens, message: ANSWER_CUT_SHORT };
}

/**
 * Whether the last answering request keeps the run's thinking level, `first`
 * being the reply that came to nothing, and `cut` that it was still thinking
 * when it was stopped, by us or by its backend's own length limit.
 *
 * Kept where the first reply shows its backend ended the thinking (the
 * message above is in it): the small budget will hold too, and the prompt
 * stays as it was. Otherwise nothing says the budget is kept to: an older
 * llama.cpp ignores the field, as does a chat template whose thinking it does
 * not recognise. The level is lowered as well then, unless the model cannot
 * turn thinking off and its reply ended by itself: a lower effort word can
 * sit at the head of the prompt and have a whole long conversation read
 * again, which only a reply that would not stop thinking is worth.
 */
export function keepsThinkingLevel(first: { thinking: string; cut: boolean; canTurnOff: boolean }): boolean {
  if (first.cut) return false;
  return !first.canTurnOff || first.thinking.includes(ANSWER_CUT_SHORT.trim());
}

/** The same for a review: a verdict is a few lines of judgement, and a model
 * that thinks at length over one holds up the run it is judging. */
export const REVIEW_THINKING: ThinkingBudget = { tokens: 1_000, message: "\n\nI've seen enough to decide. My verdict:\n" };

/** Whether an answering reply has thought past its budget and still said
 * nothing. Words being written are the answer, and are never overdue. */
export function answerOverdue(reply: { text: string; thinking: string }, budget: number): boolean {
  return reply.text.trim() === "" && reply.thinking.length > budget;
}

/**
 * Whether a reply's text is nothing but tool calls written out as text.
 *
 * A model told to answer with its tools switched off can write the call it
 * wanted to make instead of an answer: a real one's whole last reply was
 * `<tool_call><function=bash>…</function></tool_call>`, a script nobody ran,
 * and the run took it for the answer. Nothing parses these (with tools off no
 * backend turns them into calls), so this only recognises the shape:
 *
 * - `<tool_call>…</tool_call>` blocks, whatever is inside (Qwen and Hermes
 *   templates: JSON or `<function=…>`), any number of them;
 * - bare `<function=name>…</function>` blocks;
 * - one of either left open at the end, as a reply cut at its limit leaves it
 *   (`cutInside`);
 * - `[TOOL_CALLS]name[ARGS]{…}` and `[TOOL_CALLS][{…}]` (Mistral templates),
 *   any number of them, one cut short included.
 *
 * Any prose beside them makes the reply an answer: a sentence with a stray
 * fragment of a call is still something to read, and so is one after a call
 * whose arguments were never closed (`jsonEnd`). Not recognised, and so
 * still taken as an answer: Llama's `<|python_tag|>`, a bare JSON object
 * naming a function, and a call inside a code fence.
 */
export function onlyToolCallMarkup(text: string): boolean {
  if (text.trim() === "") return false;
  // Where each mark comes next. Looked for again only once it is passed, so a
  // mark the text does not hold is looked for once.
  const next = CALL_MARKS.map(() => -1);
  let pos = 0;
  for (;;) {
    for (const [i, mark] of CALL_MARKS.entries()) {
      if (next[i] >= pos) continue;
      const found = text.indexOf(mark, pos);
      next[i] = found < 0 ? Infinity : found;
    }
    // Whichever comes first is the call: another mark inside it is an argument.
    const at = Math.min(...next);
    const between = text.slice(pos, at).trim();
    // After a call, the start of another's mark is a reply cut inside it.
    if (between !== "") return pos > 0 && at === Infinity && CALL_MARKS.some((mark) => mark.startsWith(between));
    if (at === Infinity) return true;
    if (at === next[0]) {
      // After a call, a name with nothing behind it is the next one cut short.
      CUT_NAME.lastIndex = at + CALL_MARK.length;
      if (pos > 0 && CUT_NAME.test(text)) return true;
      pos = bracketCallEnd(text, at);
      continue;
    }
    const close = at === next[1] ? "</tool_call>" : "</function>";
    const end = text.indexOf(close, at);
    if (end < 0) return cutInside(text, at);
    pos = end + close.length;
  }
}

// These run on the server's one thread, over whatever a model wrote, so each
// reads the text once however badly formed it is. A lazy pattern does not: it
// looks for the end again from every opening that has none.

const CALL_MARK = "[TOOL_CALLS]";

const CALL_MARKS = [CALL_MARK, "<tool_call>", "<function="];

const CUT_NAME = /\s*[\w.-]+\s*$/y;

/**
 * Whether the `<tool_call>` or `<function=` call at `at`, which never closes,
 * was cut short. The other way to get one is a model that forgot the closing
 * tag and went on to its answer, which must not be lost: so what follows the
 * last part that did close (an argument, a function, its JSON) has to be more
 * of a call.
 *
 * With no such part, a `<tool_call>` is taken for cut, as other templates write
 * other things in one, and a `<function=name>` only before its arguments.
 */
function cutInside(text: string, at: number): boolean {
  let from = -1;
  for (const tag of ["</parameter>", "</function>"]) {
    const closed = text.lastIndexOf(tag);
    if (closed > at) from = Math.max(from, closed + tag.length);
  }
  if (from < 0) {
    CALL_OPEN.lastIndex = at;
    from = at + (CALL_OPEN.exec(text)?.[0].length ?? 0);
    if (text[from] === "{" || text[from] === "[") from = jsonEnd(text, from);
    else if (text.startsWith("<tool_call>", at)) return true;
  }
  const rest = text.slice(from).trim();
  return CALL_TAGS.some((tag) => tag.startsWith(rest)) || NEXT_PART.test(rest);
}
const CALL_OPEN = /(?:<tool_call>\s*)?(?:<function=[\w.-]+>\s*)?/y;
const CALL_TAGS = ["<tool_call>", "<function=", "<parameter=", "</function>", "</tool_call>"];
const NEXT_PART = /^<(?:tool_call>|(?:function|parameter)=[\w.-]*(?:>|$))/;

/** Where the `[TOOL_CALLS]` call at `at` ends. Its arguments are JSON, which
 * can hold brackets in its strings, so their end is found by reading them: a
 * pattern would stop at the first one, or run on into the prose after. */
function bracketCallEnd(text: string, at: number): number {
  // A name, a call id, `[ARGS]`: whatever stands before the arguments. A
  // word is a name only with one of those after it, or the arguments:
  // alone, it is the answer.
  CALL_HEAD.lastIndex = at + CALL_MARK.length;
  const start = CALL_HEAD.lastIndex + (CALL_HEAD.exec(text)?.[0].length ?? 0);
  return text[start] === "{" || text[start] === "[" ? jsonEnd(text, start) : start;
}
const CALL_HEAD = /\s*(?:[\w.-]+\s*(?=\[|\{))?(?:\[CALL_ID\]\s*[\w.-]*\s*|\[ARGS\]\s*)*/y;

/**
 * Where the JSON value that opens at `start` ends.
 *
 * One that never closes was cut short, and runs to the end of the text, or was
 * written wrong (a missing brace, a quote not escaped) with the answer after
 * it. The answer starts at the first line, outside a string, that opens with
 * something JSON does not, or at such a word after a closed value on the same
 * line. Failing that, it starts after the first blank line: a string that was
 * never closed takes everything after it for its own, and JSON has no raw line
 * break in one. Only failing that, because a script pasted into a string can
 * hold blank lines and still be closed.
 *
 * With no blank line either, it starts at the first line break inside the
 * string that never closed. A script pasted in and cut short looks the same,
 * and is then shown as the answer: that costs less than losing one.
 */
function jsonEnd(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  // The last character outside a string that is not blank, closing quotes too.
  let last = "";
  let afterBlank = -1;
  // The first line that starts inside the string being read.
  let inString = -1;
  let limit = text.length;
  for (let i = start; i < limit; i++) {
    const c = text[i];
    if (c === "\n") {
      let next = i + 1;
      let blank = false;
      for (; next < text.length && /\s/.test(text[next]); next++) if (text[next] === "\n") blank = true;
      if (next === text.length) break;
      if (!quoted && !continuesJson(text, next, last)) return afterBlank < 0 ? next : afterBlank;
      if (quoted && inString < 0) inString = next;
      if (blank && afterBlank < 0) {
        afterBlank = next;
        // Past here a new call ends this one, so no text is read twice.
        const mark = text.indexOf(CALL_MARK, next);
        if (mark >= 0) limit = mark;
      }
      i = next - 1;
      continue;
    }
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c.trim() === "") continue;
    // Only after a space: a quote inside a string that was not escaped closes
    // it too, with the string's next word right behind.
    if (last !== "" && '"}]'.includes(last) && /\s/.test(text[i - 1]) && !continuesJson(text, i, last)) return afterBlank < 0 ? i : afterBlank;
    last = c;
    if (c === '"') {
      quoted = true;
      inString = -1;
    } else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  if (afterBlank >= 0) return afterBlank;
  // Not where another call starts: that one would be read to the end again.
  const answer = quoted && inString >= 0 && !CALL_MARKS.some((mark) => text.startsWith(mark, inString));
  return answer ? inString : text.length;
}

/**
 * Whether what stands at `at`, at the start of a line or after a space, can
 * carry on a JSON value whose last character before it was `last`.
 *
 * An answer can open like JSON: a link, a quotation, a footnote, a bare
 * number. So this looks one token further, and at what came before: after a
 * finished value only a separator or a closing bracket belongs. Two things a
 * model leaves the comma out before are let through there, a key and an
 * object, so an answer that is itself JSON is still taken for more of the call.
 */
function continuesJson(text: string, at: number, last: string): boolean {
  if (text.startsWith(CALL_MARK, at)) return false;
  const finished = !"{[,:".includes(last);
  const followedBy = (what: RegExp, from: number): boolean => {
    what.lastIndex = from;
    return what.test(text);
  };
  switch (text[at]) {
    case "}":
    case "]":
      return true;
    case ",":
    case ":":
      return followedBy(JSON_NEXT, at + 1);
    case "[":
      return !finished && followedBy(JSON_NEXT, at + 1);
    case "{":
      return followedBy(JSON_KEY, at + 1);
    case '"': {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      // Never closed: cut short.
      if (end >= text.length) return true;
      return followedBy(finished ? AFTER_KEY : AFTER_STRING, end + 1);
    }
    default:
      return !finished && followedBy(JSON_SCALAR, at);
  }
}
// Each allows for the text having been cut there.
const JSON_NEXT = /\s*(?:["{}[\]]|-?\d|(?:true|false|null)\b|$)/y;
const JSON_KEY = /\s*(?:["}]|$)/y;
const AFTER_KEY = /\s*[:}\]]/y;
const AFTER_STRING = /\s*(?:[,:}\]]|$)/y;
const JSON_SCALAR = /(?:-?\d[\d.eE+-]*|true|false|null)(?=\s*(?:[,}\]]|$))/y;

/** Whether an answering reply wrote an answer: words, and not only a tool
 * call spelled out. */
export function answerWritten(text: string): boolean {
  return text.trim() !== "" && !onlyToolCallMarkup(text);
}

/** The reason on the note that asks, one last time, for an answer. */
export const ANSWER_UNWRITTEN_REASON = "You were asked for your final answer and have not written one.";

/** The context past which a review in the run's own slot waits for the time
 * cadence. */
export const PAUSED_STEP_REVIEW_MAX_CONTEXT = 32_000;

/**
 * Whether a review that has to borrow the run's own slot is worth it.
 *
 * On a backend with one slot the review's prompt takes the slot the run's
 * cached context was in, so the run's next request reads its whole context
 * again: minutes, at 150K tokens. Paying that every `everySteps` steps would
 * cost a fast run more than the review saves, so past a modest context only
 * the time cadence pauses a run. A review on a spare slot costs nothing of
 * the kind and is never held back.
 */
export function worthPausingFor(trigger: "time" | "steps", contextTokens: number | null): boolean {
  return trigger === "time" || contextTokens === null || contextTokens <= PAUSED_STEP_REVIEW_MAX_CONTEXT;
}

/** One finished step, as the digest describes it. */
export interface DigestStep {
  /** `notStarted`: refused, denied or skipped, so it did nothing at all.
   * `location`: how a location call ended, from its result's `device`. */
  calls: { tool: string; args: string; result: string; ok: boolean; notStarted?: boolean; location?: LocationOutcome }[];
  /** How long its tools ran, less every wait for a person or a slot. Never the
   * model's own time, which says how fast the machine is. */
  toolMs: number;
  thinkingChars: number;
  completionTokens: number | null;
}

/** How many recent steps the digest shows. */
export const DIGEST_STEPS = 10;
// The whole task section; its parts (reviewTask) come to less.
const TASK_CHARS = 7_500;
const LATEST_ASK_CHARS = 2_000;
// A message that accepts a plan is that sentence alone, so it invokes no skill:
// one of these two at most.
const PLAN_CHARS = 4_000;
const SKILL_CHARS = 3_500;
const FIRST_SKILL_CHARS = 300;
const FIRST_ASK_CHARS = 1_000;
const ARGS_CHARS = 300;
const RESULT_CHARS = 300;
const TEXT_CHARS = 1_500;
const THINKING_CHARS = 4_000;
const PAST_REASON_CHARS = 300;
const REPLY_START_CHARS = 1_200;
const REPLY_MIDDLE_CHARS = 1_200;
const REPLY_END_CHARS = 3_000;
const CALL_START_CHARS = 1_000;
const CALL_END_CHARS = 2_000;
const EARLIER_CALLS_SHOWN = 8;

/** Head and tail of a long string, so both the ask and its end survive. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 5) / 2);
  return `${text.slice(0, half)} […] ${text.slice(text.length - half)}`;
}

function minutes(ms: number): string {
  const m = ms / 60_000;
  if (m >= 90) return `${(m / 60).toFixed(1)} h`;
  return m < 1 ? `${String(Math.round(ms / 1000))} s` : `${m.toFixed(m < 10 ? 1 : 0)} min`;
}

/** A tool call a reply is still writing: the tool, and its arguments so far. */
export interface WritingCall {
  /** As `toolLabel` gives it. */
  tool: string;
  text: string;
}

/**
 * A tool's name as a model wrote it, fit to be said: in the thread, to the
 * reviewer and in a note that every later turn replays. It has not been looked
 * up yet, and comes from whatever serves the model, someone else's device
 * included, so it is held to one short word.
 */
export function toolLabel(name: string): string {
  return name.replace(/[^\w.:/-]+/g, "_").slice(0, 100) || "a tool";
}

/** Calls by name, the first few. */
function callNames(calls: readonly WritingCall[]): string {
  const SHOWN = 8;
  return calls.slice(0, SHOWN).map((c) => c.tool).join(", ") + (calls.length > SHOWN ? ` and ${String(calls.length - SHOWN)} more` : "");
}

/** What a run has to show for itself so far, beyond its last few steps. */
export interface RunWork {
  /** Steps finished. */
  step: number;
  /** Tokens written in those steps; null when the backend never said. */
  tokens: number | null;
  /** The newest todo list, or null for none. */
  todos: readonly Todo[] | null;
  /** That list is from an earlier turn: this run has not written one. */
  todosInherited?: boolean;
  /** Todo items it has finished, counted as each was: a list written anew can
   * hold fewer done than the one before it. */
  finished: number;
  /** Every file it changed with its file tools: the steps that did. */
  files: ReadonlyMap<string, readonly number[]>;
  /** The step of every shell command and of every sub-agent it ran. What those
   * changed is not known here. */
  shell: readonly number[];
  subagents: readonly number[];
}

/** Todo items done. */
export function todosDone(todos: readonly Todo[] | null): number {
  return todos?.filter((t) => t.status === "completed").length ?? 0;
}

/** Files first changed after step `from`, up to step `to`. */
function newFiles(files: RunWork["files"], from: number, to = Infinity): string[] {
  return [...files].filter(([, steps]) => steps[0] > from && steps[0] <= to).map(([path]) => path);
}

/** A review this run has already had, as the next one is told about it. */
export interface PastReview {
  /** The steps the run had finished when it ended, and the todo items; or when
   * the run was given its decision, if that came later. */
  step: number;
  done: number;
  verdict: ReviewVerdict | null;
  /** What the run was told, once it was: a decision can be withdrawn while it
   * waits. */
  action: ReviewAction;
  reason?: string;
}

/** How many earlier reviews the digest carries. */
export const DIGEST_PAST_REVIEWS = 5;

/** One message of the run's history, as far as the task needs it. */
export interface TaskEntry {
  role: string;
  text: string;
  /** The plan, when this is the assistant's `propose_plan` call. */
  plan?: string;
  /** The instructions of the skill this message invoked ("/name"). */
  skill?: string;
}

/** What a person sent in one message, apart from the notices ahead of it. */
export interface TypedMessage {
  text: string;
  skill?: string;
}

/** What was typed, or for a message of files alone, their names: it is an ask
 * like any other, and the newest one. */
export function typedText(text: string, attachments: readonly { name?: string }[]): string {
  if (text.trim() !== "" || attachments.length === 0) return text;
  const names = attachments.slice(0, 10).map((a) => (a.name?.trim() ? pathName(a.name) : "an unnamed file"));
  return `(No words, only ${plural(attachments.length, "attachment")}: ${names.join(", ")}${attachments.length > names.length ? ", and more" : ""})`;
}

/** A run's history, as `reviewTask` reads it. `typed` is what each message
 * says without what Loxaic put ahead of it (`loadHistory`). */
export function taskEntries(messages: readonly ChatMessage[], typed: ReadonlyMap<ChatMessage, TypedMessage> = new Map()): TaskEntry[] {
  return messages.map((m) => {
    if (m.role === "assistant") {
      const call = m.tool_calls?.find((c) => c.function.name === PLAN_TOOL_NAME);
      let plan: string | undefined;
      try {
        const args: unknown = call ? JSON.parse(call.function.arguments) : null;
        const said = (args as { plan?: unknown } | null)?.plan;
        if (typeof said === "string") plan = said;
      } catch {
        // Arguments that are not JSON carry no plan.
      }
      return { role: m.role, text: m.content ?? "", ...(plan ? { plan } : {}) };
    }
    if (m.role !== "user") return { role: m.role, text: m.content };
    const said = typed.get(m);
    return { role: m.role, text: said?.text ?? textOfContent(m.content), ...(said?.skill ? { skill: said.skill } : {}) };
  });
}

/**
 * What the run was asked to do, for the reviewer: the newest thing a person
 * typed — never a note the server wrote into the run — with what that message
 * leans on. "I accept this plan" says nothing without the plan, and "yes, go
 * on" nothing without the request it answers, so the accepted plan and the
 * conversation's first request ride along. "/audit" says nothing without what
 * that skill asks for, so its instructions do too. Bounded part by part.
 *
 * An entry's text is what was typed and nothing Loxaic put ahead of it (the
 * time, a notice, a skill's instructions): an acceptance is recognised by it.
 */
export function reviewTask(entries: readonly TaskEntry[]): string {
  const typed = entries.filter((e) => e.role === "user" && e.text.trim() !== "" && !isNudgeText(e.text));
  const latest = typed.at(-1);
  if (!latest) return "";
  // Set off line by line: a skill can come with a repository, and a heading in
  // it must not read as a section of the digest.
  const skill = (text: string, max: number): string => `The skill that message invokes says:\n${quotedProse(clip(text.trim(), max))}`;
  const parts = [clip(latest.text.trim(), LATEST_ASK_CHARS)];
  if (latest.skill?.trim()) parts.push(skill(latest.skill, SKILL_CHARS));
  if (latest.text.trim() === PLAN_ACCEPTED_MESSAGE) {
    const plan = entries.slice(0, entries.indexOf(latest)).reverse().find((e) => e.plan?.trim())?.plan;
    // The agent's own words, like the rest of what it wrote.
    if (plan) parts.push(`The plan that message accepts:\n${quotedProse(clip(plan.trim(), PLAN_CHARS))}`);
  }
  const first = typed[0];
  if (first !== latest) {
    parts.push(`What the user first asked in this conversation:\n${clip(first.text.trim(), FIRST_ASK_CHARS)}`);
    if (first.skill?.trim()) parts.push(skill(first.skill, FIRST_SKILL_CHARS));
  }
  return parts.join("\n\n");
}

/**
 * How much of a text repeats, word for word, something earlier in the same
 * text: the share of its eight-word runs already seen. A reply that goes
 * round in the same paragraphs scores high; real thinking, however long,
 * scored 0 to 1% on every reply of the run this was measured on.
 */
export function repeatedShare(text: string): number {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const RUN = 8;
  if (words.length < RUN * 10) return 0;
  const seen = new Set<string>();
  let repeats = 0;
  for (let i = 0; i + RUN <= words.length; i++) {
    const run = words.slice(i, i + RUN).join(" ");
    if (seen.has(run)) repeats += 1;
    else seen.add(run);
  }
  return repeats / (words.length - RUN + 1);
}

/** The share past which the digest says so. */
const REPEATED_SHARE_SHOWN = 0.1;

/** The most of a todo list, and of the files changed, that the digest names. */
const TODOS_SHOWN = 20;
const FILES_SHOWN = 20;
const NAME_CHARS = 140;
const UNLISTED = "what its shell commands and sub-agents changed is not listed";

const plural = (n: number, one: string): string => `${String(n)} ${one}${n === 1 ? "" : "s"}`;

/** A file's name in the digest: quoted, on one line. Whoever made the file chose
 * it, and it can hold line breaks and words of its own. */
function pathName(path: string): string {
  return quoted(clip(path.replace(/\s+/g, " ").trim(), NAME_CHARS));
}

/** The files of a list by name, as many as are shown. */
function named(paths: readonly string[], most: number): string {
  const more = paths.length - most;
  return paths.slice(0, most).map(pathName).join(", ") + (more > 0 ? ` and ${String(more)} more` : "");
}

/** What a run did between a warning and the review after it. */
function whatFollowed(work: RunWork, from: PastReview, to: { step: number; done: number }): string {
  const fresh = newFiles(work.files, from.step, to.step);
  const within = (n: number): boolean => n > from.step && n <= to.step;
  const again = [...work.files].filter(([path, steps]) => !fresh.includes(path) && steps.some(within)).length;
  // Said beside "no new file": work done this way is work all the same.
  const unseen = [
    [work.shell.filter(within).length, "shell command"],
    [work.subagents.filter(within).length, "sub-agent"],
  ] as const;
  const ran = unseen.flatMap(([n, what]) => (n > 0 ? [plural(n, what)] : []));
  const parts = [
    fresh.length > 0 ? `${plural(fresh.length, "file")} changed for the first time (${named(fresh, 6)})` : "no new file changed with its file tools",
    ...(again > 0 ? [`${plural(again, "file")} changed before changed again`] : []),
    to.done > from.done ? `${plural(to.done - from.done, "todo item")} done` : "no todo item done",
    ...(ran.length > 0 ? [`it also ran ${ran.join(" and ")}, and what those changed is not known here`] : []),
  ];
  return `${plural(to.step - from.step, "step")}: ${parts.join("; ")}`;
}

/** A call's result as the digest has it. Everyone who can read the conversation
 * can open a review's digest, and the thread hides a location result from all
 * but its sender. What the run goes on to say of the place is left: they read
 * that in the thread too. A call that failed before it was a location call
 * (the run has no such tool) keeps its own words, as it does there. */
function resultForReview(call: DigestStep["calls"][number]): string {
  if (!call.location) return call.result;
  return call.location === "shared" ? LOCATION_SHARED_ELSEWHERE : LOCATION_NOT_SHARED_ELSEWHERE;
}

/** Everything a model may read as the start of a new line. */
const LINE_BREAKS = /[\n\r\v\f\u0085\u2028\u2029]+/;

/** Words inside the digest that are not Loxaic's own, marked off. The marks
 * themselves are taken out of the text, so it cannot close its own quote, and
 * it is put on one line, so nothing in it can stand as a heading or an entry
 * of the digest: an agent that repeats a page it read writes the page's words.
 * Only its line breaks go. A file being written keeps its indentation: squeezed,
 * a real reviewer took a healthy data file for a loop far more often. */
function quoted(text: string): string {
  const line = text.split(LINE_BREAKS).map((l) => l.trim()).filter(Boolean).join(" ");
  return `«${line.replace(/[«»]/g, "'")}»`;
}

/** The run's own prose, marked off as `quoted` does but left in its paragraphs:
 * every line opens with a mark, so none can stand as a heading or an entry.
 * Run together on one line, a real reviewer stopped a run well before it had
 * when it could see the paragraphs. `cut` says which end is not the text's own. */
function quotedProse(text: string, cut: { before?: boolean; after?: boolean } = {}): string {
  const lines = text.replace(/[«»]/g, "'").trim().split(LINE_BREAKS).map((l) => l.trimEnd()).filter(Boolean);
  return `${cut.before ? "[…] " : ""}«${lines.join("\n")}»${cut.after ? " […]" : ""}`.replace(/^/gm, "> ");
}

/**
 * What the reviewer reads. Bounded whatever the run did: every part has its
 * own budget, so a run at 180K tokens still yields a digest of a few thousand.
 * What the run wrote and what its tools gave back is quoted, never bare: a web
 * page, a file or whatever serves the model can have worded it (see
 * REVIEW_OUTPUT_CONTRACT).
 */
export function reviewDigest(input: {
  task: string;
  subagent: boolean;
  steps: readonly DigestStep[];
  work: RunWork;
  lastText: string;
  thinkingTail: string;
  contextTokens: number | null;
  /** What earlier reviews of this run said, oldest first. A reviewer shown
   * only the latest steps calls a run that has been "checking one last thing"
   * for hours progressing every single time; its own earlier words are what
   * let it see that. */
  earlier: readonly PastReview[];
  /** The reply being written right now, for a review taken mid-reply: how
   * long it has been going, and everything it has thought and said so far. */
  inFlight?: { text: string; thinking: string; calls?: readonly WritingCall[] } | null;
}): string {
  const { work } = input;
  const out: string[] = [];
  out.push(
    input.subagent
      ? "## Task (handed to this agent by another agent, which is waiting for its report)"
      : "## Task (the user's latest message)",
  );
  // A person's words stand as they are. A sub-agent's task is another agent's,
  // and can repeat a page that one read.
  const task = clip(input.task.trim(), TASK_CHARS);
  out.push(task ? (input.subagent ? quotedProse(task) : task) : "(empty)");
  out.push("");
  out.push("## So far");
  // Work, never minutes: how long a run took says as much about the machine as
  // about the run, and a reviewer told of two hours counts them against it.
  out.push(`- ${plural(work.step, "step")} done${work.tokens !== null ? `, about ${String(work.tokens)} tokens written` : ""}`);
  if (input.contextTokens != null) out.push(`- context: about ${String(input.contextTokens)} tokens`);
  if (work.todos && work.todos.length > 0) {
    out.push(`- ${work.todosInherited ? "a todo list left from an earlier message, which may have nothing to do with this task" : "its todo list"}, ${String(todosDone(work.todos))} of ${String(work.todos.length)} done:`);
    for (const t of work.todos.slice(0, TODOS_SHOWN)) out.push(`  - [${t.status}] ${quoted(clip(t.text.replace(/\s+/g, " ").trim(), NAME_CHARS))}`);
    if (work.todos.length > TODOS_SHOWN) out.push(`  - and ${String(work.todos.length - TODOS_SHOWN)} more`);
  }
  if (work.files.size > 0) {
    // Newest last, so a long list keeps what the run is on now.
    const files = [...work.files].slice(-FILES_SHOWN);
    out.push(`- files changed with its file tools, ${String(work.files.size)} (${UNLISTED}):`);
    if (work.files.size > files.length) out.push(`  - ${String(work.files.size - files.length)} earlier ones`);
    for (const [path, at] of files) out.push(`  - ${pathName(path)} (${at.length === 1 ? `step ${String(at[0])}` : `${String(at.length)} times, steps ${String(at[0])} to ${String(at.at(-1))}`})`);
  } else out.push(`- no file changed with its file tools (${UNLISTED})`);
  out.push("");
  const earlier = input.earlier.slice(-DIGEST_PAST_REVIEWS);
  if (earlier.length > 0) {
    out.push("## Earlier checks on this run, oldest first");
    // A reason is the reviewer's own, but written right after reading pages and
    // tool output that can have worded it: bare, it would read as Loxaic's record.
    earlier.forEach((past, i) => {
      const told = past.action === "steer" ? ", redirected" : past.action === "answer" ? ", stopped" : "";
      out.push(
        `- after step ${String(past.step)}: ${past.verdict ?? "the check failed"}${told}` + (past.reason ? ` — ${quoted(clip(past.reason, PAST_REASON_CHARS))}` : ""),
      );
      if (past.action !== "steer") return;
      // One that failed looked at nothing, so what followed runs on past it.
      const after = earlier.slice(i + 1);
      const next = after.find((p) => p.verdict !== null);
      const until = !next ? "Since then" : next === after[0] ? "Before the next check" : "Before the next check that gave a verdict";
      out.push(`  ${until}, ${whatFollowed(work, past, next ?? { step: work.step, done: work.finished })}.`);
    });
    out.push("");
  }
  const recent = input.steps.slice(-DIGEST_STEPS);
  const first = work.step - recent.length + 1;
  out.push(`## Its last ${String(recent.length)} steps, oldest first (what its tools were given and gave back is quoted in «»)`);
  recent.forEach((step, i) => {
    const tokens = step.completionTokens != null ? `, wrote ${String(step.completionTokens)} tokens` : "";
    out.push(`### Step ${String(first + i)} (${String(step.thinkingChars)} characters of thinking${tokens}, its tools took ${minutes(step.toolMs)})`);
    if (step.calls.length === 0) out.push("(no tool calls)");
    for (const call of step.calls) {
      out.push(`- ${toolLabel(call.tool)} ${quoted(clip(call.args.replace(/\s+/g, " ").trim(), ARGS_CHARS))}`);
      out.push(`  ${call.ok ? "ok" : "failed"}: ${quoted(clip(call.result.replace(/\s+/g, " ").trim(), RESULT_CHARS))}`);
    }
  });
  const live = input.inFlight;
  const said = live?.text.trim() ? live.text : input.lastText;
  if (said.trim()) {
    out.push("");
    out.push("## Its latest words to the user");
    out.push(quotedProse(clip(said.trim(), TEXT_CHARS)));
  }
  if (live) {
    // A reply can go round in its own thinking for an hour without calling a
    // tool, and without a sentence of it repeated. Its end alone looks like
    // work; its start, middle and end side by side show whether it has moved.
    const t = live.thinking.trim();
    const call = live.calls?.at(-1);
    const before = live.calls?.slice(0, -1) ?? [];
    out.push("");
    out.push(
      `## The reply it is writing now: step ${String(work.step + 1)}, ` +
        `${String(t.length)} characters of thinking, ${call ? `now writing a call to ${call.tool}` : "no tool call yet"}` +
        (before.length > 0 ? `, after ${plural(before.length, "call")} in the same reply, none of them run yet` : ""),
    );
    // Three excerpts can each land on different words of a reply that is
    // going round between two paragraphs; this cannot.
    const repeated = repeatedShare(t);
    if (repeated >= REPEATED_SHARE_SHOWN) {
      out.push(`${String(Math.round(repeated * 100))}% of this reply repeats, word for word, something it wrote earlier in the same reply.`);
    }
    if (t.length <= REPLY_START_CHARS + REPLY_MIDDLE_CHARS + REPLY_END_CHARS) {
      out.push(t ? quotedProse(t) : "(nothing yet)");
    } else {
      const mid = Math.floor((t.length - REPLY_MIDDLE_CHARS) / 2);
      out.push("### How its thinking began");
      out.push(quotedProse(t.slice(0, REPLY_START_CHARS), { after: true }));
      out.push("### Its thinking half way through");
      out.push(quotedProse(t.slice(mid, mid + REPLY_MIDDLE_CHARS), { before: true, after: true }));
      out.push("### Its thinking now");
      out.push(quotedProse(t.slice(t.length - REPLY_END_CHARS), { before: true }));
    }
    if (before.length > 0) {
      out.push("### The calls it wrote earlier in the same reply, none of them run yet");
      if (before.length > EARLIER_CALLS_SHOWN) out.push(`- ${String(before.length - EARLIER_CALLS_SHOWN)} earlier ones`);
      for (const c of before.slice(-EARLIER_CALLS_SHOWN)) out.push(`- ${c.tool}, ${String(c.text.length)} characters: ${quoted(clip(c.text, ARGS_CHARS))}`);
    }
    if (call) {
      // A long file is long; a call that never ends goes on saying the same.
      const c = call.text;
      const again = repeatedShare(c);
      out.push(`### The call it is writing: ${call.tool}, ${String(c.length)} characters of arguments so far, not run`);
      if (again >= REPEATED_SHARE_SHOWN) {
        // Said with what it can mean: given the figure alone, a real reviewer
        // cut a fixtures file that was 60% repeats every time it was asked.
        out.push(
          `${String(Math.round(again * 100))}% of it repeats, word for word, something earlier in the same call. ` +
            "Data, tests and markup do that too, with each entry a new one: that is progress. It is going round only if what it adds is nothing new.",
        );
      }
      out.push(c.length <= CALL_START_CHARS + CALL_END_CHARS ? quoted(c) : `${quoted(c.slice(0, CALL_START_CHARS))} […] ${quoted(c.slice(c.length - CALL_END_CHARS))}`);
    }
  } else if (input.thinkingTail.trim()) {
    out.push("");
    out.push("## The end of its latest thinking");
    const t = input.thinkingTail.trim();
    out.push(t.length > THINKING_CHARS ? quotedProse(t.slice(t.length - THINKING_CHARS), { before: true }) : quotedProse(t));
  }
  // Last, below everything the run wrote. A made-up record of redirects in its
  // thinking was believed by a real reviewer 13 times in 16 while the only true
  // one stood above it, and once in 16 with this below.
  const redirects = earlier.filter((past) => past.action === "steer").length;
  out.push("", "## End of the record");
  out.push(
    earlier.length === 0
      ? "This is the first check of this run: it has never been redirected."
      : `Of the earlier checks listed above, ${redirects === 0 ? "none" : String(redirects)} redirected it.`,
  );
  return out.join("\n");
}

/** The request a review sends: the instructions, then the fixed contract. Made
 * safe here because the digest is cut to size in many places, and a cut through
 * an emoji leaves half of one, which a backend's JSON parser refuses. */
export function reviewMessages(instructions: string, digest: string): ChatMessage[] {
  return [
    { role: "system", content: `${instructions.trim()}\n\n${REVIEW_OUTPUT_CONTRACT}` },
    { role: "user", content: jsonbSafe(digest) },
  ];
}

const VERDICTS: readonly ReviewVerdict[] = ["progressing", "stuck", "finished"];

/** What a reviewer wants done with the run: see `REVIEW_OUTPUT_CONTRACT`. */
export type ReviewNext = "continue" | "redirect" | "stop";
const NEXTS: readonly ReviewNext[] = ["continue", "redirect", "stop"];

/** A reviewer's reply, read. `next` is absent when it did not say, or was cut
 * off before it did. */
export interface ReadVerdict {
  verdict: ReviewVerdict;
  reason: string;
  next?: ReviewNext;
}

function readNext(value: unknown): { next?: ReviewNext } {
  const next = NEXTS.find((n) => typeof value === "string" && n === value.trim().toLowerCase());
  return next ? { next } : {};
}

/** Reasoning a backend left inline, taken out: closed `<think>` blocks, then
 * whatever comes before a stray closing tag or after a stray opening one. */
function withoutThinking(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, " ");
  const close = out.toLowerCase().lastIndexOf("</think>");
  if (close >= 0) out = out.slice(close + "</think>".length);
  const open = out.toLowerCase().indexOf("<think>");
  if (open >= 0) out = out.slice(0, open);
  return out;
}

/**
 * The reviewer's reply, read: the JSON object bare, fenced, among other
 * words, or cut short. Where the reply holds several, the last one is the
 * answer — a model that restates the format or reasons aloud first puts its
 * verdict at the end. Anything else is no verdict.
 */
export function parseVerdict(text: string): ReadVerdict | null {
  const body = withoutThinking(text);
  const candidates: string[] = [];
  // Most specific first: an object that names a verdict and nests nothing.
  candidates.push(...[...body.matchAll(/\{[^{}]*"verdict"[^{}]*\}/g)].map((m) => m[0]).reverse());
  candidates.push(...[...body.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse());
  const first = body.indexOf("{");
  const last = body.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(body.slice(first, last + 1));
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as { verdict?: unknown; reason?: unknown; next?: unknown };
      const verdict = typeof parsed.verdict === "string" ? parsed.verdict.trim().toLowerCase() : "";
      if (!(VERDICTS as readonly string[]).includes(verdict)) continue;
      const reason = typeof parsed.reason === "string" ? onOneLine(parsed.reason).slice(0, 500) : "";
      return { verdict: verdict as ReviewVerdict, reason, ...readNext(parsed.next) };
    } catch {
      // Try the next candidate.
    }
  }
  // A reply cut off before its closing brace or quote: a real model not held
  // to a schema ended one review in twenty that way (Qwen3.8 Flash-Next),
  // having said everything that matters. The fields are read where they stand.
  const verdict = [...body.matchAll(/"verdict"\s*:\s*"(progressing|stuck|finished)"/gi)].at(-1)?.[1].toLowerCase();
  if (!verdict) return null;
  const said = [...body.matchAll(/"reason"\s*:\s*"((?:[^"\\]|\\.)*)/g)].at(-1)?.[1] ?? "";
  let reason = said;
  try {
    reason = JSON.parse(`"${said.replace(/\\$/, "")}"`) as string;
  } catch {
    // Escapes that do not parse stay as they were written.
  }
  const next = [...body.matchAll(/"next"\s*:\s*"(\w+)"/gi)].at(-1)?.[1];
  return { verdict: verdict as ReviewVerdict, reason: onOneLine(reason).slice(0, 500), ...readNext(next) };
}

/** A reviewer's reason, as later digests list it: no line of it may stand as an
 * entry there. \s has every break but U+0085. */
function onOneLine(reason: string): string {
  return reason.replace(/[\s\u0085]+/g, " ").trim();
}

/**
 * What a review does to its run: what the reviewer chose, within one bound.
 *
 * The reviewer decides, and no count of earlier reviews does. A run used to be
 * stopped by the second bad verdict in a row, whatever it had done since the
 * first: one was, with four new files written after its warning.
 *
 * `stop` is the one choice that cannot be taken back, so the run must have been
 * redirected, with no check since that found it getting on (`warned`): on a
 * real model the same reply was called finished in one sample and progressing
 * in another, and one wrong verdict must cost a note, never the work. Otherwise
 * it is redirected instead.
 *
 * And neither is done, the first time, to a run with something new to show since
 * the review was asked for: see `ProgressReviewer.late`.
 *
 * A review that failed says nothing about the run and does nothing to it. The
 * same for a sub-agent, whose parent waits: a report cut short because a
 * backend was busy is not worth more than the work it cut.
 */
export function reviewOutcome(input: { read: ReadVerdict | null; warned: boolean }): ReviewAction {
  const { read } = input;
  if (!read || read.verdict === "progressing" || read.next === "continue") return "none";
  return read.next === "stop" && input.warned ? "answer" : "steer";
}

/** The verdict as a schema, for a backend that will hold the reply to one. */
export const VERDICT_SCHEMA = {
  name: "progress_verdict",
  schema: {
    type: "object",
    // In this order, which a constrained backend writes them in: what to do is
    // chosen after the reason for it.
    properties: { verdict: { type: "string", enum: [...VERDICTS] }, reason: { type: "string" }, next: { type: "string", enum: [...NEXTS] } },
    required: ["verdict", "reason", "next"],
    additionalProperties: false,
  },
};

/** The reviewer's token budget. Room for a model that cannot be told not to
 * think to do so and still answer; a model that can answers in a few dozen. */
const REVIEW_MAX_TOKENS = 4_000;
/** The most a review is read for, in characters, every event counting for one
 * at least. The budget above is only asked for: a backend, or someone's device,
 * that does not keep to it would otherwise hold the run, or its next check, for
 * good. Sixteen characters to a token, which no reply that kept to it reaches. */
const REVIEW_MAX_READ = REVIEW_MAX_TOKENS * 16;
/** How soon a backend that will not take a request says so, where its error
 * does not say that is what it is. */
const REFUSED_WITHIN_MS = 60_000;
/** The most reviews in a row a chosen model that keeps failing sits out. */
const MOST_SAT_OUT = 8;
/** Why a pause was ended, where its check still has to say so. */
const SWITCHED_OFF = "switched off";

/**
 * Sends one review and reads its verdict. `read` is null for no verdict: the
 * request failed, or the reply could not be read. It is waited for however long
 * it takes: how much it may write is what ends it (`REVIEW_MAX_TOKENS`, and
 * `REVIEW_MAX_READ` behind that), at any speed, and one starved by another
 * conversation on its machine is late and not wrong.
 * `result` is the finished request, for its usage record. Never throws.
 */
export async function reviewRun(input: {
  userId?: string;
  model: string;
  messages: ChatMessage[];
  thinking: Record<string, unknown>;
  /** See `ReviewModel.capsThinking`. */
  capsThinking?: boolean;
  signal: AbortSignal;
}): Promise<{ read: ReadVerdict | null; result: CompletionResult | null }> {
  const { signal } = input;
  let text = "";
  let reasoning = "";
  let result: CompletionResult | null = null;
  // Asked for under a schema first. Told only in words to reply in JSON, a
  // real model (Qwen3.8 Flash-Next, 137 reviews of real runs) left off the
  // closing brace 7 times and answered in prose 4; held to the schema it gave
  // a whole verdict 64 times in 64. A backend that refuses the field is asked
  // once more without it.
  for (const constrained of [true, false]) {
    const askedAt = Date.now();
    let taken = 0;
    text = "";
    reasoning = "";
    try {
      // No `conversationId`: this is not the conversation's next turn, and
      // must neither restore its saved cache nor be mistaken for it.
      for await (const event of streamCompletion(input.model, input.messages, {
        signal,
        thinking: input.thinking,
        maxTokens: REVIEW_MAX_TOKENS,
        ...(input.capsThinking ? { thinkingBudget: REVIEW_THINKING } : {}),
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(constrained ? { jsonSchema: VERDICT_SCHEMA } : {}),
      })) {
        if (event.type === "delta") text += event.content;
        else if (event.type === "thinking") reasoning += event.content;
        else if (event.type === "done") {
          result = event.result;
          text = event.result.content || text;
        }
        taken += Math.max(1, event.type === "delta" || event.type === "thinking" ? event.content.length : 0);
        // Leaving the loop ends the request.
        if (taken > REVIEW_MAX_READ && !result) {
          console.warn(`progress review failed: ${input.model} wrote far past the ${String(REVIEW_MAX_TOKENS)} tokens it was given`);
          return { read: null, result };
        }
      }
      break;
    } catch (err) {
      if (signal.aborted) return { read: null, result };
      // A backend that had to load the model first can refuse late, and says
      // so. Any other failure is taken for a refusal only when it came at once:
      // one that had been working would only work on it again.
      if (constrained && (err instanceof RequestRefusedError || Date.now() - askedAt < REFUSED_WITHIN_MS)) continue;
      console.warn(`progress review failed: ${(err as Error).message}`);
      return { read: null, result };
    }
  }
  // A model that put its whole answer in its reasoning still answered.
  return { read: parseVerdict(text) ?? parseVerdict(reasoning), result };
}

/** What the engine is handed to act on. */
export interface ReviewDecision {
  verdict: ReviewVerdict | null;
  reason: string;
  action: ReviewAction;
  /** A limit and not a verdict (the working-time ceiling, or a reply cut for
   * its size): no switch withdraws it, and it cuts an answer too. */
  forced?: boolean;
}

/**
 * One review, whole, for its record (`run-reviews.ts`): what its card shows,
 * the digest the reviewer read and the finished request. Handed to
 * `onReview` when the review ends — never for one a stop or the run's end
 * abandoned, which says nothing.
 */
export interface ReviewRecord {
  id: string;
  /** Null when no model was asked: the ceiling, or a reply cut for its size. */
  mode: ReviewMode | null;
  trigger: ReviewTrigger;
  /** The run's steps, working time and newest row when it started. */
  step: number;
  workedMs: number;
  lamport: number;
  startedAt: number;
  endedAt: number;
  verdict: ReviewVerdict | null;
  reason: string;
  action: ReviewAction;
  forced: boolean;
  digest: string;
  /** The finished request; null when it never finished or none was sent. */
  result: CompletionResult | null;
  /** The model that was asked; null when none was. */
  model: string | null;
}

/** Where and when a review started, kept until it ends. */
type ReviewStart = Pick<ReviewRecord, "id" | "mode" | "trigger" | "step" | "workedMs" | "lamport" | "startedAt" | "model">;

/** A review as the wire carries it: under way from its start, finished from
 * its record. */
export function reviewCard(streamId: string | undefined, review: ReviewStart | ReviewRecord): RunReview {
  return {
    id: review.id,
    ...(streamId ? { stream_id: streamId } : {}),
    lamport: review.lamport,
    step: review.step,
    worked_ms: Math.round(review.workedMs),
    mode: review.mode,
    trigger: review.trigger,
    model: review.model,
    started_at: review.startedAt,
    ...("endedAt" in review
      ? {
          ended_at: review.endedAt,
          verdict: review.verdict,
          ...(review.reason ? { reason: review.reason } : {}),
          action: review.action,
          ...(review.forced ? { forced: true as const } : {}),
        }
      : {}),
  };
}

/**
 * Somewhere for a review to run beside its run, right now or not at all: a
 * run slot the backend has spare, else the review lane (a backend slot the
 * run limit leaves idle). In that order: a spare run slot is the queue's own
 * to give, and the lane is one review wide.
 */
async function slotBesideRun(providerId: string, model: string): Promise<{ release(): void } | null> {
  return (await tryAcquireRunSlot(providerId, model)) ?? (await tryAcquireReviewLane(providerId, model));
}

/** Where a review's request goes: the model, its backend's queue, and the
 * thinking fields it is sent with. */
export interface ReviewModel {
  model: string;
  providerId: string;
  thinking: Record<string, unknown>;
  /** Its backend is a local runtime, so its thinking can be capped. Read for
   * each review: the run's own can turn out to be one after it started. */
  capsThinking?: boolean;
}

/** What a request being written looks like to a review taken mid-reply. */
export interface LiveRequest {
  text: string;
  thinking: string;
  /** The tool calls it has written, the last one still being written: none of
   * them has run. */
  calls?: readonly WritingCall[];
  startedAt: number;
}

/**
 * Whether a reply has started writing its answer: any words at all.
 *
 * A review never cuts such a reply. Words being written are the answer
 * arriving, and cutting them throws it away: a reply 59,152 characters into a
 * design document was called `finished` ("only re-checking") and steered, the
 * cut left a cancelled row and a note with its last 6,000 characters, and the
 * model began the whole document again. A reply that is still only thinking
 * has delivered nothing, and is reviewed and cut as ever. So is one that wrote
 * a line and went on to a tool call: that line was no answer, and one run sat
 * for four hours behind one while nothing looked at it. Longer words before a
 * call are an answer all the same.
 */
export function answerStarted(reply: { text: string; calls?: readonly WritingCall[] }): boolean {
  const said = reply.text.trim().length;
  return reply.calls?.length ? said > LEAD_IN_CHARS : said > 0;
}

/** The most a reply says ahead of a tool call without it being an answer. */
export const LEAD_IN_CHARS = 1_000;

/**
 * Whether a decision may end this reply now, or waits for the step to end.
 *
 * A few words ahead of a call are nearly always a lead-in, but can be a short
 * answer whose last act is to tick off a todo list, and cutting that loses it.
 * A short call is over in moments, and the decision with it; only a long one is
 * worth cutting for.
 *
 * And a reply is cut only by a check that saw what is in it, or by the second
 * to find against it (`sawCalls`).
 * One on what the run did before can say "you only ever read", and land as the
 * run writes the very file it was told to.
 */
export function mayCut(reply: { text: string; calls?: readonly WritingCall[] }, sawCalls: boolean): boolean {
  if (answerStarted(reply)) return false;
  if (reply.calls?.length && !sawCalls) return false;
  return reply.text.trim() === "" || (reply.calls ?? []).reduce((sum, call) => sum + call.text.length, 0) >= LONG_CALL_CHARS;
}

/** The size a call is worth cutting at once there are words before it, and how
 * much of one a check must have seen to judge it. */
export const LONG_CALL_CHARS = 4_000;

/** Whether a check shown the first `seen` characters of a call can judge it: a
 * fixed size, or all there was of it. */
function sawEnough(seen: number, size: number): boolean {
  return seen >= LONG_CALL_CHARS || seen === size;
}

/** How much a reply still being written has written, every call of it: the size
 * of the one being written starts again with each. */
export function liveChars(reply: LiveRequest): number {
  return reply.thinking.length + reply.text.length + (reply.calls ?? []).reduce((sum, call) => sum + call.text.length, 0);
}

/** How soon a look that could do nothing is tried again. */
const RECHECK_MS = 30_000;
/** How often a streaming reply's size is looked at. */
const REPLY_POLL_MS = 10_000;

/** A decision the run has not been given yet, and the check it came from (none
 * for the ceiling's; the cut itself for a reply cut for its size): `asked` is where the run stood when that was asked for. */
interface Pending {
  decision: ReviewDecision;
  review?: { past: PastReview; record: ReviewRecord } & Omit<Ask, "messages">;
}

/** How far a run had got: its steps, and the todo items it had finished. */
interface Point {
  step: number;
  done: number;
}

/** A finished call that brought something new: its step, the request it was
 * written in, which of that reply's calls it was, and its size. */
interface News {
  step: number;
  request: (() => LiveRequest) | null;
  call: number;
  size: number;
}

/** A review's request, and how far the run had got in what it shows. */
interface Ask {
  messages: ChatMessage[];
  /** The steps it had finished. */
  asked: number;
  /** The request whose reply it shows, as `watchRequest` was given it, how many
   * calls that had and the size of the newest; null for none. By the time the
   * verdict lands another reply may be under way, another call in the same one,
   * or far more of the same call. */
  saw: { request: () => LiveRequest; calls: number; newest: number } | null;
  /** How many decisions the run had been given. One more by the time the
   * verdict lands, and it is about a run that had not heard that one. */
  given: number;
  /** Whether the last verdict against the run was dropped as late: this check
   * was shown the work that was late for, and its own verdict stands. */
  again: boolean;
  /** Whether a decision from an earlier check of this same reply, one that saw
   * a call in it, was waiting when this was asked for (`sawCalls`). */
  kept: boolean;
}

/**
 * Sequences reviews for one run. The engine calls `recordStep` and then
 * `atStepEnd` after every step, and acts on what `atStepEnd` returns. Around
 * each model request it calls `watchRequest`, so that the time cadence and
 * the ceiling are not left waiting for a reply that takes an hour; a decision
 * reached while a reply is being written calls `interrupt`, which the engine
 * wires to the current request.
 */
export class ProgressReviewer {
  private readonly steps: DigestStep[] = [];
  private stepsDone = 0;
  private stepsAtLast = 0;
  private workedAtLast = 0;
  /** Characters written by every request that has ended, a cut one included,
   * and by the last review. */
  private written = 0;
  private writtenAtLast = 0;
  /** Whether this run has been told to change approach, and no check since has
   * found it getting on. Set when it is told, not when that is decided. */
  private warned = false;
  /** How many decisions it has been given. */
  private given = 0;
  /** Whether a verdict against it was dropped as `late`, with none given to it
   * and no check finding it getting on since. */
  private dropped = false;
  private tokens: number | null = null;
  private todos: readonly Todo[] | null;
  private todosInherited: boolean;
  /** The calls that brought something new: a file it had never changed, or a
   * todo item done. Changing the same file again is not that: a run going round
   * in one bug does it at every turn. */
  private readonly news: News[] = [];
  /** The request whose reply the next step is recorded from. */
  private replied: (() => LiveRequest) | null = null;
  /** Every todo item it has been seen to finish, by its text: ids start again
   * from 1 in a new list. */
  private readonly finished = new Set<string>();
  /** Those of them that an earlier turn finished. */
  private readonly finishedBefore: number;
  private readonly files = new Map<string, number[]>();
  private readonly shell: number[] = [];
  private readonly subagents: number[] = [];
  private readonly earlier: PastReview[] = [];
  private inFlight: Promise<void> | null = null;
  /** The review beside the run, for its card if the run is told to answer first:
   * its record so far, and then the one being written (`saved`). */
  private underWay: { record: ReviewRecord; saved: boolean } | null = null;
  private ready: Pending | null = null;
  private readonly cancel = new AbortController();
  private disposed = false;
  private limitSaid = false;
  /** The steps it had finished when a reply of it was last cut for its size. */
  private cutAtStep: number | null = null;
  /** Whether one was since the last check. */
  private cutSinceCheck = false;
  private retryAt = 0;
  /** The chosen reviewer when it last gave no answer. It sits out the next
   * review, and one more each time in a row it fails: a hiccup costs one
   * review, and a broken one leaves most of a run's to the run's own model. */
  private failedPick: { model: string; inARow: number; sitsOut: number } | null = null;
  private lastText = "";
  private thinkingTail = "";
  private contextTokens: number | null = null;
  private readonly on: boolean;
  /** Set by the engine while a model request streams: ends that request so a
   * decision lands now rather than after a long generation. */
  interrupt: (() => void) | null = null;
  /** The request being watched, as it stands: see `watchRequest`. */
  private watched: (() => LiveRequest) | null = null;

  constructor(
    private readonly opts: {
      /** Whose run is reviewed: a review on a device's model is that
       * person's use of it (#371). */
      userId?: string;
      prefs: ReviewPrefs;
      /** Its parent waits on its report. */
      subagent: boolean;
      /** Nobody is watching: a sub-agent or a routine. Always reviewed, and
       * held to `limitMs`. */
      unattended: boolean;
      /** The working-time ceiling of an unattended run; null for none. */
      limitMs: number | null;
      /** The most one reply may write (`unattendedReplyChars`); null for a run
       * that someone is there to stop. */
      replyChars: number | null;
      task: string;
      /** The todo list the run starts with: one from an earlier turn. */
      todos?: readonly Todo[] | null;
      /** The run's own model, which reviews it unless `pick` names another,
       * and whenever that one has no slot to spare or has failed. */
      own: ReviewModel;
      /** The model chosen for reviews, asked for each time one is due; null
       * for none, or for one that cannot be used now. */
      pick?: () => Promise<ReviewModel | null>;
      runSignal: AbortSignal;
      /** The run's working time so far: wall clock less every wait. */
      workedMs: () => number;
      /** The per-conversation switch, read live. */
      switchedOff: () => boolean;
      /** Be told when that switch changes; returns the way to stop. */
      onSwitch?: (listener: () => void) => () => void;
      /** A finished review request, for its usage record. */
      onUsage?: (result: CompletionResult, model: string) => void;
      /** The run's stream, named on every review's card. */
      streamId?: string;
      /** The lamport of the newest row the run has written: where a review
       * starting now sits in the thread. */
      position?: () => number;
      /** A review that ended, for its record. Awaited before its
       * `run.review.end` when it returns a promise, so the record can be read
       * by whoever hears the event; must never reject. Called again, with the
       * same id, when what the run was told is not what was decided. */
      onReview?: (record: ReviewRecord) => Promise<void> | void;
      /** How often a streaming reply's size is looked at; `REPLY_POLL_MS`
       * unless a test wants it sooner. */
      replyPollMs?: number;
      emit: (
        event:
          | { kind: "run.review.start"; mode: ReviewMode; review: RunReview }
          | ({ kind: "run.review.end"; review: RunReview } & Omit<ReviewDecision, "reason" | "forced"> & { reason?: string }),
      ) => void;
    },
  ) {
    this.on = reviewsOn(opts.prefs, opts.unattended);
    // One with nothing left to do was for work that is over: shown beside a new
    // message, it reads as this run having finished before it began.
    this.todos = opts.todos && hasUnfinishedTodos(opts.todos) ? opts.todos : null;
    this.todosInherited = this.todos !== null;
    this.noteFinished(opts.todos ?? []);
    this.finishedBefore = this.finished.size;
  }

  private noteFinished(todos: readonly Todo[]): void {
    for (const t of todos) if (t.status === "completed") this.finished.add(t.text.replace(/\s+/g, " ").trim().toLowerCase());
  }

  /** A finished step, for the digest. Clipped here, to what the digest will
   * show: a run's tool output can be megabytes, and ten steps of it are kept. */
  recordStep(step: DigestStep, latest: { text: string; thinking: string; contextTokens: number | null }): void {
    this.stepsDone += 1;
    if (step.completionTokens !== null) this.tokens = (this.tokens ?? 0) + step.completionTokens;
    const request = this.replied;
    this.replied = null;
    step.calls.forEach((call, i) => {
      const before = this.files.size + this.finished.size;
      this.noteWork(call);
      if (this.files.size + this.finished.size > before) this.news.push({ step: this.stepsDone, request, call: i, size: call.args.length });
    });
    this.steps.push({
      ...step,
      calls: step.calls.map((c) => ({ ...c, args: clip(c.args, ARGS_CHARS), result: clip(resultForReview(c).replace(/\s+/g, " ").trim(), RESULT_CHARS) })),
    });
    if (this.steps.length > DIGEST_STEPS) this.steps.shift();
    if (latest.text.trim()) this.lastText = latest.text.slice(-2 * TEXT_CHARS);
    if (latest.thinking.trim()) this.thinkingTail = latest.thinking.slice(-2 * THINKING_CHARS);
    if (latest.contextTokens != null) this.contextTokens = latest.contextTokens;
  }

  /** What a finished call adds to the run's whole record: a file changed, or
   * its todo list. Kept here and not read from the prompt, which a compaction
   * empties. */
  private noteWork(call: DigestStep["calls"][number]): void {
    if (call.notStarted) return;
    // Counted however it ended: a command that rewrote three files and then ran
    // a failing test is a failed call.
    if (call.tool === "bash") this.shell.push(this.stepsDone);
    if (call.tool === SUBAGENT_TOOL_NAME) this.subagents.push(this.stepsDone);
    if (!call.ok) return;
    let args: unknown;
    try {
      args = JSON.parse(call.args);
    } catch {
      return;
    }
    if (call.tool === "todo_write") {
      const todos = parseTodoList(args);
      if (todos) {
        this.todos = todos;
        this.todosInherited = false;
        this.noteFinished(todos);
      }
    }
    if (call.tool !== "fs_write" && call.tool !== "fs_edit") return;
    const path = (args as { path?: unknown } | null)?.path;
    if (typeof path !== "string" || path === "") return;
    const at = this.files.get(path);
    if (!at) this.files.set(path, [this.stepsDone]);
    else if (at.at(-1) !== this.stepsDone) at.push(this.stepsDone);
  }

  private work(): RunWork {
    return {
      step: this.stepsDone,
      tokens: this.tokens,
      todos: this.todos,
      todosInherited: this.todosInherited,
      finished: this.finished.size - this.finishedBefore,
      files: this.files,
      shell: this.shell,
      subagents: this.subagents,
    };
  }

  /**
   * Whether a run has something new to show since a check was asked for. It
   * goes on working while a slow reviewer writes, and while a decision waits
   * for a step's tools: a verdict on what it was doing before is not one on
   * what it has done since. Told all the same, it would be told off for work it
   * had moved on from, and the next reviewer that nothing came of it. So
   * nothing is done, and the next check judges the run as it is by then.
   *
   * Once, and not for ever: a run going round one bug can write a new file every
   * step, and would never be told a thing. If the next check, which was shown
   * that work, still finds against it (`Ask.again`), the run is redirected, late
   * or not. Never stopped: that is for a check with all of its work in sight.
   *
   * What the check watched being written is not new: its verdict is on that very
   * call, which only happened to end first. The newest call of the reply it was
   * shown, that is, and enough of it (`sawEnough`); of the ones before it was
   * given only a few hundred characters of each, and one that came after it knows nothing of. One it
   * saw enough of but not the end is "partly" new: it may redirect the run for
   * that, and not stop it.
   */
  private late({ asked, saw }: Pick<Ask, "asked" | "saw">): "unseen" | "partly" | null {
    let late: "partly" | null = null;
    for (const n of this.news) {
      if (n.step <= asked) continue;
      const watched = saw !== null && n.request === saw.request && n.call === saw.calls - 1;
      if (!watched || !sawEnough(saw.newest, n.size)) return "unseen";
      if (saw.newest < n.size) late = "partly";
    }
    return late;
  }

  /** The waiting decision, if it still stands: one that calls for something,
   * that did not come late, and that the conversation's switch has not been
   * turned off under since. Asked before a reply is cut for it: one withdrawn
   * after that leaves the engine a cut reply and nothing to say. */
  private standing(): Pending | null {
    const { ready } = this;
    if (!ready || ready.decision.action === "none") return null;
    if (ready.decision.forced) return ready;
    const off = this.opts.switchedOff();
    const late = ready.review ? this.late(ready.review) : null;
    if (off || (late === "unseen" && !ready.review?.again)) {
      if (!off) this.dropped = true;
      this.hold(null);
      return null;
    }
    if (late && ready.decision.action === "answer") this.revise(ready, "steer");
    return ready;
  }

  /** Puts a decision where the engine will find it. One still waiting there
   * was never given to the run, and is taken back; the ceiling's stays, and the
   * new one is. */
  private hold(next: Pending | null): void {
    const { ready } = this;
    const dropped = next && ready?.decision.forced ? next : ready;
    if (dropped === ready) this.ready = next;
    if (dropped && dropped.decision.action !== "none") this.revise(dropped, "none");
  }

  /**
   * Something else came of a check than it decided: says so to the next check,
   * on its card and in its record. The ceiling's own decision has none of these
   * and always stands.
   */
  private revise(pending: Pending, action: ReviewAction): void {
    if (!pending.review) return;
    const { past, record } = pending.review;
    pending.decision = { ...pending.decision, action };
    past.action = action;
    const revised: ReviewRecord = { ...record, action };
    pending.review.record = revised;
    // The record first, as for a review that ends: whoever hears the event
    // may read it.
    void Promise.resolve(this.opts.onReview?.(revised)).then(() => {
      if (!this.isDisposed()) this.emitEnd(revised);
    });
  }

  private emitEnd(record: ReviewRecord): void {
    const { verdict, reason, action } = record;
    this.opts.emit({ kind: "run.review.end", verdict, ...(reason ? { reason } : {}), action, review: reviewCard(this.opts.streamId, record) });
  }

  /** Whether the waiting decision may end the reply being written, if one is. */
  private mayCutNow(): boolean {
    const { watched } = this;
    // The ceiling ends whatever is being written.
    if (watched === null || this.ready?.decision.forced) return true;
    const reply = watched();
    return mayCut(reply, this.sawCalls(reply, watched));
  }

  /**
   * Whether the check behind the waiting decision saw what a cut would lose.
   *
   * Of each call before the newest it was shown a few hundred characters, so a long one
   * keeps the whole reply: that can be the very file the run was told to write.
   * The newest counts once the check had enough of it to judge: its first line
   * says nothing of the file that follows. A fixed size and not its growth
   * since, which a call going round quickly would always have outgrown. One that
   * has not grown was seen whole, however short: a model that stalls there is
   * still cut.
   *
   * That keeps a reply from one check, not from the next. A reply has no end of
   * its own that can be relied on, and one that writes the same call over and
   * over always has some no check has seen: when a second check that saw calls in
   * it, due like any other, finds against it too, it is cut.
   */
  private sawCalls(reply: LiveRequest, request: () => LiveRequest): boolean {
    const saw = this.ready?.review?.saw;
    const calls = reply.calls ?? [];
    if (saw?.request !== request) return false;
    if (this.ready?.review?.kept) return true;
    if (calls.length > saw.calls) return false;
    if (calls.slice(0, -1).some((call) => call.text.length >= LONG_CALL_CHARS)) return false;
    return sawEnough(saw.newest, calls.at(-1)?.text.length ?? 0);
  }

  /** Whether the run has been given another check's decision since this one was
   * asked for: what it says is then about a run that had not heard it. */
  private overtaken({ given }: Pick<Ask, "given">): boolean {
    return given !== this.given;
  }

  /** Whether a decision reached beside the run is waiting to be acted on. */
  hasDecision(): boolean {
    return this.standing() !== null;
  }

  /**
   * That decision, as it stands now. Taken once, and given to the run by
   * whoever takes it: from here the run has been warned.
   */
  takeReady(): ReviewDecision | null {
    const ready = this.standing();
    if (!ready) {
      this.ready = null;
      return null;
    }
    this.ready = null;
    this.given++;
    this.dropped = false;
    if (ready.decision.action === "steer") this.warned = true;
    // What the run did while this waited came before it was told anything.
    if (ready.review) this.remember(Object.assign(ready.review.past, this.point()));
    return ready.decision;
  }

  /** The ceiling, once: a decision when an unattended run has used up its
   * working time. */
  private overLimit(workedMs: number): ReviewDecision | null {
    const { limitMs } = this.opts;
    if (limitMs === null || this.limitSaid || workedMs < limitMs) return null;
    this.limitSaid = true;
    const reason = `This ${this.opts.subagent ? "sub-agent" : "routine"} has been working for ${minutes(limitMs)}, the most a run nobody is watching gets.`;
    this.recordUnasked("limit", workedMs, { verdict: null, reason, action: "answer", forced: true });
    return { verdict: null, reason, action: "answer", forced: true };
  }

  /**
   * A reply of an unattended run that has written more than any one may
   * (`unattendedReplyChars`): told to go another way, as a check would have it,
   * and to answer only when the next reply does the same with not a step
   * finished in between. What a step brings is a check's to judge.
   *
   * Recorded as a check that found it stuck in one reply, so the next one knows
   * of it, and the thread says what happened on any version of the app.
   */
  private overLong(live: () => LiveRequest, workedMs: number): Pending | null {
    const max = this.opts.replyChars;
    if (max === null || this.ready?.decision.forced) return null;
    const reply = live();
    if (liveChars(reply) < max) return null;
    const action = this.cutAtStep === this.stepsDone ? "answer" : "steer";
    this.cutAtStep = this.stepsDone;
    // Told something, like a run a check redirected: what it does with that is
    // what the next check is for, and not the reply that was cut. Only the
    // first time: a run that writes one such reply after another, with a step in
    // between, would put off for good the check that can tell.
    if (!this.cutSinceCheck) this.restartCadence();
    this.cutSinceCheck = true;
    const reason = `One reply ran to ${max.toLocaleString("en-US")} characters without coming to an end, the most one gets in a run nobody is watching.`;
    const record = this.recordUnasked("in-reply", workedMs, { verdict: "stuck", reason, action, forced: false });
    const past: PastReview = { ...this.point(), verdict: "stuck", action, reason };
    const saw = { request: live, calls: reply.calls?.length ?? 0, newest: reply.calls?.at(-1)?.text.length ?? 0 };
    return { decision: { verdict: "stuck", reason, action, forced: true }, review: { past, record, asked: this.stepsDone, saw, given: this.given, again: false, kept: false } };
  }

  /** A decision no model was asked for. It gets a record and a card like any
   * review, so the thread says why the run was told something. Its record is
   * not waited for: this is called where a decision must be handed over at
   * once. */
  private recordUnasked(trigger: ReviewTrigger, workedMs: number, said: Pick<ReviewRecord, "verdict" | "reason" | "action" | "forced">): ReviewRecord {
    const now = Date.now();
    const record: ReviewRecord = { ...this.startOf(null, trigger, workedMs, null), startedAt: now, endedAt: now, ...said, digest: "", result: null };
    void this.opts.onReview?.(record);
    this.emitEnd(record);
    return record;
  }

  /** A review starting now: its id, and where the run stands. */
  private startOf(mode: ReviewMode | null, trigger: ReviewTrigger, workedMs: number, model: string | null): ReviewStart {
    return {
      id: randomUUID(),
      mode,
      trigger,
      step: this.stepsDone,
      workedMs,
      lamport: this.opts.position?.() ?? 0,
      startedAt: Date.now(),
      model,
    };
  }

  /** Says a review has started, and returns what its record will need. */
  private announce(mode: ReviewMode, trigger: ReviewTrigger, workedMs: number, model: string): ReviewStart {
    const start = this.startOf(mode, trigger, workedMs, model);
    this.opts.emit({ kind: "run.review.start", mode, review: reviewCard(this.opts.streamId, start) });
    return start;
  }

  private point(): Point {
    return { step: this.stepsDone, done: this.work().finished };
  }

  /** Puts a check last among the earlier ones. One given to the run after a
   * later check failed moves behind it: the digest reads what followed each
   * from where the next one stood, so they are kept in step order. */
  private remember(past: PastReview): void {
    const at = this.earlier.indexOf(past);
    if (at !== -1) this.earlier.splice(at, 1);
    this.earlier.push(past);
    if (this.earlier.length <= DIGEST_PAST_REVIEWS) return;
    // One that failed goes first: it says nothing, and a row of them would push
    // out the warning that the next reviewer has to weigh.
    this.earlier.splice(Math.max(0, this.earlier.findIndex((p) => p.verdict === null)), 1);
  }

  private askFor(live: LiveRequest | null, request: (() => LiveRequest) | null = null): Ask {
    // A decision still waiting has not been given: the run was told nothing.
    const waiting = this.ready?.review?.past;
    const messages = reviewMessages(
      this.opts.prefs.instructions,
      reviewDigest({
        task: this.opts.task,
        subagent: this.opts.subagent,
        steps: this.steps,
        work: this.work(),
        lastText: this.lastText,
        thinkingTail: this.thinkingTail,
        contextTokens: this.contextTokens,
        earlier: this.earlier.map((past) => (past === waiting ? { ...past, action: "none" as const } : past)),
        inFlight: live ? { text: live.text, thinking: live.thinking, ...(live.calls ? { calls: live.calls } : {}) } : null,
      }),
    );
    // Not one that found it getting on, which is held here too; nor one that saw
    // it only think: this is then the first to be told of any call in it.
    const before = this.ready?.decision.action === "none" ? null : this.ready?.review?.saw;
    const kept = !!before && before.request === request && before.calls > 0;
    // Taken with the digest: finding a reviewer can take a moment, and what the
    // run does in it is in neither.
    return { messages, asked: this.stepsDone, saw: request && { request, calls: live?.calls?.length ?? 0, newest: live?.calls?.at(-1)?.text.length ?? 0 }, given: this.given, again: this.dropped, kept };
  }

  /**
   * Which model the next review goes to, and a slot for it beside the run if
   * there is one. The chosen model when it has a slot spare, or when the run
   * is between two steps (`canPause`) and its own slot will do; else the
   * run's own: a review is never skipped or queued for the sake of who gives
   * it.
   *
   * The run's slot serves another model only on one backend with one limit
   * for all its models, where the run holding it is what leaves none spare. A
   * device serves one model at a time (inference/scheduler.ts), and another
   * backend's queue is not this run's to use.
   *
   * A choice that is the run's own model at another effort stands whether or
   * not a slot is spare: it is the same queue either way.
   */
  private async reviewerFor(canPause: boolean): Promise<{ to: ReviewModel; spare: { release(): void } | null }> {
    const { own } = this.opts;
    const pick = (await this.opts.pick?.().catch(() => null)) ?? null;
    if (pick && pick.model !== own.model && !this.sitsOut(pick.model)) {
      const spare = await slotBesideRun(pick.providerId, pick.model);
      const lent = canPause && pick.providerId === own.providerId && deviceIdOfProvider(own.providerId) === null;
      if (spare || lent) return { to: pick, spare };
    }
    const to = pick?.model === own.model ? pick : own;
    return { to, spare: await slotBesideRun(own.providerId, own.model) };
  }

  /** A review on a slot the backend had spare: the run carries on, and the
   * decision interrupts whatever it is writing by then. */
  private startBeside(to: ReviewModel, spare: { release(): void }, ask: Ask, trigger: ReviewTrigger, workedMs: number): void {
    const start = this.announce("alongside", trigger, workedMs, to.model);
    this.underWay = {
      record: { ...start, endedAt: 0, verdict: null, reason: "The run was told to answer before this check had a verdict.", action: "none", forced: false, digest: textOfContent(ask.messages[1]?.content ?? ""), result: null },
      saved: false,
    };
    this.inFlight = this.review(to, ask, start)
      .then((decision) => {
        if (this.isDisposed()) return;
        // No verdict is no reason to take back a decision still waiting.
        if (decision.decision.verdict === null && this.hasDecision()) return;
        // The run can be given one while this one's record is written.
        if (decision.review && decision.decision.action !== "none" && this.overtaken(decision.review)) this.revise(decision, "none");
        this.hold(decision);
        // Read here, in the same step as the interrupt, so no word can
        // arrive between the two. A reply that began its answer while the
        // review ran is left to finish: the decision waits in `ready` for
        // the step's end, as one that lands between two requests does, and
        // goes with the run if the reply was its last.
        if (this.hasDecision() && this.mayCutNow()) this.interrupt?.();
      })
      // `review` never throws by design; a fault there must still not
      // become an unhandled rejection, which would take the server down.
      .catch((err: unknown) => {
        console.warn(`progress review beside a run failed: ${(err as Error).message}`);
      })
      .finally(() => {
        spare.release();
        this.inFlight = null;
        this.underWay = null;
      });
  }

  /**
   * After a step: a waiting decision if there is one; otherwise, if a review
   * is due, one starts — beside the run (returns null at once) or, without a
   * spare slot, in the run's own slot (returns its decision).
   */
  async atStepEnd(): Promise<ReviewDecision | null> {
    const waiting = this.takeReady();
    if (waiting) return waiting;
    if (this.disposed) return null;
    const workedMs = this.opts.workedMs();
    const over = this.overLimit(workedMs);
    if (over) return over;
    if (this.inFlight || !this.on || this.opts.switchedOff()) return null;
    const trigger = reviewTrigger({
      ...this.sinceReview(workedMs, 0),
      everyMs: this.opts.prefs.everyMs,
      everySteps: this.opts.prefs.everySteps,
    });
    if (!trigger) return null;
    const ask = this.askFor(null);
    const { to, spare } = await this.reviewerFor(true);
    // Through calls: the checks above narrowed the fields, and the await is
    // exactly when the run can end or a look mid-reply can start a review.
    if (this.isDisposed() || this.reviewing() || this.opts.switchedOff()) {
      spare?.release();
      return null;
    }
    if (spare) {
      this.startBeside(to, spare, ask, trigger, workedMs);
      return null;
    }
    if (!worthPausingFor(trigger, this.contextTokens)) return null;
    const cut = this.pauseEnds();
    this.hold(await this.review(to, ask, this.announce("paused", trigger, workedMs, to.model), cut.signal).finally(cut.clear));
    // The time it took was the run's own.
    const spent = this.isDisposed() ? null : this.overLimit(this.opts.workedMs());
    if (spent) this.hold({ decision: spent });
    return this.takeReady();
  }

  /** What ends the pause before the check does. The run has used up the working
   * time its operator gives it: it has no request of its own being watched. Or
   * checks were switched off, by someone who wants it to carry on now. */
  private pauseEnds(): { signal: AbortSignal; clear: () => void } {
    const { limitMs } = this.opts;
    const at = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (): void => {
      if (limitMs === null || this.limitSaid) return;
      const left = limitMs - this.opts.workedMs();
      if (left <= 0) {
        at.abort();
        return;
      }
      // Looked at again each minute: a wait the run is not charged for moves it.
      timer = setTimeout(arm, Math.min(left, 60_000));
      timer.unref();
    };
    arm();
    const unwatch = this.opts.onSwitch?.(() => {
      if (this.opts.switchedOff()) at.abort(SWITCHED_OFF);
    });
    return {
      signal: at.signal,
      clear: () => {
        unwatch?.();
        if (timer) clearTimeout(timer);
      },
    };
  }

  /**
   * Watches one model request, from its send until the returned function is
   * called. A reply can take longer than the whole review cadence — the run
   * this exists for wrote for twenty-eight minutes a step — and one that never
   * ends would never reach a step boundary at all. So a reply is looked at
   * while it streams: when the time cadence comes due, and each time it has
   * written another `REPLY_REVIEW_CHARS` without acting. A review then starts
   * beside the run when a slot is spare (there is no pausing a request
   * half-written), reading the reply so far; and the ceiling of an unattended
   * run cuts the reply short.
   *
   * Only while the reply is thinking or writing a call. Once it has written a
   * word of its answer (`answerStarted`) no review starts on it, and a verdict
   * already on its way does not cut it: the ceiling still does, and so does the
   * most one reply of an unattended run may write (`overLong`).
   */
  watchRequest(live: () => LiveRequest): () => void {
    this.watched = live;
    this.replied = live;
    const unwatch = (): void => {
      if (this.watched !== live) return;
      this.watched = null;
      this.written += liveChars(live());
    };
    // Nothing a look could do: no timer at all.
    if (!this.on && this.opts.limitMs === null) return unwatch;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let watching = true;
    // What this reply had written when a review last started on it.
    const seen = { chars: 0 };
    const arm = (): void => {
      if (!watching || this.isDisposed()) return;
      timer = setTimeout(() => {
        timer = null;
        void this.lookDuring(live, seen)
          .catch((err: unknown) => {
            console.warn(`progress review look failed: ${(err as Error).message}`);
          })
          .then(arm);
      }, this.nextLookMs());
      // Never the reason a process stays up.
      timer.unref();
    };
    arm();
    return () => {
      watching = false;
      unwatch();
      if (timer) clearTimeout(timer);
    };
  }

  /** What the run has done since its last review, `live` characters of a reply
   * still being written included. */
  private sinceReview(workedMs: number, live: number): Pick<DueInput, "stepsSinceReview" | "workedMsSinceReview" | "charsSinceReview"> {
    return {
      stepsSinceReview: this.stepsDone - this.stepsAtLast,
      workedMsSinceReview: workedMs - this.workedAtLast,
      charsSinceReview: this.written + live - this.writtenAtLast,
    };
  }

  /** How long until there could be something to do mid-reply. */
  private nextLookMs(): number {
    const worked = this.opts.workedMs();
    const waits: number[] = [];
    if (this.opts.limitMs !== null && !this.limitSaid) waits.push(this.opts.limitMs - worked);
    // Once the time is up it is work that is waited for, which the size poll sees.
    const left = this.opts.prefs.everyMs - (worked - this.workedAtLast);
    if (this.on && left > 0) waits.push(left);
    const soonest = waits.length > 0 ? Math.min(...waits) : RECHECK_MS;
    // Never longer than a size poll while reviews are on: how much a reply
    // has written is only known by looking.
    const longest = this.on ? (this.opts.replyPollMs ?? REPLY_POLL_MS) : 60 * 60_000;
    return Math.min(Math.max(soonest, this.retryAt - Date.now(), 250), longest);
  }

  private async lookDuring(live: () => LiveRequest, seen: { chars: number }): Promise<void> {
    if (this.disposed) return;
    const workedMs = this.opts.workedMs();
    const over = this.overLimit(workedMs);
    if (over) {
      this.hold({ decision: over });
      this.interrupt?.();
      return;
    }
    // Before anything a check waits for: this is for what no check reaches.
    const long = this.overLong(live, workedMs);
    if (long) {
      this.hold(long);
      this.interrupt?.();
      return;
    }
    if (!this.on) return;
    const now = live();
    // The answer is arriving: nothing reviews it, on either cadence.
    if (answerStarted(now)) return;
    // Decided while the reply was a line of words, which it is not any more.
    if (this.hasDecision()) {
      if (this.mayCutNow()) {
        this.interrupt?.();
        return;
      }
      // One that saw this call waits for it. One that did not leaves the call
      // unlooked at, however long it grows: it is due a check of its own, whose
      // verdict takes this one's place.
      if (!now.calls?.length || this.sawCalls(now, live)) return;
    }
    // Its size is what it has written without saying anything: no words.
    const all = liveChars(now);
    const written = all - now.text.length;
    // The step cadence is for a step's end: a reply being written is one step.
    // Nor is a reply that has only begun looked at for the one cut before it.
    const begun = this.cutAtStep !== this.stepsDone || all >= REPLY_REVIEW_CHARS;
    const timeDue = all > 0 && begun && reviewTrigger({ ...this.sinceReview(workedMs, all), everyMs: this.opts.prefs.everyMs, everySteps: this.opts.prefs.everySteps }) === "time";
    const due = timeDue || replyReviewDue(written, seen.chars);
    if (!due) return;
    // Due. Where nothing can be done about it just now, look again in a while.
    if (this.inFlight || this.opts.switchedOff()) {
      this.retryAt = Date.now() + RECHECK_MS;
      return;
    }
    const ask = this.askFor(now, live);
    const { to, spare } = await this.reviewerFor(false);
    if (!spare) {
      this.retryAt = Date.now() + RECHECK_MS;
      return;
    }
    if (this.isDisposed() || this.reviewing()) {
      spare.release();
      return;
    }
    seen.chars = written;
    this.startBeside(to, spare, ask, timeDue ? "time" : "in-reply", workedMs);
  }

  private async review(to: ReviewModel, { messages, ...about }: Ask, start: ReviewStart, cut?: AbortSignal): Promise<Pending> {
    const nothing: Pending = { decision: { verdict: null, reason: "", action: "none" } };
    const signal = AbortSignal.any([this.opts.runSignal, this.cancel.signal, ...(cut ? [cut] : [])]);
    const { read, result } = await reviewRun({ userId: this.opts.userId, model: to.model, messages, thinking: to.thinking, capsThinking: to.capsThinking, signal });
    // Real tokens whatever became of the run meanwhile.
    if (result) this.opts.onUsage?.(result, to.model);
    const verdict = read?.verdict ?? null;
    // A chosen reviewer that gave no answer leaves the next review to the
    // run's own model.
    const off = !read && cut?.reason === SWITCHED_OFF && !this.opts.runSignal.aborted;
    const pickFailed = read === null && !off && to.model !== this.opts.own.model;
    if (!off) this.notePick(to.model, pickFailed);
    const reason = off ? "Progress checks were switched off before this one had a verdict." : read?.reason ?? (pickFailed ? "The model chosen for reviews gave no answer, so the next check uses the run's own model." : "");
    // A stop or the run ending says nothing about the run's progress: no
    // verdict is recorded and no event follows the stream's end.
    if (this.isDisposed() || (signal.aborted && !read && !off)) return nothing;
    const outcome = reviewOutcome({ read, warned: this.warned });
    // Switched off while the review ran: its verdict is still said, but it
    // neither steers nor ends a run its owner just asked to be left alone. Nor
    // one told something meanwhile, which it has had no chance to act on, nor,
    // the first time, one that has moved on.
    const overtaken = this.overtaken(about);
    let action = overtaken || this.opts.switchedOff() ? "none" : outcome;
    const late = action === "none" ? null : this.late(about);
    if (late === "unseen") {
      action = about.again ? "steer" : "none";
      this.dropped = true;
    } else if (late === "partly") action = "steer";
    // Found getting on: whatever it was warned about is behind it, unless that
    // came after what this check looked at.
    if (read && outcome === "none" && !overtaken) {
      this.warned = false;
      this.dropped = false;
    }
    this.restartCadence();
    this.cutSinceCheck = false;
    const past: PastReview = { ...this.point(), verdict, action, ...(reason ? { reason } : {}) };
    // One overtaken is about the run before it was told: after that in the list,
    // it would end the account of what the telling led to.
    if (!overtaken) this.remember(past);
    const record: ReviewRecord = {
      ...start,
      endedAt: Date.now(),
      verdict,
      reason,
      action,
      forced: false,
      // The second message is the digest: see `reviewMessages`.
      digest: textOfContent(messages[1]?.content ?? ""),
      result,
    };
    if (this.underWay) this.underWay = { record, saved: true };
    const saved = this.opts.onReview?.(record);
    if (saved) {
      await saved;
      // The run ended while the record was written: no event follows its end.
      if (this.isDisposed()) return nothing;
    }
    this.emitEnd(record);
    return { decision: { verdict, reason, action }, review: { past, record, ...about } };
  }

  /** The next check is due a whole cadence from here: no step, time or word of
   * before counts towards it. */
  private restartCadence(): void {
    this.stepsAtLast = this.stepsDone;
    this.workedAtLast = this.opts.workedMs();
    this.writtenAtLast = this.written + (this.watched ? liveChars(this.watched()) : 0);
    this.retryAt = 0;
  }

  private sitsOut(model: string): boolean {
    return this.failedPick?.model === model && this.failedPick.sitsOut > 0;
  }

  /** After each review: how the chosen model's turn went, or one it sat out. */
  private notePick(model: string, failed: boolean): void {
    if (failed) {
      const inARow = this.failedPick?.model === model ? this.failedPick.inARow + 1 : 1;
      this.failedPick = { model, inARow, sitsOut: Math.min(inARow, MOST_SAT_OUT) };
    } else if (model !== this.opts.own.model) this.failedPick = null;
    else if (this.failedPick && this.failedPick.sitsOut > 0) this.failedPick.sitsOut--;
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private reviewing(): boolean {
    return this.inFlight !== null;
  }

  /**
   * The run was told to answer: nothing reviews it from here. A review still
   * beside it ends without a verdict, and says so: its card would otherwise say
   * "checking" for as long as the answer takes. The ceiling's own card already
   * takes that one's place (`withRunReview`).
   */
  toldToAnswer(): void {
    const { underWay } = this;
    this.dispose();
    if (!underWay || this.limitSaid) return;
    const record = underWay.saved ? underWay.record : { ...underWay.record, endedAt: Date.now() };
    if (!underWay.saved) void this.opts.onReview?.(record);
    this.emitEnd(record);
  }

  /** The run is ending: a review beside it is abandoned, and says nothing. */
  dispose(): void {
    this.disposed = true;
    this.cancel.abort();
    this.interrupt = null;
    this.watched = null;
  }
}
