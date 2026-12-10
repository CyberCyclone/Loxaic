/**
 * A desktop's Storage settings, decided: which folders in its Loxaic folder
 * Loxaic made, which chats still use each, which are abandoned, and what a
 * clean-up would remove. Pure, so every decision is pinned by a unit test;
 * agent/workspace-storage.ts asks the machine and does the removing.
 *
 * "Abandoned" can only mean no chat *on this server* uses it: several servers
 * can share one machine, and none of them knows the others' chats.
 */
import { LOXAIC_FOLDER_RE, type LocalFolder } from "../executor/protocol.ts";
import { repoOfOrigin } from "../executor/origin.ts";

/** What a folder holds that is nowhere else, as far as Loxaic can tell.
 * Anything but `none` keeps it out of a clean-up. */
export type FolderWork = "none" | "uncommitted" | "unpushed" | "notGit" | "unknown";

export interface FolderWorkAnswer {
  work: FolderWork;
  /** Why it is `unknown`: the git config key that stopped the check, or what failed. */
  detail?: string;
}

/** A live chat's local workspace on this machine. */
export interface ChatUse {
  conversationId: string;
  title: string;
  path: string;
}

export interface StorageEntry {
  name: string;
  path: string;
  kind: "folder" | "worktree";
  git: boolean;
  /** The GitHub repository its origin names (`owner/name`); null when it has
   * none, or one that is not on GitHub. */
  repo: string | null;
  /** Its origin as written, for one that is not on GitHub; credentials removed. */
  origin: string | null;
  /** The branch checked out there, or null. */
  branch: string | null;
  /** Named the way Loxaic names what it makes: the only kind a clean-up or
   * the executor will remove. */
  madeByLoxaic: boolean;
  sizeBytes: number | null;
  mtimeMs: number;
  /** The chats using it, a clone's worktrees' included. */
  usedBy: { conversationId: string; title: string }[];
  abandoned: boolean;
  worktrees: StorageEntry[];
}

/**
 * `p` relative to whichever of `roots` it starts with, or null. The machine
 * answers with real paths, while a new folder's workspace was named from the
 * Loxaic folder as the desktop announced it, so both spellings are matched.
 */
export function relativeTo(roots: readonly string[], p: string): string | null {
  for (const root of roots) {
    const base = root.endsWith("/") ? root : `${root}/`;
    if (p === root) return "";
    if (p.startsWith(base)) return p.slice(base.length);
  }
  return null;
}

function usersOf(rel: string | null, uses: readonly { rel: string | null; conversationId: string; title: string }[]) {
  if (rel === null) return [];
  return uses
    .filter((u) => u.rel !== null && (u.rel === rel || u.rel.startsWith(`${rel}/`)))
    .map((u) => ({ conversationId: u.conversationId, title: u.title }));
}

export function classifyStorage(folders: readonly LocalFolder[], chats: readonly ChatUse[], roots: readonly string[]): StorageEntry[] {
  const uses = chats.map((c) => ({ ...c, rel: relativeTo(roots, c.path) }));
  const entry = (f: LocalFolder, kind: StorageEntry["kind"], worktrees: StorageEntry[]): StorageEntry => {
    const usedBy = usersOf(relativeTo(roots, f.path), uses);
    return {
      name: f.name,
      path: f.path,
      kind,
      git: f.git,
      repo: f.origin ? repoOfOrigin(f.origin) : null,
      origin: f.origin,
      branch: f.branch,
      madeByLoxaic: LOXAIC_FOLDER_RE.test(f.name),
      sizeBytes: f.sizeBytes,
      mtimeMs: f.mtimeMs,
      usedBy,
      abandoned: usedBy.length === 0,
      worktrees,
    };
  };
  return folders.map((f) => entry(f, "folder", f.worktrees.map((wt) => entry(wt, "worktree", []))));
}

/** Every entry and worktree, flattened, in listing order. */
export function allEntries(entries: readonly StorageEntry[]): StorageEntry[] {
  return entries.flatMap((e) => [e, ...e.worktrees]);
}

export type CleanupMode = "abandoned" | "all";

/**
 * What a clean-up would remove, before the work check: only what Loxaic made.
 * A folder that goes takes its worktrees with it, so they are not named
 * apart; a worktree in a folder that stays (the person's own clone, or one a
 * chat still uses) is named on its own.
 */
export function cleanupTargets(entries: readonly StorageEntry[], mode: CleanupMode): StorageEntry[] {
  const eligible = (e: StorageEntry) => e.madeByLoxaic && (mode === "all" || e.abandoned);
  const out: StorageEntry[] = [];
  for (const e of entries) {
    if (eligible(e)) out.push(e);
    else out.push(...e.worktrees.filter(eligible));
  }
  return out;
}

/** The entry at `path`, a worktree included, or null. */
export function findEntry(entries: readonly StorageEntry[], path: string): StorageEntry | null {
  return allEntries(entries).find((e) => e.path === path) ?? null;
}

/** Why a folder stays out of a clean-up, as the person is told. */
export function keptBecause(answer: FolderWorkAnswer): string {
  switch (answer.work) {
    case "uncommitted":
      return "It has changes that are not committed.";
    case "unpushed":
      return "It has commits that are not on GitHub.";
    case "notGit":
      return "It has files that are not in git, so they are nowhere else.";
    case "unknown":
      return `Couldn't check it for work${answer.detail ? `: ${answer.detail}` : ""}.`;
    case "none":
      return "";
  }
}
