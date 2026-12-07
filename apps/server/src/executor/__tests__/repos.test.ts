import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createExecutorService } from "../service.ts";
import { toWirePath } from "../paths.ts";
import type { LocalRepo } from "../protocol.ts";

/**
 * `listRepos`: the clones directly inside a machine's Loxaic folder, read by
 * the real service over real git repositories.
 */
let root: string;
let outside: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" });

function repo(dir: string, origin?: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init");
  writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "first");
  if (origin) git(dir, "remote", "add", "origin", origin);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loxaic-repos-")));
  outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loxaic-repos-outside-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

async function list(ref = root): Promise<LocalRepo[]> {
  const service = createExecutorService({ roots: () => [root], executorId: "e" });
  return (await service.handle("listRepos", { ref: toWirePath(ref) })) as LocalRepo[];
}

describe("listRepos", () => {
  it("lists each clone directly inside, with its origin, branch and uncommitted changes", async () => {
    repo(path.join(root, "app"), "git@github.com:octo/app.git");
    git(path.join(root, "app"), "checkout", "-b", "feature");
    writeFileSync(path.join(root, "app", "a.txt"), "changed\n");
    writeFileSync(path.join(root, "app", "new.txt"), "new\n");
    repo(path.join(root, "local-only"));
    mkdirSync(path.join(root, "plain"));
    writeFileSync(path.join(root, "file.txt"), "x");

    expect(await list()).toEqual([
      { path: toWirePath(path.join(root, "app")), origin: "git@github.com:octo/app.git", branch: "feature", changes: 2 },
      { path: toWirePath(path.join(root, "local-only")), origin: null, branch: "main", changes: 0 },
    ]);
  });

  it("never looks deeper than the folder's own children", async () => {
    repo(path.join(root, "group", "nested"), "https://github.com/octo/nested.git");
    expect(await list()).toEqual([]);
  });

  it("does not follow a link to a clone outside the folder", async () => {
    repo(path.join(outside, "secret"), "https://github.com/octo/secret.git");
    try {
      symlinkSync(path.join(outside, "secret"), path.join(root, "linked"), "junction");
    } catch {
      return; // no right to make links here: nothing to check
    }
    expect(await list()).toEqual([]);
  });

  it("refuses a folder the user did not approve", async () => {
    await expect(list(outside)).rejects.toThrow(/not inside a folder you have chosen/);
  });
});
