import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createExecutorService } from "../service.ts";
import { toWirePath } from "../paths.ts";
import type { LocalRepo } from "../protocol.ts";
import { branchOfHead, originOfConfig, withoutCredentials } from "../repos.ts";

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
  it("lists each clone directly inside, with its origin and branch", async () => {
    repo(path.join(root, "app"), "git@github.com:octo/app.git");
    git(path.join(root, "app"), "checkout", "-b", "feature");
    writeFileSync(path.join(root, "app", "a.txt"), "changed\n");
    writeFileSync(path.join(root, "app", "new.txt"), "new\n");
    repo(path.join(root, "local-only"));
    mkdirSync(path.join(root, "plain"));
    writeFileSync(path.join(root, "file.txt"), "x");

    expect(await list()).toEqual([
      { path: toWirePath(path.join(root, "app")), origin: "git@github.com:octo/app.git", branch: "feature" },
      { path: toWirePath(path.join(root, "local-only")), origin: null, branch: "main" },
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

  it("never runs git, so a clone's own config cannot run anything on the machine", async () => {
    repo(path.join(root, "app"), "https://github.com/octo/app.git");
    const marker = path.join(outside, "ran");
    const hook = path.join(outside, "hook.sh");
    const slashed = (p: string) => p.split(path.sep).join("/");
    writeFileSync(hook, ["#!/bin/sh", `touch "${slashed(marker)}"`, ""].join(String.fromCharCode(10)), { mode: 0o755 });
    // What a container-isolated agent could write into a clone it works in.
    git(path.join(root, "app"), "config", "core.fsmonitor", slashed(hook));
    writeFileSync(path.join(root, "app", "a.txt"), "dirty");
    expect(await list()).toEqual([{ path: toWirePath(path.join(root, "app")), origin: "https://github.com/octo/app.git", branch: "main" }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("never lists the credentials an origin carries", async () => {
    repo(path.join(root, "app"), "https://x-access-token:ghp_secret@github.com/octo/app.git");
    const [found] = await list();
    expect(found.origin).toBe("https://github.com/octo/app.git");
  });

  it("finds a worktree's branch and its main repository's origin", async () => {
    const main = path.join(outside, "main");
    repo(main, "git@github.com:octo/app.git");
    git(main, "worktree", "add", "-b", "side", path.join(root, "wt"));
    expect(await list()).toEqual([{ path: toWirePath(path.join(root, "wt")), origin: "git@github.com:octo/app.git", branch: "side" }]);
  });

  it("refuses a folder the user did not approve", async () => {
    await expect(list(outside)).rejects.toThrow(/not inside a folder you have chosen/);
  });
});

describe("reading git's files without git", () => {
  const lines = (...l: string[]) => l.join(String.fromCharCode(10));

  it("takes origin's last url, case-insensitive keys, quoted or commented", () => {
    const config = lines(
      "[core]",
      "  url = not-this",
      '[remote "upstream"]',
      "  url = https://github.com/other/x.git",
      '[Remote "origin"]',
      "  URL = https://github.com/octo/old.git",
      '  url = "git@github.com:octo/app.git" ; a comment',
      "  fetch = +refs/heads/*:refs/remotes/origin/*",
    );
    expect(originOfConfig(config)).toBe("git@github.com:octo/app.git");
    expect(originOfConfig(lines('[remote "Origin"]', "  url = x"))).toBeNull();
    expect(originOfConfig("")).toBeNull();
  });

  it("reads the branch HEAD names, and none when detached", () => {
    expect(branchOfHead(lines("ref: refs/heads/feature/x", ""))).toBe("feature/x");
    expect(branchOfHead(lines("3f2a9c0d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39", ""))).toBeNull();
  });

  it("removes only credentials from an origin", () => {
    expect(withoutCredentials("https://user:tok@github.com/o/n.git")).toBe("https://github.com/o/n.git");
    expect(withoutCredentials("https://github.com/o/n.git")).toBe("https://github.com/o/n.git");
    expect(withoutCredentials("git@github.com:o/n.git")).toBe("git@github.com:o/n.git");
  });
});
