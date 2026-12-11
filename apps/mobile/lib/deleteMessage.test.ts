import { describe, expect, it } from 'vitest'
import { deleteConversationMessage, deleteRoutineMessage, folderChoice, IGNORED_GO, madeFolder, offersRemovalBelow, type FolderAnswer } from './deleteMessage'

/**
 * The dialog exists to tell someone what they are about to lose, so a wrong
 * sentence here is the one kind of wrong that matters most: it is read at the
 * moment the decision is made, and it cannot be taken back afterwards.
 */
describe('deleteConversationMessage', () => {
  it('names the conversation and who else loses it', () => {
    const msg = deleteConversationMessage('Quarterly numbers', 'chat', null)
    expect(msg).toContain('“Quarterly numbers”')
    expect(msg).toContain('anyone it is shared with')
  })

  describe('an agent run, whose files are the part nobody guesses', () => {
    it('warns that a server-side workspace goes with it', () => {
      for (const kind of ['scratch', 'github'] as const) {
        const msg = deleteConversationMessage('Fix the parser', 'agent', null, kind)
        expect(msg).toContain('workspace is destroyed')
        expect(msg).toContain('never pushed')
      }
    })

    it('does NOT claim that for a local workspace — the folder is the user’s own', () => {
      // executor/service.ts's destroy removes a container at most, "never the
      // folder that was mounted into it", and for a direct workspace it is not
      // called at all. The old copy was keyed on the surface alone, so it made
      // this claim about every agent run — most alarming exactly where it was
      // false, about the one workspace holding work a user can really lose.
      const msg = deleteConversationMessage('Fix the parser', 'agent', null, 'local')
      expect(msg).not.toContain('workspace is destroyed')
      expect(msg).not.toContain('never pushed')
      expect(msg).toContain('left exactly as it is')
      // Its rewind copies are in the home directory, and an offline machine keeps them.
      expect(msg).toContain('~/.loxaic/checkpoints')
    })

    it('points at the question below for a folder Loxaic made, and promises nothing about it', () => {
      const msg = deleteConversationMessage('Fix the parser', 'agent', null, 'local', true)
      expect(msg).toContain('stays unless you remove it below')
      expect(msg).not.toContain('left exactly as it is')
      expect(msg).toContain('~/.loxaic/checkpoints')
    })

    it('says nothing about a workspace on the chat surface', () => {
      const msg = deleteConversationMessage('A chat', 'chat', null, 'github')
      expect(msg).not.toContain('workspace')
    })
  })

  describe('the retention policy, which is the server’s answer and not a guess', () => {
    it('says the messages are erased when nothing is kept', () => {
      expect(deleteConversationMessage('x', 'chat', null)).toContain('the messages are erased')
    })

    it('names the window when they are kept, and who can read them', () => {
      const msg = deleteConversationMessage('x', 'chat', 30)
      expect(msg).toContain('30 days')
      expect(msg).toContain('administrator')
      expect(msg).not.toContain('erased — ')
    })

    it('says "1 day" rather than "1 days"', () => {
      expect(deleteConversationMessage('x', 'chat', 1)).toContain('for 1 day ')
    })

    it('claims neither outcome while the policy is still unknown', () => {
      // Guessing either way is a promise about someone else's data:
      // "permanently" understates what an admin could still read, and naming a
      // window promises something this deployment may not do.
      const msg = deleteConversationMessage('x', 'chat', undefined)
      expect(msg).not.toContain('erased')
      expect(msg).not.toContain('days')
      expect(msg).toContain('cannot undo this yourself')
    })
  })
})

describe('deleteRoutineMessage', () => {
  it('names the routine and counts the chats that go with it', () => {
    // The count is the part someone needs before agreeing: "delete this
    // routine" reads very differently against 0 chats and against 40.
    expect(deleteRoutineMessage('Morning digest', 3, null)).toContain('“Morning digest”')
    expect(deleteRoutineMessage('x', 3, null)).toContain('Its 3 chats go with it')
    expect(deleteRoutineMessage('x', 1, null)).toContain('Its 1 chat goes with it')
    expect(deleteRoutineMessage('x', 0, null)).toContain('no chats yet')
  })

  it('claims no number while the count is unknown', () => {
    // Unknown used to be coerced to 0, which read "It has no chats yet." for a
    // routine with forty — permanently, if the count request failed. That is a
    // positive claim that nothing is lost, made at the moment of deciding.
    const msg = deleteRoutineMessage('x', null, null)
    expect(msg).not.toContain('no chats')
    expect(msg).not.toMatch(/\d+ chats?/)
    expect(msg).toContain('Every chat its runs have produced goes with it')
  })

  it('says the schedule stops, which is the other half of what is lost', () => {
    expect(deleteRoutineMessage('x', 0, null)).toContain('stop running on its schedule')
  })

  it('follows the same three-way retention split as a chat', () => {
    expect(deleteRoutineMessage('x', 2, null)).toContain('erased')
    const kept = deleteRoutineMessage('x', 2, 30)
    expect(kept).toContain('30 days')
    expect(kept).toContain('administrator')
    // The routine row is never retained — only its chats are. Saying otherwise
    // would promise a recovery this server will not do.
    expect(kept).toContain('The routine itself is erased')
  })

  it('says "1 day" rather than "1 days"', () => {
    expect(deleteRoutineMessage('x', 1, 1)).toContain('for 1 day ')
  })

  it('claims neither outcome while the policy is still unknown', () => {
    const msg = deleteRoutineMessage('x', 2, undefined)
    expect(msg).not.toContain('erased')
    expect(msg).not.toContain('days')
    expect(msg).toContain('cannot undo this yourself')
  })
})

