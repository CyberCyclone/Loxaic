import { NESTED_INTRO, plainPath } from "../../agent/instructions.ts";
import type { ChatMessage } from "../../inference/provider.ts";

/**
 * A file read again, unchanged, while its text is still in the prompt.
 *
 * Models do it often: a third of the file text one run read was text it had
 * already been given, an 86,000-character file five times over. Each copy is
 * read by the model like any other prompt, minutes of it on a slow machine, and
 * fills the context until the run has to be compacted. So the second copy is a
 * line that says where the first one is.
 *
 * The file is always really read, and only the same text counts: a changed file
 * is given in full. So is one read again after a compaction, whose earlier copy
 * is gone, and one the model has since changed or seen otherwise, for which the
 * earlier copy is not the last it knows of the file. A model that asks again all
 * the same has a reason, or cannot find the copy, and gets it in full.
 */

/** Shorter results are given again: the line saved is not worth the look back. */
export const REPEAT_READ_MIN_CHARS = 4_000;

/** What every note starts with. No read does: its lines are numbered. */
const NOTE_START = "The same text as when you last read it: ";

/** What `fs_read` ends a part of a file with (`readResult`, agent/executor.ts). */
const MORE_LINES = /\n?… (\d+) more line\(s\)\. Call again with offset=\d+ to continue\./y;

/** How a line too long to show whole ends (`readLines`, executor/files.ts, and
 * `withoutCutOff`, agent/executor.ts). */
const CUT = " … [line cut: ";
/** Searched from the end and not with a pattern: a repository's file can hold
 * one line of nothing but this mark, as long as a read may be. */
function isCut(line: string): boolean {
  const at = line.endsWith("]") ? line.lastIndexOf(CUT) : -1;
  return at >= 0 && line.indexOf("]", at + CUT.length) === line.length - 1;
}

interface ReadArgs {
  path: string;
  /** What is read, with the tool's own defaults filled in. */
  range: string;
}

/** `resolve` makes one path of `a.ts`, `./a.ts` and `/work/a.ts`. */
function fileArgs(args: unknown, resolve: (path: string) => string): ReadArgs | null {
  if (!args || typeof args !== "object") return null;
  const { path, offset, limit } = args as { path?: unknown; offset?: unknown; limit?: unknown };
  if (typeof path !== "string") return null;
  try {
    return { path: resolve(path), range: `${String(Number(offset ?? 1))},${String(Number(limit ?? 2_000))}` };
  } catch {
    return null; // outside the sandbox: the tool refused it too
  }
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

interface Shown {
  first: number;
  /** The lines, `first` being the number of `lines[0]`. */
  lines: string[];
  /** How many lines the file has. */
  total: number;
}

/** What a read's result shows of the file, or null when it shows no line of it:
 * an error, an empty file, or a note. */
function shown(result: string): Shown | null {
  const LINE = /(\d+)\t([^\n]*)(?:\n|$)/y;
  const lines: string[] = [];
  let first = 0;
  let end = 0;
  for (let m = LINE.exec(result); m; m = LINE.exec(result)) {
    if (!lines.length) first = Number(m[1]);
    // What follows the file's text can start with a number too.
    else if (Number(m[1]) !== first + lines.length) break;
    lines.push(m[2]);
    end = LINE.lastIndex;
  }
  if (!lines.length) return null;
  MORE_LINES.lastIndex = end;
  return { first, lines, total: first + lines.length - 1 + Number(MORE_LINES.exec(result)?.[1] ?? 0) };
}

/** Whether two reads can be of the same text: as long a file, and no line that
 * both show differs. */
function agree(a: Shown, b: Shown | null): boolean {
  if (b?.total !== a.total) return false;
  return b.lines.every((line, i) => {
    const mine = a.lines.at(b.first + i - a.first);
    return b.first + i < a.first || mine === undefined || mine === line;
  });
}

/** Whether what follows a read's text in its stored result was put there by
 * Loxaic (nested instructions, a todo reminder), and is not more of the file:
 * one cut short since reads as the start of what it was. */
const isAddition = (rest: string): boolean => rest === "" || rest.startsWith(`\n\n${NESTED_INTRO}`) || rest.startsWith("\n\n<todo-reminder>");

/** Whether `output` is in the prompt already, as the last the model knows of
 * the file. */
function stillStands(messages: readonly ChatMessage[], read: ReadArgs, output: string, now: Shown, resolve: (path: string) => string): boolean {
  const calls = new Map<string, { name: string; args: ReadArgs }>();
  let stands = false;
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.tool_calls ?? []) {
        const args = fileArgs(parsed(c.function.arguments), resolve);
        if (args) calls.set(c.id, { name: c.function.name, args });
        else calls.delete(c.id);
      }
    }
    if (m.role !== "tool") continue;
    const call = calls.get(m.tool_call_id);
    if (call?.args.path !== read.path) continue;
    if (call.name === "fs_write" || call.name === "fs_edit") stands = false;
    else if (call.name !== "fs_read") continue;
    // The same read: a note was asked past, other text is stale.
    else if (call.args.range === read.range) stands = m.content.startsWith(output) && isAddition(m.content.slice(output.length));
    // Another part of it, which can show that the file was something else. A
    // note cannot: that part was compared with this copy when it was given.
    else if (stands && !m.content.startsWith(NOTE_START)) stands = agree(now, shown(m.content));
  }
  return stands;
}

/**
 * The note to give in place of `output`, or null to give the text itself.
 * `messages` is the prompt so far; `args` and `output` are this read's;
 * `resolve` is how the tool resolves a path, and may throw.
 */
export function repeatedReadNote(
  messages: readonly ChatMessage[],
  args: unknown,
  output: string,
  resolve: (path: string) => string,
): string | null {
  if (output.length < REPEAT_READ_MIN_CHARS) return null;
  const read = fileArgs(args, resolve);
  const now = shown(output);
  // A change past the cut of a long line would go unseen.
  if (!read || !now || now.lines.some(isCut) || !stillStands(messages, read, output, now, resolve)) return null;
  const path = plainPath((args as { path: string }).path);
  const last = now.first + now.lines.length - 1;
  const whole = now.first === 1 && last === now.total;
  // Of a part, only what that copy holds is vouched for: the model is most
  // often after the rest of the file, and told it has the whole, or that the
  // whole is unchanged, it would not look there.
  return (
    NOTE_START +
    (whole
      ? `${path}. The whole of it is in the result of your earlier fs_read with the same arguments, above: use that copy. For another part of the file pass offset and limit. `
      : `lines ${String(now.first)} to ${String(last)} of ${path}, which has ${String(now.total)} lines. They are in the result of your earlier fs_read with the same arguments, above: use that copy. ` +
        `The other lines are not in it, and were not compared. For those, pass ${last < now.total ? `offset=${String(last + 1)} or ` : ""}the offset of the part you need. `) +
    // None of these shows in a numbered line, so the full text would not either.
    "Line endings, one at the very end included, and bytes that are not text do not show in a read, and were not compared. " +
    "If you can't find the copy, make this call once more to get the text again."
  );
}
