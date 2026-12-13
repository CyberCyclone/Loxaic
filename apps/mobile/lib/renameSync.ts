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

/** Remembers an attempt. A row has one at a time: a second Save replaces the
 * first, and the first is no longer anything to revert or carry. */
export function beginRename(pending: Map<string, PendingRename>, localId: string, title: string): void {
  pending.set(localId, { localId, title, confirmed: false })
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

/** Whether a failed PATCH may still put the old name back: yes unless a
 * broadcast already confirmed this very attempt reached the server. */
export function mayRevertRename(pending: Map<string, PendingRename>, localId: string, title: string): boolean {
  const held = pending.get(localId)
  if (!held) return true
  return !(held.title === title && held.confirmed)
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
