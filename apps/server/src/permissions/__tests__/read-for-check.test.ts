/**
 * The shell script the permission check reads a script with (engine.ts),
 * run through a real bash: which files it reads, and which it never does.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { READ_FOR_CHECK_SCRIPT } from "../../streams/runs/engine.ts";

let root = "";
let home = "";
let work = "";

/** What the script prints for `target`, run from the workspace. */
function read(target: string, max = 100): string {
  return execFileSync("bash", ["-c", READ_FOR_CHECK_SCRIPT, "_", target, String(max)], {
    cwd: work,
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  });
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "loxaic-read-check-"));
  home = path.join(root, "home");
  // A workspace inside a home dot-directory, as a desktop's data folder can be.
  work = path.join(home, ".loxaic", "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(work, "run.sh"), "echo hello");
  mkdirSync(path.join(work, ".github"));
  writeFileSync(path.join(work, ".github", "ci.sh"), "echo ci");
  writeFileSync(path.join(home, ".bash_history"), "export TOKEN=sk-history");
  mkdirSync(path.join(work, "dir"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("READ_FOR_CHECK_SCRIPT", () => {
  it("reads a regular file in the workspace, after its real path", () => {
    const out = read("run.sh");
    expect(out.startsWith("F")).toBe(true);
    expect(out.slice(out.indexOf("\u0000") + 1)).toBe("echo hello");
  });

  it("reads a workspace dotfile even when the workspace sits under a home dot-directory", () => {
    const out = read(".github/ci.sh");
    expect(out.slice(out.indexOf("\u0000") + 1)).toBe("echo ci");
  });

  it("says a missing file is missing", () => {
    expect(read("nope.sh")).toBe("M\n");
  });

  it("never reads a directory", () => {
    expect(read("dir")).toBe("N\n");
  });

  it.each([["~/.bash_history"], ["../../.bash_history"]])("never reads a home dotfile outside the workspace (%s)", (target) => {
    expect(read(target)).toBe("P\n");
  });

  it("never reads a process's environment", () => {
    if (!existsSync("/proc/self/environ")) return;
    expect(read("/proc/self/environ")).toBe("P\n");
  });

  it("never follows a link, wherever it points", (ctx) => {
    const link = path.join(work, "link.sh");
    try {
      symlinkSync(path.join(home, ".bash_history"), link);
    } catch {
      ctx.skip();
    }
    // Git Bash may copy rather than link: then it is a file of its own.
    const isLink = execFileSync("bash", ["-c", '[ -L "$1" ] && echo y || echo n', "_", link], { encoding: "utf8" }).trim() === "y";
    if (!isLink) ctx.skip();
    expect(read("link.sh")).toBe("N\n");
  });
});
