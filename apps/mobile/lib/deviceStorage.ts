/**
 * A desktop's Storage page, decided: what each folder in its Loxaic folder is
 * shown as, what each clean-up would remove, and what came of one. Pure and
 * unit-tested; `DeviceStoragePage` only renders it.
 *
 * Which folders a clean-up actually removes is the server's decision, from a
 * fresh listing (agent/workspace-storage.ts); this mirrors it only to word
 * the question, so the counts it shows are the ones the server will act on.
 */
import type { ExecutorStorage, ExecutorView, StorageEntry, StorageRemoval } from '@loxaic/api-client';
import { formatBytes } from './localModels';

export interface StorageRow {
  path: string;
  name: string;
  kind: 'folder' | 'worktree';
  /** "2.1 GB", or "?" when it was too big to count in time. */
  size: string;
  /** What is said under the name, in order. */
  lines: string[];
  /** Kept out of a clean-up for its work: "Remove anyway" is offered. */
  removeAnyway: boolean;
  abandoned: boolean;
}

export function sizeLabel(bytes: number | null): string {
  return bytes === null ? '?' : formatBytes(bytes)
}

const WORK_LINE: Record<StorageEntry['work']['work'], string> = {
  none: '',
  uncommitted: 'Has changes that are not committed, so a clean-up keeps it.',
  unpushed: 'Has commits that are not on GitHub, so a clean-up keeps it.',
  notGit: 'Has files that are not in git, so a clean-up keeps it.',
  unknown: "Couldn't be checked for work, so a clean-up keeps it.",
}

function quoteList(titles: string[]): string {
  const quoted = titles.map((t) => `“${t}”`)
  return quoted.length <= 2 ? quoted.join(' and ') : `${quoted.slice(0, 2).join(', ')} and ${String(quoted.length - 2)} more`
}

function row(e: StorageEntry): StorageRow {
  const lines: string[] = []
  if (!e.madeByLoxaic) lines.push('Yours: Loxaic did not make it, so it is never cleaned up.')
  if (e.usedBy.length > 0) lines.push(`Used by ${quoteList(e.usedBy.map((u) => u.title))}.`)
  else if (e.madeByLoxaic) lines.push('Abandoned: no chat on this server uses it.')
  // The person's own folders are never cleaned up, so what they hold is not said.
  if (e.madeByLoxaic && e.work.work !== 'none') {
    lines.push(e.work.work === 'unknown' && e.work.detail ? `${WORK_LINE.unknown.slice(0, -1)} (${e.work.detail}).` : WORK_LINE[e.work.work])
  }
  return {
    path: e.path,
    name: e.name,
    kind: e.kind,
    size: sizeLabel(e.sizeBytes),
    lines,
    removeAnyway: e.madeByLoxaic && e.work.work !== 'none',
    abandoned: e.madeByLoxaic && e.abandoned,
  }
}

/** Every folder, each followed by its worktrees. */
export function storageRows(storage: ExecutorStorage): StorageRow[] {
  return storage.entries.flatMap((e) => [row(e), ...e.worktrees.map(row)])
}

/** All of it, with a folder's worktrees; `partial` when a size is unknown. */
export function storageTotal(storage: ExecutorStorage): { bytes: number; partial: boolean } {
  let bytes = 0
  let partial = false
  for (const e of storage.entries.flatMap((x) => [x, ...x.worktrees])) {
    if (e.sizeBytes === null) partial = true
    else bytes += e.sizeBytes
  }
  return { bytes, partial }
}

export type CleanupMode = 'abandoned' | 'all'

/** As `cleanupTargets` on the server: only what Loxaic made; a folder that
 * goes takes its worktrees, a worktree in a folder that stays goes alone. */
function targets(storage: ExecutorStorage, mode: CleanupMode): StorageEntry[] {
  const eligible = (e: StorageEntry) => e.madeByLoxaic && (mode === 'all' || e.abandoned)
  return storage.entries.flatMap((e) => (eligible(e) ? [e] : e.worktrees.filter(eligible)))
}

export interface CleanupChoice {
  /** Removed: holding nothing found nowhere else. */
  count: number
  bytes: number
  partial: boolean
  /** Kept for their work. */
  kept: number
  /** Chats whose folder goes (everything only). */
  chats: number
}

export function cleanupChoice(storage: ExecutorStorage, mode: CleanupMode): CleanupChoice {
  const choice: CleanupChoice = { count: 0, bytes: 0, partial: false, kept: 0, chats: 0 }
  const chats = new Set<string>()
  for (const e of targets(storage, mode)) {
    // A folder goes only if neither it nor a worktree in it holds work.
    if (e.work.work !== 'none') {
      choice.kept++
      continue
    }
    choice.count++
    for (const part of [e, ...e.worktrees]) {
      if (part.sizeBytes === null) choice.partial = true
      else choice.bytes += part.sizeBytes
      for (const u of part.usedBy) chats.add(u.conversationId)
    }
  }
  choice.chats = chats.size
  return choice
}

function folders(n: number): string {
  return n === 1 ? '1 folder' : `${String(n)} folders`
}

/** A clean-up button's label: what it removes and how much. */
export function cleanupLabel(mode: CleanupMode, choice: CleanupChoice): string {
  const what = mode === 'abandoned' ? 'Remove abandoned' : 'Remove everything Loxaic made'
  return `${what} (${folders(choice.count)}, ${choice.partial ? 'at least ' : ''}${formatBytes(choice.bytes)})`
}

/** What the clean-up question says beneath its buttons. */
export function cleanupNote(abandoned: CleanupChoice, all: CleanupChoice): string {
  const parts = ['Folders you put there yourself are never removed. Anything with work that is nowhere else stays.']
  if (all.chats > 0) {
    parts.push(
      `Removing everything takes the folders of ${all.chats === 1 ? '1 chat' : `${String(all.chats)} chats`} still using them; ` +
        'their next run starts with a fresh one.',
    )
  }
  if (abandoned.count === 0 && all.count === 0) parts.push('There is nothing to remove right now.')
  return parts.join(' ')
}

/** What came of a clean-up or a "Remove anyway". */
export function removalLine(result: StorageRemoval, rows: StorageRow[]): string {
  const name = (p: string) => rows.find((r) => r.path === p)?.name ?? p
  const removed = result.removed.length === 0 ? 'Nothing was removed.' : `Removed ${folders(result.removed.length)}.`
  if (result.kept.length === 0) return removed
  return `${removed} Kept ${result.kept.map((k) => `${name(k.path)} (${k.reason.replace(/\.$/, '')})`).join('; ')}.`
}

/** One of your connected desktops in Devices' Storage section: whether its
 * Storage can be opened, and the line beneath its name. */
export function storageMachine(e: Pick<ExecutorView, 'defaultRoot' | 'capabilities'>): { opens: boolean; line: string } {
  if (!e.defaultRoot) return { opens: false, line: 'It has no Loxaic folder.' }
  if (e.capabilities.storage !== true) return { opens: false, line: 'Update Loxaic there to see what is in its Loxaic folder.' }
  return { opens: true, line: e.defaultRoot }
}
