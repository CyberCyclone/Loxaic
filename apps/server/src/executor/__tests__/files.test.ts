import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { globFiles, grepFiles, MAX_LINE_BYTES, MAX_MATCH_CHARS, MAX_MATCHES, MAX_READ_BYTES, readLines, smartCaseRegExp } from "../files.ts";
import { toWirePath } from "../paths.ts";

let root: string;
let outside: string;
let linked = false;
const wire = (...parts: string[]) => toWirePath(path.join(root, ...parts));

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "executor-files-"));
  outside = mkdtempSync(path.join(os.tmpdir(), "executor-files-outside-"));
  mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(path.join(root, ".git"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.ts"), "const TODO = 1;\n// todo: lower\n");
  writeFileSync(path.join(root, "src", "deep", "b.ts"), "export const x = 'TODO';\r\nsecond\r\n");
  writeFileSync(path.join(root, "src", ".hidden.ts"), "TODO hidden\n");
  writeFileSync(path.join(root, "node_modules", "pkg", "x.txt"), "TODO in a dependency\n");
  writeFileSync(path.join(root, ".git", "config"), "TODO in git\n");
  writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x54, 0x4f, 0x44, 0x4f, 0x00, 0x01]));
  writeFileSync(path.join(outside, "secret.ts"), "TODO outside the folder\n");
  try {
    // Needs a privilege on Windows that a test run may not have.
    symlinkSync(outside, path.join(root, "src", "escape"), "junction");
    linked = true;
  } catch {
    linked = false;
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("grep on the user's machine", () => {
  it("finds matches as path:line:text, on the wire form, smart-case", async () => {
    const lines = await grepFiles(root, "todo");
    expect(lines).toContain(`${wire("src", "a.ts")}:1:const TODO = 1;`);
    expect(lines).toContain(`${wire("src", "a.ts")}:2:// todo: lower`);
    // CRLF does not reach the text, nor shift the line numbers.
    expect(lines).toContain(`${wire("src", "deep", "b.ts")}:1:export const x = 'TODO';`);
    // An uppercase letter makes it case-sensitive.
    expect(await grepFiles(root, "TODO")).not.toContain(`${wire("src", "a.ts")}:2:// todo: lower`);
  });

  it("skips node_modules, .git, hidden files and binary files", async () => {
    const lines = (await grepFiles(root, "TODO")).join("\n");
    expect(lines).not.toContain("node_modules");
    expect(lines).not.toContain(".git");
    expect(lines).not.toContain(".hidden");
    expect(lines).not.toContain("bin.dat");
  });

  it("never follows a link out of the folder", async () => {
    if (!linked) return;
    expect((await grepFiles(root, "outside")).join("\n")).not.toContain("secret");
  });

  it("searches one file when given one", async () => {
    expect(await grepFiles(path.join(root, "src", "a.ts"), "lower")).toEqual([`${wire("src", "a.ts")}:2:// todo: lower`]);
  });

  it("refuses a pattern that is not one, saying so", async () => {
    await expect(grepFiles(root, "(")).rejects.toThrow("invalid pattern");
  });

  it("caps what it returns", async () => {
    const many = mkdtempSync(path.join(os.tmpdir(), "executor-files-many-"));
    try {
      writeFileSync(path.join(many, "m.txt"), "hit\n".repeat(MAX_MATCHES + 50));
      expect(await grepFiles(many, "hit")).toHaveLength(MAX_MATCHES);
    } finally {
      rmSync(many, { recursive: true, force: true });
    }
  });

  it("is smart-case like rg", () => {
    expect(smartCaseRegExp("abc").flags).toContain("i");
    expect(smartCaseRegExp("aBc").flags).not.toContain("i");
    // An escape is not a letter of the text.
    for (const p of ["foo\\S+", "foo\\W", "\\D+x", "\\bword\\B", "\\p{Lu}x"]) expect(smartCaseRegExp(p).flags, p).toContain("i");
    expect(smartCaseRegExp("Foo\\S+").flags).not.toContain("i");
    // rg's inline flag, which a JavaScript RegExp would refuse.
    const inline = smartCaseRegExp("(?i)TODO");
    expect(inline.flags).toContain("i");
    expect(inline.test("todo")).toBe(true);
  });

  it("stops a pattern that backtracks for ever, and keeps answering", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "executor-files-redos-"));
    try {
      writeFileSync(path.join(dir, "evil.txt"), `${"a".repeat(40)}!\nfine\n`);
      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 20);
      const started = Date.now();
      try {
        await expect(grepFiles(dir, "(a+)+$", { deadlineMs: 1_000 })).rejects.toThrow("took longer than");
      } finally {
        clearInterval(timer);
      }
      expect(Date.now() - started).toBeLessThan(5_000);
      // This thread was free the whole time: its timers ran.
      expect(ticks).toBeGreaterThan(10);
      expect(await grepFiles(dir, "fine")).toEqual([`${toWirePath(path.join(dir, "evil.txt"))}:2:fine`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("stops when the call is cancelled", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "executor-files-cancel-"));
    try {
      writeFileSync(path.join(dir, "evil.txt"), `${"a".repeat(40)}!\n`);
      const controller = new AbortController();
      setTimeout(() => { controller.abort(); }, 200);
      await expect(grepFiles(dir, "(a+)+$", { signal: controller.signal })).rejects.toThrow("cancelled");
      const aborted = AbortSignal.abort();
      await expect(globFiles(dir, "*", { signal: aborted })).rejects.toThrow("cancelled");
      await expect(readLines(path.join(dir, "evil.txt"), 1, 10, { signal: aborted })).rejects.toThrow("cancelled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("cuts a long matching line, and stops at the byte cap saying so", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "executor-files-wide-"));
    try {
      // Minified: a match on each of fifteen 100 KB lines.
      writeFileSync(path.join(dir, "bundle.js"), `${"function f(){}".padEnd(100_000, "x")}\n`.repeat(15));
      const lines = await grepFiles(dir, "function");
      expect(lines).toHaveLength(15);
      expect(lines[0]).toMatch(/:1:function f\(\)\{\}x+ … \[line cut: 100000 characters\]$/);
      expect(lines[0].length).toBeLessThan(MAX_MATCH_CHARS + 200);

      writeFileSync(path.join(dir, "many.txt"), `hit ${"y".repeat(480)}\n`.repeat(MAX_MATCHES));
      const capped = await grepFiles(path.join(dir, "many.txt"), "hit");
      expect(capped.join("\n").length).toBeLessThan(MAX_READ_BYTES + 1_000);
      expect(capped.at(-1)).toMatch(/^\[stopped at 256 KB of matches/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("glob on the user's machine", () => {
  it("matches a bare pattern at any depth, hidden files included, on the wire form", async () => {
    const files = await globFiles(root, "*.ts");
    expect(files).toEqual(expect.arrayContaining([wire("src", "a.ts"), wire("src", "deep", "b.ts"), wire("src", ".hidden.ts")]));
    expect(files.join("\n")).not.toContain("node_modules");
  });

  it("matches a pattern with a directory from the folder searched", async () => {
    expect(await globFiles(root, "src/deep/*.ts")).toEqual([wire("src", "deep", "b.ts")]);
  });

  it("never lists what a link leads to", async () => {
    if (!linked) return;
    expect((await globFiles(root, "*.ts")).join("\n")).not.toContain("secret");
  });
});

describe("reading lines on the user's machine", () => {
  it("numbers the range asked for and counts the whole file, CRLF or not", async () => {
    expect(await readLines(path.join(root, "src", "deep", "b.ts"), 2, 10)).toEqual({ text: "2\tsecond\n", total: 2 });
    expect(await readLines(path.join(root, "src", "a.ts"), 1, 1)).toEqual({ text: "1\tconst TODO = 1;\n", total: 2 });
  });

  it("reads an empty file as none", async () => {
    const empty = path.join(root, "empty.txt");
    writeFileSync(empty, "");
    expect(await readLines(empty, 1, 10)).toEqual({ text: "", total: 0 });
  });

  it("never pages to nothing on a line longer than a page", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "executor-files-longline-"));
    try {
      // A minified bundle: one 3 MB line.
      const bundle = path.join(dir, "bundle.js");
      writeFileSync(bundle, "z".repeat(3 * 1024 * 1024));
      const one = await readLines(bundle, 1, 2000);
      expect(one.total).toBe(1);
      expect(one.text).toMatch(/^1\tz+ … \[line cut: 3145728 bytes\]\n$/);
      expect(one.text.length).toBeLessThan(MAX_LINE_BYTES + 100);

      // A long line in the middle: the page holds it and goes on past it.
      const mixed = path.join(dir, "mixed.txt");
      writeFileSync(mixed, ["a", "b", "q".repeat(1024 * 1024), "c", "d"].join("\r\n"));
      const page = await readLines(mixed, 3, 10);
      expect(page.total).toBe(5);
      expect(page.text.split("\n").filter(Boolean).map((l) => l.split("\t")[0])).toEqual(["3", "4", "5"]);
      expect(page.text).toContain("4\tc\n5\td\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a CR as text unless it ends a line, wherever the reads split the file", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "executor-files-cr-"));
    try {
      const file = path.join(dir, "cr.txt");
      // A CRLF split across the 64 KB read boundary, and a lone CR mid-line.
      const first = "p".repeat(64 * 1024 - 1);
      writeFileSync(file, `${first}\r\nx\ry\nlast`);
      const { text, total } = await readLines(file, 2, 10);
      expect(total).toBe(3);
      expect(text).toBe("2\tx\ry\n3\tlast\n");
      expect((await readLines(file, 1, 1)).text).toBe(`1\t${first}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Where the open descriptors can be counted (Linux, so CI): a search cut
  // short by its caps, and a read, leave none behind in the long-lived executor.
  it.runIf(existsSync("/proc/self/fd"))("leaves no file open, even when a cap stops the search early", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "executor-files-fds-"));
    try {
      writeFileSync(path.join(dir, "m.txt"), "hit\n".repeat(MAX_MATCHES * 4));
      const open = () => readdirSync("/proc/self/fd").length;
      const before = open();
      for (let i = 0; i < 20; i++) {
        await grepFiles(dir, "hit");
        await readLines(path.join(dir, "m.txt"), 1, 1);
      }
      expect(open()).toBeLessThanOrEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops adding lines at the output cap, still counting them all", async () => {
    const long = path.join(root, "long.txt");
    writeFileSync(long, `${"x".repeat(100_000)}\n`.repeat(5));
    const { text, total } = await readLines(long, 1, 5);
    expect(total).toBe(5);
    expect(text.split("\n").filter(Boolean).length).toBeLessThan(5);
  });
});