describe('madeFolder', () => {
  it('is a new folder or a worktree Loxaic made, never a folder the person picked or a clone used as it is', () => {
    expect(madeFolder({ kind: 'local', newFolder: true })).toBe(true)
    expect(madeFolder({ kind: 'local', github: { worktreeOf: '/x/clone' } })).toBe(true)
    // A run started on this device holds the choice it was started with.
    expect(madeFolder({ kind: 'local', github: { worktree: true } })).toBe(true)
    expect(madeFolder({ kind: 'local', github: { reused: true } })).toBe(false)
    expect(madeFolder({ kind: 'local' })).toBe(false)
    expect(madeFolder({ kind: 'local', github: {} })).toBe(false)
    expect(madeFolder({ kind: 'github', newFolder: true })).toBe(false)
    expect(madeFolder(null)).toBe(false)
  })
})

describe('folderChoice', () => {
  const base = { path: '/m/Loxaic/2026-12-10-abcd1234', machine: 'Mac' }
  const answer = (a: object) => ({ ...base, kind: 'worktree', ...a }) as FolderAnswer

  it('offers removal only when the machine says it can go, saying ignored files go with it', () => {
    expect(folderChoice(answer({ state: 'removable' }))).toEqual({ offerRemove: true, removeLabel: 'Delete the run and its worktree', note: IGNORED_GO })
    expect(IGNORED_GO).toMatch(/git ignores.*\.env.*go with it/)
    expect(folderChoice({ ...base, kind: 'folder', state: 'removable' }).removeLabel).toBe('Delete the run and its folder')
    // Not a clone (so empty): nothing git ignores is there to go.
    expect(folderChoice({ ...base, kind: 'folder', state: 'removable', git: false })).toEqual({ offerRemove: true, removeLabel: 'Delete the run and its folder', note: null })
    expect(folderChoice({ ...base, kind: 'folder', state: 'removable', git: true }).note).toBe(IGNORED_GO)
  })

  it('says why it stays, and where to remove it later', () => {
    const offline = folderChoice(answer({ state: 'offline' }))
    expect(offline.offerRemove).toBe(false)
    expect(offline.note).toBe("Mac is offline, so its worktree stays. Remove it later from Mac's Storage in Settings → Devices.")
    expect(folderChoice(answer({ state: 'tooOld' })).note).toMatch(/too old/)
    expect(folderChoice(answer({ state: 'shared', chats: 1 })).note).toBe('Another run works in its worktree, so it stays.')
    expect(folderChoice(answer({ state: 'shared', chats: 3 })).note).toBe('3 other runs work in its worktree, so it stays.')
    expect(folderChoice(answer({ state: 'work', work: { work: 'uncommitted' } })).note).toMatch(/^Its worktree has changes that are not committed, so it stays\./)
    expect(folderChoice(answer({ state: 'work', work: { work: 'unpushed' } })).note).toMatch(/commits that are not on GitHub/)
    expect(folderChoice(answer({ state: 'work', work: { work: 'notGit' } })).note).toMatch(/files that are not in git/)
    expect(folderChoice(answer({ state: 'work', work: { work: 'stashed' } })).note).toMatch(/^Its worktree has stashed changes, so it stays\./)
    expect(folderChoice(answer({ state: 'work', work: { work: 'unknown', detail: 'its git config sets core.fsmonitor' } })).note).toMatch(
      /couldn't be checked for work \(its git config sets core\.fsmonitor\), so it stays/,
    )
    for (const state of ['offline', 'tooOld', 'shared', 'work'] as const) {
      expect(folderChoice(answer({ state, chats: 1, work: { work: 'notGit' } })).offerRemove).toBe(false)
    }
  })

  it('lets the message promise a choice below only while one is offered or being checked', () => {
    expect(offersRemovalBelow(answer({ state: 'removable' }))).toBe(true)
    expect(offersRemovalBelow('checking')).toBe(true)
    // The server found no folder of its own, or it cannot go now: nothing below to choose.
    expect(offersRemovalBelow(null)).toBe(false)
    expect(offersRemovalBelow('failed')).toBe(false)
    expect(offersRemovalBelow(answer({ state: 'offline' }))).toBe(false)
  })

  it('keeps "still checking" and "could not check" apart from "nothing to ask"', () => {
    expect(folderChoice(null)).toEqual({ offerRemove: false, removeLabel: '', note: null })
    expect(folderChoice('checking')).toMatchObject({ offerRemove: false, note: 'Checking its folder…' })
    expect(folderChoice('failed').offerRemove).toBe(false)
    expect(folderChoice('failed').note).toMatch(/^Couldn't check its folder, so it stays/)
  })
})
