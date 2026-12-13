import type { ServerMessage } from '@loxaic/api-client'

export type RenamedEvent = Extract<ServerMessage, { type: 'conversation.renamed' }>

/**
 * Which rename is whose, while one is in flight.
 *
 * The dialog's Save is optimistic: the row shows the new name, the PATCH goes
 * out, and a failure puts the old one back. Two situations make "put it back"
 * the wrong move, and both are decided here rather than inside a hook so they
 * can be tested apart from React:
 *
 * - The PATCH wrote the row but its response never came back (a timeout on a
 *   network that died mid-request). The rename broadcast still arrives — the
 *   renaming device's own socket follows the row too — and the catch's
 *   `title === attempted` test cannot tell that confirmed write from this
 *   device's optimistic value, so it would revert a name the server holds and
 *   every other device already shows.
 * - The row has no id yet: a thread created offline, or a fork, carries a
 *   local id (`c…`, `pending-…`, `fork-…`) with no row to PATCH. The name has
 *   to survive the `turn.started` that promotes the id, and be written to the
 *   real row once it exists — otherwise the server names the row after the
 *   first message and the next list fetch drops what was chosen.
 */
export interface PendingRename {
  /** The id the row had when the rename was attempted. */
  localId: string
  /** The name being attempted; a revert touches only a row still carrying it. */
  title: string
  /** A broadcast confirming this exact attempt has been seen: the server has
   * the name, so a later request failure must not revert it. */
  confirmed: boolean
}

/** Remembers an attempt and returns it: the caller settles and ends this exact
 * attempt, never "whatever the row holds now". A row has one at a time: a
 * second Save replaces the first, and the first is no longer anything to
 * revert or carry. */
export function beginRename(pending: Map<string, PendingRename>, localId: string, title: string): PendingRename {
  const attempt: PendingRename = { localId, title, confirmed: false }
  pending.set(localId, attempt)
  return attempt
}

/** True when this broadcast confirms the row's in-flight attempt — the same
 * name, not merely the same row. Called inside the socket fold, before any
 * await, so a PATCH that fails after this point sees it. */
export function noteRenameBroadcast(pending: Map<string, PendingRename>, event: RenamedEvent): boolean {
  const held = pending.get(event.conversation_id)
  if (held?.title !== event.title) return false
  held.confirmed = true
  return true
}

/**
 * What a failed PATCH means for this attempt:
 * - `stored`: a broadcast confirmed it, so the server has the name and only
 *   the response was lost. The rename succeeded; saying "nothing was changed"
 *   would contradict the row this device and every other one now shows.
 * - `superseded`: a later Save on the row replaced it. The row's title belongs
 *   to that attempt, so this one puts nothing back — but it did fail.
 * - `revert`: the row's current, unconfirmed attempt failed: put the old name
 *   back (the caller still only touches a row carrying this attempt's name).
 */
export type FailedRename = 'stored' | 'superseded' | 'revert'

export function failedRenameOutcome(pending: Map<string, PendingRename>, attempt: PendingRename): FailedRename {
  if (attempt.confirmed) return 'stored'
  return pending.get(attempt.localId) === attempt ? 'revert' : 'superseded'
}

/** Forgets the attempt once its request has settled — only if it is still the
 * one stored. An earlier attempt finishing must not erase a later one's entry,
 * or the later one's confirmation would have nowhere to land. */
export function endRename(pending: Map<string, PendingRename>, attempt: PendingRename): void {
  if (pending.get(attempt.localId) === attempt) pending.delete(attempt.localId)
}

/** A rename attempted on a row with no server id, kept for the moment the id
 * exists. Forgets any older attempt on the row first. */
export function queueRenameForPromotion(pending: Map<string, string>, localId: string, title: string): void {
  pending.set(localId, title)
}

/** Takes the rename owed to a promoted row (at most once: a row is promoted
 * once, and a late duplicate `turn.started` must not patch again). */
export function takePendingRename(pending: Map<string, string>, localId: string): string | null {
  const title = pending.get(localId)
  pending.delete(localId)
  return title ?? null
}
