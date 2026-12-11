import { describe, expect, it } from 'vitest'
import type { ExecutorStorage, StorageEntry } from '@loxaic/api-client'
import { cleanupChoice, cleanupLabel, cleanupNote, removalLine, sizeLabel, staleListingNote, storageMachine, storageRows, storageTotal } from './deviceStorage'

const MB = 1024 ** 2

function entry(over: Partial<StorageEntry> & { name: string }): StorageEntry {
  return {
    path: `/L/${over.name}`,
    kind: 'folder',
    git: true,
    repo: null,
    origin: null,
    branch: null,
    madeByLoxaic: true,
    sizeBytes: MB,
    mtimeMs: 0,
    usedBy: [],
    abandoned: true,
    work: { work: 'none' },
    worktrees: [],
    ...over,
  }
}

/** A clone Loxaic made with a worktree a chat uses and an abandoned one; an
 * abandoned folder; one holding files not in git; the person's own clone with
 * an abandoned worktree in it. */
function storage(): ExecutorStorage {
  const wt = (name: string, over: Partial<StorageEntry> = {}) => entry({ name, kind: 'worktree', path: `/L/c/.loxaic/worktrees/${name}`, ...over })
  return {
    root: '/L',
    entries: [
      entry({
        name: '2026-12-01-clone001',
        repo: 'octo/app',
        branch: 'main',
        usedBy: [{ conversationId: 'c1', title: 'Fix parser' }],
        abandoned: false,
        worktrees: [
          wt('2026-12-02-wt000001', { repo: 'octo/app', branch: 'loxaic/fix-parser', usedBy: [{ conversationId: 'c1', title: 'Fix parser' }], abandoned: false }),
          wt('2026-12-02-wt000002', { repo: 'octo/app', branch: null }),
        ],
      }),
      entry({ name: '2026-12-03-plain001', sizeBytes: 2 * MB }),
      entry({ name: '2026-12-03-notes001', git: false, work: { work: 'notGit' } }),
      entry({ name: 'my-clone', madeByLoxaic: false, sizeBytes: null, work: { work: 'uncommitted' }, worktrees: [wt('2026-12-04-wt000003', { sizeBytes: 3 * MB })] }),
    ],
  }
}

describe('storageRows', () => {
  it('lists each folder then its worktrees, saying who uses it, what is abandoned, and what holds work', () => {
    const rows = storageRows(storage())
    expect(rows.map((r) => [r.name, r.kind])).toEqual([
      ['2026-12-01-clone001', 'folder'],
      ['2026-12-02-wt000001', 'worktree'],
      ['2026-12-02-wt000002', 'worktree'],
      ['2026-12-03-plain001', 'folder'],
      ['2026-12-03-notes001', 'folder'],
      ['my-clone', 'folder'],
      ['2026-12-04-wt000003', 'worktree'],
    ])
    expect(rows[0]).toMatchObject({ chats: [{ conversationId: 'c1', title: 'Fix parser' }], lines: [] })
    expect(rows[2]).toMatchObject({ abandoned: true, removeAnyway: false, lines: ['Abandoned: no chat on this server uses it.'] })
    expect(rows[4]).toMatchObject({ removeAnyway: true, lines: ['Abandoned: no chat on this server uses it.', 'Has files that are not in git, so a clean-up keeps it.'] })
    // The person's own folder is never abandoned, never removable here.
    expect(rows[5]).toMatchObject({ abandoned: false, removeAnyway: false, size: '?', lines: ['Yours: Loxaic did not make it, so it is never cleaned up.'] })
  })

  it('names every chat using a folder, and says why a folder could not be checked', () => {
    const chats = ['a', 'b', 'c', 'd'].map((t) => ({ conversationId: t, title: t }))
    const many = entry({ name: 'x', usedBy: chats, abandoned: false, work: { work: 'unknown', detail: 'its git config sets core.fsmonitor' } })
    const [r] = storageRows({ root: '/L', entries: [many] })
    expect(r.chats).toEqual(chats)
    expect(r.lines).toEqual(["Couldn't be checked for work, so a clean-up keeps it (its git config sets core.fsmonitor)."])
  })

  it('says a stash keeps a folder', () => {
    const [r] = storageRows({ root: '/L', entries: [entry({ name: 'x', usedBy: [], abandoned: true, work: { work: 'stashed' } })] })
    expect(r.lines).toEqual(['Abandoned: no chat on this server uses it.', 'Has stashed changes, so a clean-up keeps it.'])
  })

  it('names a folder by its repository and branch, a worktree by its branch, and falls back to the folder name', () => {
    const rows = storageRows(storage())
    expect(rows.map((r) => [r.title, r.detail])).toEqual([
      ['octo/app', '2026-12-01-clone001 · on main'],
      ['Worktree on loxaic/fix-parser', '2026-12-02-wt000001'],
      ['Worktree 2026-12-02-wt000002', '2026-12-02-wt000002'],
      ['2026-12-03-plain001', '2026-12-03-plain001 · no remote'],
      ['2026-12-03-notes001', '2026-12-03-notes001 · not a git clone'],
      ['my-clone', 'my-clone · no remote'],
      ['Worktree 2026-12-04-wt000003', '2026-12-04-wt000003'],
    ])
    const elsewhere = (origin: string) => storageRows({ root: '/L', entries: [entry({ name: 'e', origin, branch: 'dev' })] })[0]
    expect(elsewhere('https://gitlab.example/team/thing.git')).toMatchObject({ title: 'gitlab.example/team/thing', detail: 'e · on dev' })
    expect(elsewhere('git@gitlab.example:team/thing.git').title).toBe('gitlab.example/team/thing')
    expect(elsewhere('ssh://git@gitlab.example:2222/team/thing.git').title).toBe('gitlab.example:2222/team/thing')
  })
})

