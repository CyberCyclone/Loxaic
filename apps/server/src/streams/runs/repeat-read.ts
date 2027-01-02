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
 * is gone. A model that asks again all the same has a reason, or cannot find
 * the copy, and gets it in full.
 */

/** Shorter results are given again: the line saved is not worth the look back. */
export const REPEAT_READ_MIN_CHARS = 4_000;

/** What every note starts with. No read does: its lines are numbered. */
const NOTE_START = "Unchanged since you last read it: ";

/** What `fs_read` ends a part of a file with (`readResult`, agent/executor.ts).
 * No line of the file can pass for it: those are numbered. */
const MORE_LINES = /\n… (\d+) more line\(s\)\. Call again with offset=(\d+) to continue\.$/;

/** The three arguments that say what is read, with the tool's own defaults. */
function readKey(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const { path, offset, limit } = args as { path?: unknown; offset?: unknown; limit?: unknown };
  if (typeof path !== "string") return null;
  return JSON.stringify([path, Number(offset ?? 1), Number(limit ?? 2_000)]);
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Whether what follows a read's text in its stored result was put there by
 * Loxaic (instructions, a reminder), and is not more of the file: one cut
 * short since reads as the start of what it was. */
const isAddition = (rest: string): boolean => rest === "" || /^\n*<(?:project-instructions|todo-reminder)/.test(rest);

/**
 * The note to give in place of `output`, or null to give the text itself.
 * `messages` is the prompt so far; `args` and `output` are this read's.
 */
export function repeatedReadNote(messages: readonly ChatMessage[], args: unknown, output: string): string | null {
  const key = readKey(args);
  if (key === null || output.length < REPEAT_READ_MIN_CHARS) return null;
  const sameRead = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.tool_calls ?? []) if (c.function.name === "fs_read" && readKey(parsed(c.function.arguments)) === key) sameRead.add(c.id);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool" || !sameRead.has(m.tool_call_id)) continue;
    // The newest of them decides: a note was asked past, other text is stale.
    if (!m.content.startsWith(output) || !isAddition(m.content.slice(output.length))) return null;
    // Of a long file the copy is only a part, and the model is most often
    // after the rest of it: told it has the whole, it would not look there.
    const more = MORE_LINES.exec(output);
    return (
      `${NOTE_START}${(args as { path: string }).path}. ` +
      (more
        ? `Your earlier fs_read with the same arguments, above, stops at line ${String(Number(more[2]) - 1)}, and the file has ${more[1]} more line(s) after that. ` +
          `For those, pass offset=${more[2]} or the offset of the part you need; for what came before, use that copy. `
        : "The whole of it is in the result of your earlier fs_read with the same arguments, above: use that copy. For another part of the file pass offset and limit. ") +
      "If you can't find the copy, make this call once more to get the text again."
    );
  }
  return null;
}
