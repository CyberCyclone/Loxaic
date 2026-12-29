import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../../inference/provider.ts";
import { REPEAT_READ_MIN_CHARS, repeatedReadNote } from "../repeat-read.ts";

const file = (lines: number, word = "const value"): string => Array.from({ length: lines }, (_, i) => `${String(i + 1)}\t${word}${String(i)} = 1;\n`).join("");
const TEXT = file(400);

let n = 0;
/** One read: the call, and what it was answered. */
function read(args: Record<string, unknown>, content: string, name = "fs_read"): ChatMessage[] {
  const id = `c${String(++n)}`;
  return [
    { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
    { role: "tool", tool_call_id: id, content },
  ];
}

describe("a file read again", () => {
  const args = { path: "src/a.ts" };

  it("is a line pointing at the first copy, when nothing changed and that copy is in the prompt", () => {
    expect(TEXT.length).toBeGreaterThan(REPEAT_READ_MIN_CHARS);
    const note = repeatedReadNote([{ role: "user", content: "go" }, ...read(args, TEXT), { role: "user", content: "on" }], args, TEXT);
    expect(note).toContain("Unchanged since you last read it: src/a.ts.");
    expect(note?.length).toBeLessThan(400);
  });
  it("is the same read however its defaults are written", () => {
    expect(repeatedReadNote(read(args, TEXT), { path: "src/a.ts", offset: 1, limit: 2000 }, TEXT)).not.toBeNull();
  });
  it("sees past what Loxaic added to the first copy", () => {
    expect(repeatedReadNote(read(args, `${TEXT}\n\n<project-instructions path="src/AGENTS.md">x</project-instructions>`), args, TEXT)).not.toBeNull();
    expect(repeatedReadNote(read(args, `${TEXT}\n\n<todo-reminder>x</todo-reminder>`), args, TEXT)).not.toBeNull();
  });

  it("is given in full when it changed", () => {
    expect(repeatedReadNote(read(args, file(400, "let value")), args, TEXT)).toBeNull();
    // Longer now, and shorter now: the new text is the start of the old.
    expect(repeatedReadNote(read(args, file(399)), args, TEXT)).toBeNull();
    expect(repeatedReadNote(read(args, file(500)), args, TEXT)).toBeNull();
  });
  it("is given in full when it changed and changed back, since the newest copy is not it", () => {
    expect(repeatedReadNote([...read(args, TEXT), ...read(args, file(400, "let value"))], args, TEXT)).toBeNull();
  });
  it("is given in full when the first copy is gone, as after a compaction", () => {
    expect(repeatedReadNote([{ role: "user", content: "The conversation above was compacted." }], args, TEXT)).toBeNull();
  });
  it("is given in full to a model that asks past the note, and is a note again after that", () => {
    const note = repeatedReadNote(read(args, TEXT), args, TEXT) ?? "";
    const asked = [...read(args, TEXT), ...read(args, note)];
    expect(repeatedReadNote(asked, args, TEXT)).toBeNull();
    expect(repeatedReadNote([...asked, ...read(args, TEXT)], args, TEXT)).toBe(note);
  });
  it("is given in full for another file, another part of it, a short one, and another tool's result", () => {
    expect(repeatedReadNote(read({ path: "src/b.ts" }, TEXT), args, TEXT)).toBeNull();
    expect(repeatedReadNote(read({ path: "src/a.ts", offset: 2 }, TEXT), args, TEXT)).toBeNull();
    const short = file(10);
    expect(repeatedReadNote(read(args, short), args, short)).toBeNull();
    expect(repeatedReadNote(read(args, TEXT, "fs_write"), args, TEXT)).toBeNull();
  });
  it("is given in full for a call whose arguments cannot be read", () => {
    expect(repeatedReadNote(read(args, TEXT), null, TEXT)).toBeNull();
    expect(repeatedReadNote(read(args, TEXT), { path: 4 }, TEXT)).toBeNull();
  });
});
