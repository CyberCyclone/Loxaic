import { describe, expect, it } from 'vitest'
import {
  beginRename,
  mayRevertRename,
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
  it('lets a failed request revert while nothing has confirmed the attempt', () => {
    const pending = new Map<string, PendingRename>()
    beginRename(pending, 'a', 'Quarterly review')
    expect(mayRevertRename(pending, 'a', 'Quarterly review')).toBe(true)
  })

  it('refuses the revert once a broadcast confirms this attempt: the server has the name', () => {
    // The PATCH wrote the row and its response died on the way back. The
    // broadcast (which this device's own socket follows) lands before the
    // request's own failure; reverting then would put back a name the server
    // holds and every other device already shows.
    const pending = new Map<string, PendingRename>()
    beginRename(pending, 'a', 'Quarterly review')
    expect(noteRenameBroadcast(pending, broadcast('a', 'Quarterly review'))).toBe(true)
    expect(mayRevertRename(pending, 'a', 'Quarterly review')).toBe(false)
  })

  it('still reverts when the failure is real: a broadcast for another name confirms nothing', () => {
    const pending = new Map<string, PendingRename>()
    beginRename(pending, 'a', 'Quarterly review')
    expect(noteRenameBroadcast(pending, broadcast('a', 'Named elsewhere'))).toBe(false)
    expect(mayRevertRename(pending, 'a', 'Quarterly review')).toBe(true)
  })

  it('confirms nothing for a row with no attempt, and nothing after the attempt is replaced', () => {
    const pending = new Map<string, PendingRename>()
    expect(noteRenameBroadcast(pending, broadcast('a', 'Any'))).toBe(false)
    beginRename(pending, 'a', 'First')
    beginRename(pending, 'a', 'Second')
    // The first attempt's confirmation must not vouch for the second.
    expect(noteRenameBroadcast(pending, broadcast('a', 'First'))).toBe(false)
    expect(mayRevertRename(pending, 'a', 'Second')).toBe(true)
  })

  it('tracks each row on its own', () => {
    const pending = new Map<string, PendingRename>()
    beginRename(pending, 'a', 'Same words')
    beginRename(pending, 'b', 'Same words')
    noteRenameBroadcast(pending, broadcast('a', 'Same words'))
    expect(mayRevertRename(pending, 'a', 'Same words')).toBe(false)
    expect(mayRevertRename(pending, 'b', 'Same words')).toBe(true)
  })

  it('reverts for a row nothing was ever attempted on', () => {
    // A revert is the caller's own question about its own attempt; an absent
    // tracker entry says nothing ever confirmed it.
    const pending = new Map<string, PendingRename>()
    expect(mayRevertRename(pending, 'gone', 'Whatever')).toBe(true)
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
