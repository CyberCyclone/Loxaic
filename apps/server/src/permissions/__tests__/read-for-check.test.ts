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
import { scriptsRun } from "../context.ts";

let root = "";
let home = "";
let work = "";

/** What the script prints for `target`, run from the workspace. */
function read(target: string, max = 100, HOME = home): string {
  return execFileSync("bash", ["-c", READ_FOR_CHECK_SCRIPT, "_", target, String(max)], {
    cwd: work,
    env: { ...process.env, HOME },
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

  it("never reads one when the home folder is reached by a link", (ctx) => {
    const linked = path.join(root, "linked-home");
    try {
      symlinkSync(home, linked, "junction");
    } catch {
      ctx.skip();
    }
    // The shell must see it as a link, or the case proves nothing.
    const real = (p: string) => execFileSync("bash", ["-c", 'cd "$1" && pwd -P', "_", p], { encoding: "utf8" }).trim();
    if (real(linked) !== real(home)) ctx.skip();
    expect(read("~/.bash_history", 100, linked)).toBe("P\n");
    expect(read("run.sh", 100, linked).startsWith("F")).toBe(true);
  });

  it("never reads one by its absolute path, however that is written", () => {
    const history = path.join(home, ".bash_history");
    const forms = process.platform === "win32" ? [history, history.replace(/\\/g, "/"), history.replace(/\\/g, "/").toUpperCase()] : [history];
    for (const form of forms) expect(read(form), form).toBe("P\n");
  });

  it("protects everything outside the workspace when the home folder cannot be resolved", () => {
    const nowhere = path.join(root, "gone", "deeper", "home");
    expect(read("../../.bash_history", 100, nowhere)).toBe("P\n");
    expect(read("run.sh", 100, nowhere).startsWith("F")).toBe(true);
  });

  it("never reads a process's environment", () => {
    if (!existsSync("/proc/self/environ")) return;
    expect(read("/proc/self/environ")).toBe("P\n");
  });

  /**
   * What the check is shown against what bash runs. Both folders hold a run.sh
   * that says which it is: a path given for a command must be the one bash ran.
   */
  it.each([
    "cd tools && bash run.sh",
    "cd tools & bash run.sh",
    "cd tools && true & bash run.sh",
    "cd tools | cat; bash run.sh",
    "echo $(cd tools); bash run.sh",
    "(cd tools); bash run.sh",
    "(cd tools && bash run.sh)",
    "cd tools || exit 1; bash run.sh",
    "cd missing || bash run.sh",
    "cd missing 2>/dev/null || exit 1 | cat; bash run.sh",
    "cd missing 2>/dev/null || return 2>/dev/null; bash run.sh",
    "cd missing 2>/dev/null; bash run.sh",
    "false && cd tools; bash run.sh",
    "true || cd tools && bash run.sh",
    "cd missing 2>/dev/null || (true) && bash run.sh",
    "! cd missing 2>/dev/null && bash run.sh",
    "cd tools && cd .. && bash run.sh",
    "cd tools && (cd ..) && bash run.sh",
    "echo hi | (cat)\ncd tools && bash run.sh",
    "true && (true)\ncd tools && bash run.sh",
    "true || (true)\ncd missing 2>/dev/null; bash run.sh",
    "true &&\ncd tools && bash run.sh",
    "(true) &&\ncd tools\nbash run.sh",
  ])("names the script bash runs, or says it cannot: %s", (command) => {
    const dir = path.join(root, "cd");
    mkdirSync(path.join(dir, "tools"), { recursive: true });
    writeFileSync(path.join(dir, "run.sh"), "echo RAN-top\n");
    writeFileSync(path.join(dir, "tools", "run.sh"), "echo RAN-tools\n");
    const out = execFileSync("bash", ["-c", command], { cwd: dir, encoding: "utf8" });
    const ran = /RAN-(top|tools)/.exec(out)?.[1];
    const [script] = scriptsRun(command);
    if (!script.unresolved) expect(script.path).toBe(ran === "tools" ? "tools/run.sh" : "run.sh");
    expect(ran).toBeDefined();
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
