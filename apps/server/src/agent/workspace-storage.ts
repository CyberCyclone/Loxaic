/**
 * The folders Loxaic makes on a person's own machine, after the chat that
 * made them: a desktop's Storage settings (what is there, what is abandoned,
 * clean-up) and "delete the chat and its folder".
 *
 * Nothing is removed without the person asking, and nothing that holds work
 * found nowhere else (uncommitted changes, commits on no remote, files not in
 * git) unless they asked for that folder by name ("Remove anyway"). Which
 * folders may go at all is decided here from a fresh listing, never from a
 * path the client sent, and decided again by the machine itself.
 */
import { and, db, isNull, ne, sql } from "@loxaic/db";
import { conversations } from "@loxaic/db/schema";
import type { Workspace } from "@loxaic/types";
import { callExecutor, getExecutor } from "../executor/registry.ts";
import type { LocalFolder, LocalFolderList } from "../executor/protocol.ts";
import { folderWork, removeLoxaicFolder } from "../sandbox/executor-provider.ts";
import { isConversationBusy } from "../streams/registry.ts";
import { destroyConversationSandboxes } from "./sandbox-manager.ts";
import {
  classifyStorage,
  cleanupTargets,
  findEntry,
  keptBecause,
  otherChatsUsing,
  relativeTo,
  workChecked,
  type ChatUse,
  type CleanupMode,
  type FolderWorkAnswer,
  type StorageEntry,
} from "./storage-plan.ts";

/** Sizes are counted on the machine within its own budget; this is the call's. */
const LIST_FOLDERS_TIMEOUT_MS = 45_000;
/** How many folders are checked for work at once. */
const WORK_CHECKS_AT_ONCE = 4;
/** How long opening Storage may spend checking for work; anything not
 * reached by then is shown as `unchecked`, and a clean-up checks it first. */
const WORK_CHECK_BUDGET_MS = 60_000;
/** The size-free listing that tells the real path of the Loxaic folder. */
const ROOTS_TIMEOUT_MS = 15_000;

export class StorageUnavailableError extends Error {
  constructor(
    readonly code: "DESKTOP_TOO_OLD" | "NO_LOXAIC_FOLDER",
    message: string,
  ) {
    super(message);
    this.name = "StorageUnavailableError";
  }
}

export interface StorageEntryView extends StorageEntry {
  work: FolderWorkAnswer;
  worktrees: StorageEntryView[];
}

export interface StorageView {
  root: string;
  entries: StorageEntryView[];
}

/** The live chats (not deleted, not a sub-agent's) whose workspace is a folder on this machine. */
async function chatsOn(executorId: string): Promise<ChatUse[]> {
  const rows = await db
    .select({ id: conversations.id, title: conversations.title, workspace: conversations.workspace })
    .from(conversations)
    .where(
      and(
        isNull(conversations.deletedAt),
        ne(conversations.kind, "subagent"),
        sql`${conversations.workspace}->>'kind' = 'local'`,
        sql`${conversations.workspace}->>'executorId' = ${executorId}`,
      ),
    );
  return rows.flatMap((r) => {
    const ws = r.workspace as Workspace | null;
    return ws?.kind === "local" ? [{ conversationId: r.id, title: r.title, path: ws.path }] : [];
  });
}

function storageMachine(executorId: string) {
  const executor = getExecutor(executorId);
  if (!executor) return null;
  if (executor.capabilities.storage !== true) {
    throw new StorageUnavailableError("DESKTOP_TOO_OLD", `Update Loxaic on ${executor.name} to see what is in its Loxaic folder.`);
  }
  if (!executor.defaultRoot) throw new StorageUnavailableError("NO_LOXAIC_FOLDER", `${executor.name} has no Loxaic folder.`);
  return { executor, defaultRoot: executor.defaultRoot };
}

async function classified(executorId: string, defaultRoot: string) {
  const listing = await callExecutor<LocalFolderList>(executorId, "listFolders", { ref: defaultRoot }, { timeoutMs: LIST_FOLDERS_TIMEOUT_MS });
  const roots = [listing.root, defaultRoot];
  return { roots, root: listing.root, entries: classifyStorage(listing.folders, await chatsOn(executorId), roots) };
}

