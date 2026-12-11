/**
 * The git clones directly inside a folder on this machine: what the chooser
 * offers as "this repository is already here — work in it, or clone again?".
 *
 * Only the folder's immediate children, never deeper, and never one reached
 * through a symlink: the answer names folders, and a link could name one
 * outside everything the user approved.
 *
 * Read as plain files (`.git/HEAD`, `.git/config`), never by running git. A
 * clone here may be one a container-isolated agent writes to, and git obeys
 * the repository's own config (`core.fsmonitor`, a clean filter on `git
 * status`), so running it would run that agent's commands on the host. Which
 * is also why there is no count of uncommitted changes: only `git status`
 * knows it.
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { LocalRepo } from "./protocol.ts";

/** Bound on the clones looked at, so a folder of hundreds costs a known amount. */
export const MAX_LISTED_REPOS = 50;
/** Bound on a config or HEAD file read: a real one is a few hundred bytes. */
const MAX_GIT_FILE_BYTES = 256 * 1024;

async function readSmall(file: string): Promise<string | null> {
  try {
    const st = await lstat(file);
    if (!st.isFile() || st.size > MAX_GIT_FILE_BYTES) return null;
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** The git directory of a clone (`.git`) or a worktree (`.git` file naming it). */
async function gitDirOf(child: string): Promise<string | null> {
  const dotGit = path.join(child, ".git");
  let st;
  try {
    st = await lstat(dotGit);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return null;
  if (st.isDirectory()) return dotGit;
  const text = await readSmall(dotGit);
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text ?? "");
  return m ? path.resolve(child, m[1]) : null;
}

/** The branch HEAD names; null when detached or unreadable. */
export function branchOfHead(head: string | null): string | null {
  const m = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(head ?? "");
  return m ? m[1] : null;
}

/**
 * `remote.origin.url` from a git config file, without git: the last `url` in
 * a `[remote "origin"]` section (git's own rule for a repeated key). Includes
 * are not followed. Section and key names are case-insensitive, the subsection
 * is not, and a value may be quoted.
 */
export function originOfConfig(config: string | null): string | null {
  if (!config) return null;
  let inOrigin = false;
  let url: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
    if (section) {
      inOrigin = section[1].toLowerCase() === "remote" && section[2] === "origin";
      continue;
    }
    if (!inOrigin) continue;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (kv?.[1].toLowerCase() === "url") {
      let value = kv[2].replace(/\s+[#;].*$/, "").trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
      url = value === "" ? null : value;
    }
  }
  return url;
}

/**
 * An origin as it may be shown or stored: any `user:token@` an https remote
 * carries is removed, since the list goes to the chooser and a reused folder's
 * workspace is broadcast to everyone the conversation is shared with.
 */
export function withoutCredentials(origin: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(origin)) return origin;
  try {
    const u = new URL(origin);
    if (!u.username && !u.password) return origin;
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return origin;
  }
}

/**
 * A clone's or worktree's origin (without credentials) and checked-out
 * branch, read from its git files; null when `dir` is not one.
 */
export async function gitInfo(dir: string): Promise<{ origin: string | null; branch: string | null } | null> {
  // `.git` is a directory in a clone and a file in a worktree; either counts.
  const gitDir = await gitDirOf(dir);
  if (!gitDir) return null;
  // A worktree keeps its config in the main repository (`commondir`).
  const common = (await readSmall(path.join(gitDir, "commondir")))?.trim();
  const configDir = common ? path.resolve(gitDir, common) : gitDir;
  const [head, config] = await Promise.all([readSmall(path.join(gitDir, "HEAD")), readSmall(path.join(configDir, "config"))]);
  const origin = originOfConfig(config);
  return { origin: origin === null ? null : withoutCredentials(origin), branch: branchOfHead(head) };
}

export async function listRepos(dir: string, wire: (p: string) => string): Promise<LocalRepo[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: LocalRepo[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const child = path.join(dir, entry.name);
    const info = await gitInfo(child);
    if (!info) continue;
    out.push({ path: wire(child), ...info });
    if (out.length >= MAX_LISTED_REPOS) break;
  }
  return out;
}
