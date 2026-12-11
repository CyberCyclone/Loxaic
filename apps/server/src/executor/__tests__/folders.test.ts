import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createExecutorService } from "../service.ts";
import { toWirePath } from "../paths.ts";
import { sizeOf } from "../folders.ts";
import type { LocalFolder, LocalFolderList } from "../protocol.ts";

/**
 * `listFolders` and `removeFolder`: what a desktop's Storage settings see of
 * its Loxaic folder, and the one way the executor deletes anything, through
 * the real service on real folders.
 */
let root: string;
let outside: string;

const A = "2026-12-01-abcd1234";
const B = "2026-12-02-efgh5678";
const WT = "2026-12-03-wxyz9876";

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loxaic-folders-")));
  outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loxaic-folders-outside-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const service = () => createExecutorService({ roots: () => [root], executorId: "e" });

async function list(): Promise<LocalFolder[]> {
  const found = (await service().handle("listFolders", { ref: toWirePath(root) })) as LocalFolderList;
  expect(found.root).toBe(toWirePath(root));
  return found.folders;
}

const remove = (p: string) => service().handle("removeFolder", { path: p });

function folder(dir: string, bytes = 10): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "f.txt"), "x".repeat(bytes));
}

describe("listFolders", () => {
  it("lists each folder directly inside with its size, and a clone's worktrees apiece", async () => {
    folder(path.join(root, A), 100);
    mkdirSync(path.join(root, A, ".git"));
    folder(path.join(root, A, ".loxaic", "worktrees", WT), 7);
    mkdirSync(path.join(root, A, ".loxaic", "worktrees", "not-ours"));
    folder(path.join(root, "mine"), 5);
    writeFileSync(path.join(root, "loose.txt"), "x");
    mkdirSync(path.join(root, ".hidden"));
    symlinkSync(outside, path.join(root, "link"));

    const found = await list();
    expect(found.map((f) => f.name)).toEqual([A, "mine"]);
    const [clone, mine] = found;
    expect(clone).toMatchObject({ path: toWirePath(path.join(root, A)), git: true, sizeBytes: 100 });
    // The worktree counted on its own, not in its clone's size.
    expect(clone.worktrees).toEqual([expect.objectContaining({ name: WT, path: toWirePath(path.join(root, A, ".loxaic", "worktrees", WT)), git: false, sizeBytes: 7 })]);
    expect(mine).toMatchObject({ git: false, sizeBytes: 5, worktrees: [] });
  });

  it("reads each clone's and worktree's origin and branch from its git files, without credentials", async () => {
    mkdirSync(path.join(root, A, ".git"), { recursive: true });
    writeFileSync(path.join(root, A, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(root, A, ".git", "config"), '[remote "origin"]\n\turl = https://me:tok@github.com/octo/app.git\n');
    // A worktree: a `.git` file naming its git dir, whose config is the clone's.
    const wtGit = path.join(root, A, ".git", "worktrees", WT);
    mkdirSync(wtGit, { recursive: true });
    writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/loxaic/fix\n");
    writeFileSync(path.join(wtGit, "commondir"), "../..\n");
    folder(path.join(root, A, ".loxaic", "worktrees", WT));
    writeFileSync(path.join(root, A, ".loxaic", "worktrees", WT, ".git"), `gitdir: ${wtGit}\n`);
    folder(path.join(root, "plain"));

    const [clone, plain] = await list();
    expect(clone).toMatchObject({ git: true, origin: "https://github.com/octo/app.git", branch: "main" });
    expect(clone.worktrees[0]).toMatchObject({ git: true, origin: "https://github.com/octo/app.git", branch: "loxaic/fix" });
    expect(plain).toMatchObject({ git: false, origin: null, branch: null });
  });

  it("never follows a link out of the folder, in a size or as a worktrees folder", async () => {
    folder(outside, 1000);
    folder(path.join(root, A), 3);
    symlinkSync(outside, path.join(root, A, "out"));
    mkdirSync(path.join(root, B, ".loxaic"), { recursive: true });
    symlinkSync(outside, path.join(root, B, ".loxaic", "worktrees"));
    mkdirSync(path.join(outside, WT));

    const [a, b] = await list();
    expect(a.sizeBytes).toBeLessThan(1000);
    expect(b.worktrees).toEqual([]);
  });

  it("counts nothing when asked for no sizes, and still answers with its real root", async () => {
    folder(path.join(root, A), 100);
    folder(path.join(root, A, ".loxaic", "worktrees", WT), 7);
    const found = (await service().handle("listFolders", { ref: toWirePath(root), sizes: false })) as LocalFolderList;
    expect(found.root).toBe(toWirePath(root));
    expect(found.folders).toEqual([expect.objectContaining({ name: A, sizeBytes: null, worktrees: [expect.objectContaining({ name: WT, sizeBytes: null })] })]);
  });

  it("gives up a size it cannot count in time, rather than guessing", async () => {
    folder(path.join(root, A), 3);
    expect(await sizeOf(path.join(root, A), { deadline: Date.now() - 1 })).toBeNull();
    expect(await sizeOf(path.join(root, A), { deadline: Date.now() + 10_000 }, undefined, 0)).toBeNull();
    expect(await sizeOf(path.join(root, A), { deadline: Date.now() + 10_000 })).toBe(3);
  });
});

describe("removeFolder", () => {
  it("removes a folder Loxaic made directly inside an approved folder", async () => {
    folder(path.join(root, A));
    await remove(path.join(root, A));
    expect(existsSync(path.join(root, A))).toBe(false);
  });

  it("removes a worktree Loxaic made inside a clone there, and nothing else of the clone", async () => {
    folder(path.join(root, "my-clone", ".loxaic", "worktrees", WT));
    await remove(path.join(root, "my-clone", ".loxaic", "worktrees", WT));
    expect(existsSync(path.join(root, "my-clone", ".loxaic", "worktrees", WT))).toBe(false);
    expect(existsSync(path.join(root, "my-clone"))).toBe(true);
  });

  it("removes a link inside as a link, never what it points to", async () => {
    folder(outside);
    folder(path.join(root, A));
    symlinkSync(outside, path.join(root, A, "out"));
    await remove(path.join(root, A));
    expect(existsSync(path.join(outside, "f.txt"))).toBe(true);
  });

  it("refuses a folder the person named, one deeper down, one outside, a link and an approved folder itself", async () => {
    folder(path.join(root, "mine"));
    folder(path.join(root, "mine", A));
    folder(path.join(outside, A));
    symlinkSync(path.join(outside, A), path.join(root, B));
    folder(path.join(root, "x", "y", ".loxaic", "worktrees", WT));

    await expect(remove(path.join(root, "mine"))).rejects.toThrow(/not a folder Loxaic made/);
    await expect(remove(path.join(root, "mine", A))).rejects.toThrow(/not directly inside/);
    await expect(remove(path.join(outside, A))).rejects.toThrow(/not directly inside/);
    await expect(remove(path.join(root, B))).rejects.toThrow(/not a folder/);
    await expect(remove(path.join(root, "x", "y", ".loxaic", "worktrees", WT))).rejects.toThrow(/not directly inside/);
    await expect(remove(`${root}/mine/../${A}`)).rejects.toThrow(/not there|not a folder/);
    await expect(remove(A)).rejects.toThrow(/absolute/);
    for (const p of [path.join(root, "mine"), path.join(root, "mine", A), path.join(outside, A), path.join(root, "x", "y", ".loxaic", "worktrees", WT)]) {
      expect(existsSync(p)).toBe(true);
    }

    // An approved folder named like one of Loxaic's is still the person's.
    const approved = path.join(root, A);
    folder(approved);
    const both = createExecutorService({ roots: () => [root, approved], executorId: "e" });
    await expect(both.handle("removeFolder", { path: approved })).rejects.toThrow(/folder you chose/);
    expect(existsSync(approved)).toBe(true);
  });

  it("refuses through a worktrees folder that is a link out of the clone", async () => {
    mkdirSync(path.join(root, "my-clone", ".loxaic"), { recursive: true });
    folder(path.join(outside, "worktrees", WT));
    symlinkSync(path.join(outside, "worktrees"), path.join(root, "my-clone", ".loxaic", "worktrees"));
    await expect(remove(path.join(root, "my-clone", ".loxaic", "worktrees", WT))).rejects.toThrow(/not directly inside/);
    expect(existsSync(path.join(outside, "worktrees", WT))).toBe(true);
  });
});