/** The work check, and an answer of `unknown` when it could not be asked. */
async function workOf(executorId: string, entry: Pick<StorageEntry, "path" | "kind">): Promise<FolderWorkAnswer> {
  return folderWork(executorId, entry.path, entry.kind).catch((err: unknown) => ({
    work: "unknown" as const,
    detail: err instanceof Error ? err.message : String(err),
  }));
}

async function inBatches<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

/** What is in the machine's Loxaic folder. Null when the machine is not connected. */
export async function getStorage(executorId: string, opts: { workCheckBudgetMs?: number } = {}): Promise<StorageView | null> {
  const machine = storageMachine(executorId);
  if (!machine) return null;
  const { root, entries } = await classified(executorId, machine.defaultRoot);
  const deadline = Date.now() + (opts.workCheckBudgetMs ?? WORK_CHECK_BUDGET_MS);
  const answers = await inBatches(workChecked(entries), WORK_CHECKS_AT_ONCE, async (e) => {
    // Not `unknown`: a clean-up removes it if its own check finds nothing,
    // and the person is told so rather than that it stays.
    const work: FolderWorkAnswer = Date.now() >= deadline ? { work: "unchecked" } : await workOf(executorId, e);
    return [e, work] as const;
  });
  const works = new Map(answers);
  const view = (e: StorageEntry): StorageEntryView => ({
    ...e,
    // Not checked: the person's own, which a clean-up never touches.
    work: works.get(e) ?? { work: "unknown", detail: "not checked" },
    worktrees: e.worktrees.map(view),
  });
  return { root, entries: entries.map(view) };
}

export interface RemovalResult {
  removed: string[];
  kept: { path: string; reason: string }[];
}

/**
 * Removes one entry, unless it holds work (and `force` was not given) or a
 * chat is running in it. The chats still using it lose their sandbox first,
 * so their next run makes the folder afresh rather than finding it gone.
 */
async function removeEntry(executorId: string, entry: StorageEntry, force: boolean, result: RemovalResult): Promise<void> {
  if (entry.usedBy.some((u) => isConversationBusy(u.conversationId))) {
    result.kept.push({ path: entry.path, reason: "A chat is running in it." });
    return;
  }
  if (!force) {
    const work = await workOf(executorId, entry);
    if (work.work !== "none") {
      result.kept.push({ path: entry.path, reason: keptBecause(work) });
      return;
    }
  }
  try {
    for (const use of entry.usedBy) await destroyConversationSandboxes(use.conversationId);
    const kept = await removeLoxaicFolder(executorId, entry.path, entry.kind, { force });
    if (kept) result.kept.push({ path: entry.path, reason: kept });
    else result.removed.push(entry.path);
  } catch (err) {
    result.kept.push({ path: entry.path, reason: `Couldn't remove it: ${err instanceof Error ? err.message : String(err)}` });
  }
}

/** Removes what `mode` names, from a fresh listing. Null when the machine is not connected. */
export async function cleanUpStorage(executorId: string, mode: CleanupMode): Promise<RemovalResult | null> {
  const machine = storageMachine(executorId);
  if (!machine) return null;
  const { entries } = await classified(executorId, machine.defaultRoot);
  const result: RemovalResult = { removed: [], kept: [] };
  for (const entry of cleanupTargets(entries, mode)) await removeEntry(executorId, entry, false, result);
  return result;
}

/**
 * "Remove anyway": one folder or worktree Loxaic made, named by the person,
 * work and all. Null when the machine is not connected; a path that is not
 * one Loxaic made in a fresh listing is refused.
 */
export async function removeStorageEntry(executorId: string, path: string): Promise<RemovalResult | null> {
  const machine = storageMachine(executorId);
  if (!machine) return null;
  const { entries } = await classified(executorId, machine.defaultRoot);
  const entry = findEntry(entries, path);
  if (!entry?.madeByLoxaic) return { removed: [], kept: [{ path, reason: "Loxaic did not make it, so it is yours to remove." }] };
  const result: RemovalResult = { removed: [], kept: [] };
  await removeEntry(executorId, entry, true, result);
  return result;
}

/** A workspace folder Loxaic made for one chat: a new folder, or a worktree. */
function madeFolderOf(workspace: Workspace | null | undefined) {
  if (workspace?.kind !== "local") return null;
  if (workspace.github?.worktreeOf) return { executorId: workspace.executorId, path: workspace.path, kind: "worktree" as const };
  if (workspace.newFolder) return { executorId: workspace.executorId, path: workspace.path, kind: "folder" as const };
  return null;
}

