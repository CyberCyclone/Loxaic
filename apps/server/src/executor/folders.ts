/**
 * What is in a machine's Loxaic folder, and removing what Loxaic made there:
 * the machine's half of a desktop's Storage settings and of "delete the chat
 * and its folder".
 *
 * Listing reads only the folder's immediate children and, inside each, the
 * worktrees Loxaic made (`.loxaic/worktrees/<name>`). Never through a
 * symlink, and never by running git, for the reason repos.ts gives.
 *
 * Removal is the one way the executor deletes anything, so it decides for
 * itself what may go, whatever the server asks: only a folder named the way
 * Loxaic names the folders it makes (`LOXAIC_FOLDER_RE`), directly inside a
 * folder the user approved, or such a worktree inside a clone directly inside
 * one. Never a link, never an approved folder itself, never anything the
 * person named themselves.
 */
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { LOXAIC_FOLDER_RE, WORKTREES_SUBDIR, type LocalFolder, type LocalFolderList } from "./protocol.ts";
import { gitInfo } from "./repos.ts";

/** Bound on the folders looked at, so a folder of thousands costs a known amount. */
export const MAX_LISTED_FOLDERS = 500;

/** How long sizes are counted for in one listing, across every folder: the
 * rest are reported as unknown rather than holding the call past its deadline. */
const SIZE_BUDGET_MS = 15_000;
/** Entries one folder's size may walk before it is reported as unknown. */
const SIZE_MAX_ENTRIES = 200_000;

interface Budget {
  deadline: number;
}

/**
 * Bytes under `dir`, not following links (a link counts as itself), skipping
 * `skip` (a clone's worktrees, counted apiece). Null when it ran out of time
 * or entries.
 */
export async function sizeOf(dir: string, budget: Budget, skip?: string, maxEntries = SIZE_MAX_ENTRIES): Promise<number | null> {
  let total = 0;
  let seen = 0;
  const stack = [dir];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > maxEntries || Date.now() > budget.deadline) return null;
      const full = path.join(current, entry.name);
      if (full === skip) continue;
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      try {
        total += (await lstat(full)).size;
      } catch {
        // Gone while counting.
      }
    }
  }
  return total;
}

async function describe(dir: string, name: string, wire: (p: string) => string, budget: Budget, skip?: string): Promise<LocalFolder> {
  const st = await lstat(dir);
  // Read as files, never by running git (repos.ts).
  const info = await gitInfo(dir);
  return {
    name,
    path: wire(dir),
    git: info !== null,
    origin: info?.origin ?? null,
    branch: info?.branch ?? null,
    mtimeMs: st.mtimeMs,
    sizeBytes: await sizeOf(dir, budget, skip),
    worktrees: [],
  };
}

/** `<folder>/.loxaic/worktrees` when it is a real directory with no link on the way, else null. */
async function worktreesDir(folder: string): Promise<string | null> {
  const dir = path.join(folder, WORKTREES_SUBDIR);
  try {
    const st = await lstat(dir);
    if (!st.isDirectory() || (await realpath(dir)) !== path.join(await realpath(folder), WORKTREES_SUBDIR)) return null;
    return dir;
  } catch {
    return null;
  }
}

export async function listFolders(dir: string, wire: (p: string) => string, now = Date.now, opts: { sizes?: boolean } = {}): Promise<LocalFolderList> {
  // No sizes: a budget already spent, so every size is null at once.
  const budget = { deadline: opts.sizes === false ? 0 : now() + SIZE_BUDGET_MS };
  const entries = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_LISTED_FOLDERS);
  const out: LocalFolder[] = [];
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    const wtDir = await worktreesDir(child);
    let folder: LocalFolder;
    try {
      folder = await describe(child, entry.name, wire, budget, wtDir ?? undefined);
    } catch {
      continue; // Gone while listing.
    }
    if (wtDir) {
      const worktrees = (await readdir(wtDir, { withFileTypes: true }).catch(() => []))
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && LOXAIC_FOLDER_RE.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const wt of worktrees) {
        try {
          folder.worktrees.push(await describe(path.join(wtDir, wt.name), wt.name, wire, budget));
        } catch {
          // Gone while listing.
        }
      }
    }
    out.push(folder);
  }
  return { root: wire(dir), folders: out };
}

export class FolderRemovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderRemovalError";
  }
}

/**
 * Removes `target` if, and only if, it is a folder Loxaic made: see the top of
 * this file. `rootsReal` are the approved folders' real paths, read now.
 */
export async function removeFolder(target: string, rootsReal: string[]): Promise<void> {
  if (!path.isAbsolute(target)) throw new FolderRemovalError(`${target} is not an absolute path`);
  const name = path.basename(target);
  if (!LOXAIC_FOLDER_RE.test(name)) throw new FolderRemovalError(`${target} is not a folder Loxaic made`);
  // The parent's real path, and the folder itself as a name in it: a link
  // there is refused below rather than followed.
  let parentReal: string;
  try {
    parentReal = await realpath(path.dirname(target));
  } catch {
    throw new FolderRemovalError(`${target} is not there`);
  }
  const real = path.join(parentReal, name);
  let st;
  try {
    st = await lstat(real);
  } catch {
    throw new FolderRemovalError(`${target} is not there`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new FolderRemovalError(`${target} is not a folder`);
  if (rootsReal.includes(real)) throw new FolderRemovalError(`${target} is a folder you chose for Loxaic`);

  // Directly inside an approved folder…
  const directChild = rootsReal.includes(parentReal);
  // …or a worktree in `<clone>/.loxaic/worktrees`, the clone directly inside one.
  const worktreesSuffix = path.join(path.sep, WORKTREES_SUBDIR);
  const clone = parentReal.endsWith(worktreesSuffix) ? parentReal.slice(0, -worktreesSuffix.length) : null;
  const inClone = clone !== null && rootsReal.includes(path.dirname(clone));
  if (!directChild && !inClone) throw new FolderRemovalError(`${target} is not directly inside a folder you chose for Loxaic`);

  // Removes links inside as links, never what they point to.
  await rm(real, { recursive: true });
}