describe('sizes', () => {
  it('says "?" for a size that could not be counted, and totals what could', () => {
    expect(sizeLabel(null)).toBe('?')
    expect(storageTotal(storage())).toEqual({ bytes: 9 * MB, partial: true })
  })
})

describe('cleanupChoice', () => {
  it('abandoned: what Loxaic made that no chat uses, minus what holds work', () => {
    expect(cleanupChoice(storage(), 'abandoned')).toEqual({ count: 3, bytes: 6 * MB, partial: false, kept: 1, unchecked: 0, chats: 0 })
  })

  it('all: everything Loxaic made, a folder with its worktrees, and the chats whose folder goes', () => {
    // clone001 (+2 worktrees), plain001, wt000003; notes001 kept.
    expect(cleanupChoice(storage(), 'all')).toEqual({ count: 3, bytes: 8 * MB, partial: false, kept: 1, unchecked: 0, chats: 1 })
  })

  it('counts what was not checked in time as going, up to, since the clean-up checks it first', () => {
    const s = storage()
    s.entries[1] = { ...s.entries[1], work: { work: 'unchecked' } }
    const abandoned = cleanupChoice(s, 'abandoned')
    expect(abandoned).toEqual({ count: 3, bytes: 6 * MB, partial: false, kept: 1, unchecked: 1, chats: 0 })
    expect(cleanupLabel('abandoned', abandoned)).toBe('Remove abandoned (up to 3 folders, up to 6 MB)')
    expect(cleanupNote(abandoned, cleanupChoice(s, 'all'))).toMatch(/1 folder was not checked for work in time; the clean-up checks first and keeps any that hold work\./)
    const row = storageRows(s).find((r) => r.name === '2026-12-03-plain001')
    expect(row?.lines).toContain('Not checked for work yet: a clean-up checks it first, and keeps it if it holds any.')
    expect(row?.lines.join(' ')).not.toMatch(/so a clean-up keeps it/)
  })

  it('labels each button with what it removes, and the question with what it never does', () => {
    const abandoned = cleanupChoice(storage(), 'abandoned')
    const all = cleanupChoice(storage(), 'all')
    expect(cleanupLabel('abandoned', abandoned)).toBe('Remove abandoned (3 folders, 6 MB)')
    expect(cleanupLabel('all', { ...all, count: 1, partial: true })).toBe('Remove everything Loxaic made (1 folder, at least 8 MB)')
    expect(cleanupNote(abandoned, all)).toMatch(/never removed.*stays\. Files git ignores .* go with their folder\. Removing everything takes the folders of 1 chat still using them/)
    const none = { count: 0, bytes: 0, partial: false, kept: 0, unchecked: 0, chats: 0 }
    expect(cleanupNote(none, none)).toMatch(/nothing to remove right now/)
    expect(cleanupNote(abandoned, all)).not.toMatch(/not checked/)
  })
})

describe('staleListingNote', () => {
  it('says why the listing could not be asked again, once, and that it is from before', () => {
    expect(staleListingNote('Mac', "EACCES: permission denied, scandir '/L'")).toBe(
      "Couldn't ask Mac again: EACCES: permission denied, scandir '/L'. What is shown is from before.",
    )
    expect(staleListingNote('Mac', 'Mac is not connected.')).toBe("Couldn't ask Mac again: Mac is not connected. What is shown is from before.")
    expect(staleListingNote('Mac', null)).toBe("Couldn't ask Mac again. What is shown is from before.")
    expect(staleListingNote('Mac', 'fetch failed', true)).toBe("Can't reach your server, so Mac wasn't asked again. What is shown is from before.")
  })
})

describe('removalLine', () => {
  it('says what went and, by name, what stayed and why', () => {
    const rows = storageRows(storage())
    expect(removalLine({ removed: ['/L/2026-12-03-plain001'], kept: [] }, rows)).toBe('Removed 1 folder.')
    expect(
      removalLine({ removed: [], kept: [{ path: '/L/2026-12-03-notes001', reason: 'It has files that are not in git, so they are nowhere else.' }] }, rows),
    ).toBe('Nothing was removed. Kept 2026-12-03-notes001: it has files that are not in git, so they are nowhere else.')
    expect(
      removalLine({ removed: [], kept: [{ path: '/L/2026-12-01-clone001', reason: 'A chat is running in it.' }] }, rows),
    ).toBe('Nothing was removed. Kept octo/app (2026-12-01-clone001): a chat is running in it.')
  })
})

describe('storageMachine', () => {
  it('opens a desktop with a Loxaic folder that can list it, and says why not otherwise', () => {
    const caps = { direct: true, container: false }
    expect(storageMachine({ defaultRoot: '/L', capabilities: { ...caps, storage: true } })).toEqual({ opens: true, line: '/L' })
    expect(storageMachine({ defaultRoot: '/L', capabilities: caps }).opens).toBe(false)
    expect(storageMachine({ defaultRoot: '/L', capabilities: caps }).line).toMatch(/^Update Loxaic there/)
    expect(storageMachine({ defaultRoot: null, capabilities: { ...caps, storage: true } })).toEqual({ opens: false, line: 'It has no Loxaic folder.' })
  })
})