export type ConversationFolderState =
  /** `git`: a clone or worktree, so what git ignores there goes with it. */
  | { state: "removable"; git: boolean }
  | { state: "offline" }
  | { state: "tooOld" }
  | { state: "shared"; chats: number }
  | { state: "work"; work: FolderWorkAnswer };

export type ConversationFolder = { path: string; kind: "folder" | "worktree"; machine: string } & ConversationFolderState;

/**
 * What the delete dialog asks about: the folder Loxaic made for this chat,
 * and whether it can go with it. Null when the chat has no such folder (a
 * folder the person picked, or a clone reused as it is, is theirs).
 */
export async function conversationFolder(conversationId: string, workspace: Workspace | null | undefined, machineName: string): Promise<ConversationFolder | null> {
  const made = madeFolderOf(workspace);
  if (!made) return null;
  const base = { path: made.path, kind: made.kind, machine: machineName };
  const executor = getExecutor(made.executorId);
  if (!executor) return { ...base, state: "offline" };
  if (executor.capabilities.storage !== true) return { ...base, state: "tooOld" };
  let others: Awaited<ReturnType<typeof otherChatsIn>>;
  try {
    others = await otherChatsIn(made.executorId, made.path, conversationId, executor.defaultRoot ?? null);
  } catch (err) {
    return { ...base, state: "work", work: { work: "unknown", detail: `couldn't ask which chats use it: ${err instanceof Error ? err.message : String(err)}` } };
  }
  if (others.chats > 0) return { ...base, state: "shared", chats: others.chats };
  const work = await workOf(made.executorId, made);
  if (work.work !== "none") return { ...base, state: "work", work };
  // A new folder that is not a clone is removable only when empty. Not
  // found in the listing: said as for a clone, the more cautious note.
  return { ...base, state: "removable", git: made.kind === "worktree" || (others.listed?.git ?? true) };
}

/** How many other live chats work in `path` or a folder inside it, matched
 * against both spellings of the Loxaic folder: its real path comes from the
 * machine (a size-free listing), which also gives `path`'s own entry when it
 * sits directly in the Loxaic folder. Throws when the machine can't be asked. */
async function otherChatsIn(executorId: string, path: string, conversationId: string, defaultRoot: string | null): Promise<{ chats: number; listed: LocalFolder | null }> {
  const roots = defaultRoot ? [defaultRoot] : [];
  let listed: LocalFolder | null = null;
  if (defaultRoot) {
    const listing = await callExecutor<LocalFolderList>(executorId, "listFolders", { ref: defaultRoot, sizes: false }, { timeoutMs: ROOTS_TIMEOUT_MS });
    roots.unshift(listing.root);
    const rel = relativeTo(roots, path);
    listed = listing.folders.find((f) => f.name === rel) ?? null;
  }
  return { chats: otherChatsUsing(await chatsOn(executorId), path, conversationId, roots), listed };
}

/**
 * After a chat is deleted with "and its folder": removes the folder Loxaic
 * made for it, judged again now. Kept if another chat has started using it,
 * or it holds work, since the dialog was answered.
 */
export async function removeConversationFolder(conversationId: string, workspace: Workspace | null | undefined): Promise<RemovalResult | null> {
  const made = madeFolderOf(workspace);
  const executor = made ? getExecutor(made.executorId) : null;
  if (!made || !executor) return null;
  const result: RemovalResult = { removed: [], kept: [] };
  let others: number;
  try {
    others = (await otherChatsIn(made.executorId, made.path, conversationId, executor.defaultRoot ?? null)).chats;
  } catch (err) {
    result.kept.push({ path: made.path, reason: `Couldn't ask which chats use it: ${err instanceof Error ? err.message : String(err)}` });
    return result;
  }
  if (others > 0) {
    result.kept.push({ path: made.path, reason: "Another chat works in it." });
    return result;
  }
  const entry: StorageEntry = { ...made, name: "", git: true, repo: null, origin: null, branch: null, madeByLoxaic: true, sizeBytes: null, mtimeMs: 0, usedBy: [], abandoned: true, worktrees: [] };
  await removeEntry(made.executorId, entry, false, result);
  return result;
}
