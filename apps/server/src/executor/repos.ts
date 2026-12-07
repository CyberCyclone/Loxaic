/**
 * The git clones directly inside a folder on this machine: what the chooser
 * offers as "this repository is already here — work in it, or clone again?".
 *
 * Only the folder's immediate children, never deeper, and never one reached
 * through a symlink: the answer names folders, and a link could name one
 * outside everything the user approved. Each is asked of git itself (through
 * the folder's handle, so on Windows the Git found at start), with a short
 * timeout: a slow or broken clone is listed without its details rather than
 * holding up the list.
 */
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { SandboxHandle } from "../sandbox/provider.ts";
import type { LocalRepo } from "./protocol.ts";

const GIT_TIMEOUT_MS = 10_000;
/** Bound on the clones looked at, so a folder of hundreds costs a known amount. */
export const MAX_LISTED_REPOS = 50;

async function git(handle: SandboxHandle, dir: string, args: string[]): Promise<string | null> {
  try {
    const res = await handle.exec(["git", "-C", dir, ...args], { timeoutMs: GIT_TIMEOUT_MS });
    return res.exitCode === 0 ? res.stdout.trim() : null;
  } catch {
    return null;
  }
}

export async function listRepos(dir: string, handle: SandboxHandle, wire: (p: string) => string): Promise<LocalRepo[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: LocalRepo[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const child = path.join(dir, entry.name);
    try {
      // `.git` is a directory in a clone and a file in a worktree; either counts.
      const dotGit = await lstat(path.join(child, ".git"));
      if (dotGit.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const [origin, branch, status] = await Promise.all([
      git(handle, child, ["remote", "get-url", "origin"]),
      git(handle, child, ["rev-parse", "--abbrev-ref", "HEAD"]),
      git(handle, child, ["status", "--porcelain"]),
    ]);
    out.push({
      path: wire(child),
      // An empty answer is no origin, as much as a failed one.
      origin: origin === null || origin === "" ? null : origin,
      branch: branch && branch !== "HEAD" ? branch : null,
      changes: status ? status.split("\n").filter(Boolean).length : 0,
    });
    if (out.length >= MAX_LISTED_REPOS) break;
  }
  return out;
}
