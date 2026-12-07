import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { globFiles, grepFiles, MAX_MATCHES, readLines, smartCaseRegExp } from "../files.ts";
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

  it("stops adding lines at the output cap, still counting them all", async () => {
    const long = path.join(root, "long.txt");
    writeFileSync(long, `${"x".repeat(100_000)}\n`.repeat(5));
    const { text, total } = await readLines(long, 1, 5);
    expect(total).toBe(5);
    expect(text.split("\n").filter(Boolean).length).toBeLessThan(5);
  });
});
