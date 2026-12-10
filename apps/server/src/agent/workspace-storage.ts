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
import type { LocalFolderList } from "../executor/protocol.ts";
import { folderWork, removeLoxaicFolder } from "../sandbox/executor-provider.ts";
import { isConversationBusy } from "../streams/registry.ts";
import { destroyConversationSandboxes } from "./sandbox-manager.ts";
import {
  allEntries,
  classifyStorage,
  cleanupTargets,
  findEntry,
  keptBecause,
  relativeTo,
  type ChatUse,
  type CleanupMode,
  type FolderWorkAnswer,
  type StorageEntry,
} from "./storage-plan.ts";

/** Sizes are counted on the machine within its own budget; this is the call's. */
const LIST_FOLDERS_TIMEOUT_MS = 45_000;
/** How many folders are checked for work at once. */
const WORK_CHECKS_AT_ONCE = 4;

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
export async function getStorage(executorId: string): Promise<StorageView | null> {
  const machine = storageMachine(executorId);
  if (!machine) return null;
  const { root, entries } = await classified(executorId, machine.defaultRoot);
  const flat = allEntries(entries);
  const answers = await inBatches(flat, WORK_CHECKS_AT_ONCE, async (e) => [e, await workOf(executorId, e)] as const);
  const works = new Map(answers);
  const view = (e: StorageEntry): StorageEntryView => ({
    ...e,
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
    await removeLoxaicFolder(executorId, entry.path, entry.kind, { force });
    result.removed.push(entry.path);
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
  | { state: "removable" }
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
  const others = await otherChatsIn(made.executorId, made.path, conversationId, executor.defaultRoot ?? null);
  if (others > 0) return { ...base, state: "shared", chats: others };
  const work = await workOf(made.executorId, made);
  if (work.work !== "none") return { ...base, state: "work", work };
  return { ...base, state: "removable" };
}

/** How many other live chats work in `path` or a folder inside it. */
async function otherChatsIn(executorId: string, path: string, conversationId: string, defaultRoot: string | null): Promise<number> {
  const roots = defaultRoot ? [defaultRoot] : [];
  const rel = (p: string) => relativeTo(roots, p) ?? p;
  const target = rel(path);
  return (await chatsOn(executorId)).filter((c) => c.conversationId !== conversationId && (rel(c.path) === target || rel(c.path).startsWith(`${target}/`))).length;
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
  if ((await otherChatsIn(made.executorId, made.path, conversationId, executor.defaultRoot ?? null)) > 0) {
    result.kept.push({ path: made.path, reason: "Another chat works in it." });
    return result;
  }
  const entry: StorageEntry = { ...made, name: "", git: true, repo: null, origin: null, branch: null, madeByLoxaic: true, sizeBytes: null, mtimeMs: 0, usedBy: [], abandoned: true, worktrees: [] };
  await removeEntry(made.executorId, entry, false, result);
  return result;
}
