import { describe, expect, it } from 'vitest'
import {
  beginRename,
  endRename,
  failedRenameOutcome,
  noteRenameBroadcast,
  queueRenameForPromotion,
  takePendingRename,
  type PendingRename,
  type RenamedEvent,
} from './renameSync'

const broadcast = (conversation_id: string, title: string): RenamedEvent => ({
  type: 'conversation.renamed',
  conversation_id,
  title,
})

describe('the in-flight rename tracker', () => {
  it('reverts a failed request while nothing has confirmed the attempt', () => {
    const pending = new Map<string, PendingRename>()
    const attempt = beginRename(pending, 'a', 'Quarterly review')
    expect(failedRenameOutcome(pending, attempt)).toBe('revert')
  })

  it('counts the rename as stored once a broadcast confirms this attempt: no revert, no error', () => {
    // The PATCH wrote the row and its response died on the way back. The
    // broadcast (which this device's own socket follows) lands before the
    // request's own failure. Reverting would put back a name the server holds,
    // and "nothing was changed" would contradict every device's list.
    const pending = new Map<string, PendingRename>()
    const attempt = beginRename(pending, 'a', 'Quarterly review')
    expect(noteRenameBroadcast(pending, broadcast('a', 'Quarterly review'))).toBe(true)
    expect(failedRenameOutcome(pending, attempt)).toBe('stored')
  })

  it('still reverts when the failure is real: a broadcast for another name confirms nothing', () => {
    const pending = new Map<string, PendingRename>()
    const attempt = beginRename(pending, 'a', 'Quarterly review')
    expect(noteRenameBroadcast(pending, broadcast('a', 'Named elsewhere'))).toBe(false)
    expect(failedRenameOutcome(pending, attempt)).toBe('revert')
  })

  it('confirms nothing for a row with no attempt, and nothing after the attempt is replaced', () => {
    const pending = new Map<string, PendingRename>()
    expect(noteRenameBroadcast(pending, broadcast('a', 'Any'))).toBe(false)
    const first = beginRename(pending, 'a', 'First')
    const second = beginRename(pending, 'a', 'Second')
    // The first attempt's confirmation must not vouch for the second.
    expect(noteRenameBroadcast(pending, broadcast('a', 'First'))).toBe(false)
    expect(failedRenameOutcome(pending, second)).toBe('revert')
    // And the replaced attempt, failing, puts nothing back: the row is the
    // second Save's now.
    expect(failedRenameOutcome(pending, first)).toBe('superseded')
  })

  it('tracks each row on its own', () => {
    const pending = new Map<string, PendingRename>()
    const a = beginRename(pending, 'a', 'Same words')
    const b = beginRename(pending, 'b', 'Same words')
    noteRenameBroadcast(pending, broadcast('a', 'Same words'))
    expect(failedRenameOutcome(pending, a)).toBe('stored')
    expect(failedRenameOutcome(pending, b)).toBe('revert')
  })

  it('forgets a settled attempt, so a late broadcast vouches for nothing', () => {
    const pending = new Map<string, PendingRename>()
    const attempt = beginRename(pending, 'a', 'Done')
    endRename(pending, attempt)
    expect(pending.has('a')).toBe(false)
    expect(noteRenameBroadcast(pending, broadcast('a', 'Done'))).toBe(false)
  })

  it('an earlier attempt settling leaves a later one on the row in place, still confirmable', () => {
    // Save, close the dialog mid-request, reopen it and Save again: the first
    // request settling must not erase the second's entry, or the second's
    // broadcast has nowhere to land and its lost response reverts a stored name.
    const pending = new Map<string, PendingRename>()
    const first = beginRename(pending, 'a', 'First')
    const second = beginRename(pending, 'a', 'Second')
    endRename(pending, first)
    expect(pending.get('a')).toBe(second)
    expect(noteRenameBroadcast(pending, broadcast('a', 'Second'))).toBe(true)
    expect(failedRenameOutcome(pending, second)).toBe('stored')
  })
})

describe('a rename carried across an id promotion', () => {
  it('hands the chosen name to the row exactly once, when its real id arrives', () => {
    const queued = new Map<string, string>()
    queueRenameForPromotion(queued, 'c179', 'My offline name')
    expect(takePendingRename(queued, 'c179')).toBe('My offline name')
    // A duplicate `turn.started` patches nothing a second time.
    expect(takePendingRename(queued, 'c179')).toBeNull()
  })

  it('keeps only the newest attempt on a row', () => {
    const queued = new Map<string, string>()
    queueRenameForPromotion(queued, 'c179', 'First')
    queueRenameForPromotion(queued, 'c179', 'Second')
    expect(takePendingRename(queued, 'c179')).toBe('Second')
  })

  it('takes nothing for a row nobody renamed, and never for the real id', () => {
    const queued = new Map<string, string>()
    queueRenameForPromotion(queued, 'c179', 'Mine')
    expect(takePendingRename(queued, '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f')).toBeNull()
  })
})
