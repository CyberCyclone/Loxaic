/**
 * What the delete dialog tells someone they are about to lose.
 *
 * A pure function in its own module so it can be tested without a React Native
 * environment — the sentence is a promise about someone's data, and both of
 * the things it varies on (this deployment's retention policy, and where the
 * conversation's files actually live) have already been got wrong once.
 */

/** Where an agent conversation's files live. Absent means scratch — every row
 * that predates the column, and every conversation created without choosing. */
export type WorkspaceKind = 'scratch' | 'github' | 'local'

export function deleteConversationMessage(
  title: string,
  area: 'chat' | 'agent',
  retentionDays: number | null | undefined,
  workspaceKind?: WorkspaceKind,
  /** The local folder is one Loxaic made for this run (`madeFolder`), which
   * the dialog asks about below the message. */
  madeFolder = false,
): string {
  const noun = area === 'agent' ? 'run' : 'chat'
  const shared = `“${title}” will be removed for you and for anyone it is shared with.`
  // What happens to an agent's files is the part nobody guesses — and it
  // depends on where they are, so this must not be keyed on the surface alone.
  //
  // A scratch or GitHub workspace lives in a sandbox the server owns, and that
  // sandbox is destroyed: work the agent did and never pushed goes with it, and
  // it is not in the transcript. A **local** workspace is a folder on the
  // user's own machine, and nothing here touches it — `executor/service.ts`'s
  // destroy removes a container at most, "never the folder that was mounted
  // into it", and for a direct workspace it is not called at all. Claiming
  // otherwise would be alarming precisely where it is false, about the one
  // workspace holding work the user can actually lose.
  const workspace =
    area !== 'agent'
      ? ''
      : workspaceKind === 'local'
        ? (madeFolder
            ? ' Loxaic made its folder on your machine for this run; it stays unless you remove it below.'
            : ' The folder on your own machine is left exactly as it is — only the conversation goes.') +
          // The rewind copies of files the agent changed (#166) live in that
          // machine's home, not the folder, and only a connected machine can
          // be asked to remove them.
          ' The copies Loxaic kept there for rewinding are removed too if that machine is connected; if not, they stay in ~/.loxaic/checkpoints.'
        : ' Its workspace is destroyed too, including any commits that were never pushed.'

  if (retentionDays === undefined) {
    // The honest answer while we do not know. Naming neither outcome is better
    // than guessing: "permanently" understates what an admin can still read,
    // and naming a window promises something this server may not do.
    return `${shared}${workspace} You cannot undo this yourself.`
  }
  if (retentionDays === null) {
    return `${shared}${workspace} This cannot be undone — the messages are erased.`
  }
  const days = retentionDays === 1 ? '1 day' : `${String(retentionDays)} days`
  return (
    `${shared}${workspace} This server keeps deleted ${noun}s for ${days} so an administrator can ` +
    `review them, and then erases them. You cannot reach it again yourself.`
  )
}

/** The part of a stored workspace this module reads. */
interface LocalWorkspaceShape {
  kind: string
  newFolder?: boolean
  github?: object | null
}

/**
 * Whether a run's folder is one Loxaic made for it (a new folder, or a
 * worktree in a clone), which deleting it asks about. A folder the person
 * picked, or a clone used as it is, is theirs and is never offered. Read from
 * the stored workspace (`worktreeOf`) or, for a run started on this device,
 * the choice it was started with (`worktree`); the server judges it again.
 */
export function madeFolder(workspace: LocalWorkspaceShape | null | undefined): boolean {
  const github = workspace?.github as { worktreeOf?: unknown; worktree?: unknown } | null | undefined
  return (
    workspace?.kind === 'local' &&
    (workspace.newFolder === true || typeof github?.worktreeOf === 'string' || github?.worktree === true)
  )
}

/** What the server says of a run's folder (`getConversationFolder`), with
 * the two answers it can't give: still asking, and could not ask. */
export type FolderAnswer =
  | 'checking'
  | 'failed'
  | null
  | ({ path: string; kind: 'folder' | 'worktree'; machine: string } & (
      // `git` (absent from an older server): a clone or worktree, so what git
      // ignores there goes with it.
      | { state: 'removable'; git?: boolean }
      | { state: 'offline' }
      | { state: 'tooOld' }
      | { state: 'shared'; chats: number }
      | { state: 'work'; work: { work: 'none' | 'uncommitted' | 'unpushed' | 'stashed' | 'notGit' | 'unknown' | 'unchecked'; detail?: string } }
    ))

export interface FolderChoice {
  /** Offer "Delete the run and its folder". */
  offerRemove: boolean
  removeLabel: string
  /** Why it is not offered, or that it is being checked; null when nothing needs saying. */
  note: string | null
}

const WORK_REASON = {
  none: '',
  uncommitted: 'has changes that are not committed',
  unpushed: 'has commits that are not on GitHub',
  stashed: 'has stashed changes',
  notGit: 'has files that are not in git',
  unknown: "couldn't be checked for work",
  // Only Storage says this, but the answer's type allows it.
  unchecked: "couldn't be checked for work",
} as const

/** Said wherever a folder can be removed: the work check counts nothing git
 * ignores, which would keep nearly every clone (node_modules, build output). */
export const IGNORED_GO = 'Files git ignores there, such as .env or node_modules, go with it.'

/** Whether the dialog's message may say the folder stays "unless you remove
 * it below": only while that choice is offered, or still being checked. */
export function offersRemovalBelow(answer: FolderAnswer): boolean {
  return answer === 'checking' || folderChoice(answer).offerRemove
}

/** What the delete dialog offers for a run's folder, and says when it can't. */
export function folderChoice(answer: FolderAnswer): FolderChoice {
  if (answer === null) return { offerRemove: false, removeLabel: '', note: null }
  if (answer === 'checking') return { offerRemove: false, removeLabel: '', note: 'Checking its folder…' }
  if (answer === 'failed') {
    return { offerRemove: false, removeLabel: '', note: "Couldn't check its folder, so it stays. You can remove it later from Storage in Settings → Devices." }
  }
  const noun = answer.kind === 'worktree' ? 'worktree' : 'folder'
  const later = `Remove it later from ${answer.machine}'s Storage in Settings → Devices.`
  const removeLabel = `Delete the run and its ${noun}`
  switch (answer.state) {
    case 'removable':
      return { offerRemove: true, removeLabel, note: answer.git === false ? null : IGNORED_GO }
    case 'offline':
      return { offerRemove: false, removeLabel, note: `${answer.machine} is offline, so its ${noun} stays. ${later}` }
    case 'tooOld':
      return { offerRemove: false, removeLabel, note: `Loxaic on ${answer.machine} is too old to remove its ${noun}, so it stays. Update it there.` }
    case 'shared':
      return {
        offerRemove: false,
        removeLabel,
        note: `${answer.chats === 1 ? 'Another run works' : `${String(answer.chats)} other runs work`} in its ${noun}, so it stays.`,
      }
    case 'work': {
      const detail = answer.work.work === 'unknown' && answer.work.detail ? ` (${answer.work.detail})` : ''
      return { offerRemove: false, removeLabel, note: `Its ${noun} ${WORK_REASON[answer.work.work]}${detail}, so it stays. ${later}` }
    }
  }
}

/**
 * What deleting a *routine* takes with it.
 *
 * A separate sentence from the one above, because the thing being deleted is
 * not a conversation: it is a schedule plus every chat its runs have produced,
 * and the count is the part someone needs to see before they agree to it. The
 * retention split is the same three-way one, for the same reason — those chats
 * go through exactly the path "Delete chat" does.
 */
export function deleteRoutineMessage(
  name: string,
  /** Null while the count is unknown — still loading, or the request failed. */
  chatCount: number | null,
  retentionDays: number | null | undefined,
): string {
  // Unknown is not zero. Coercing it said "It has no chats yet." for a routine
  // with forty of them — for the moment before the count arrived, and for good
  // if the request failed — so someone confirmed a destructive action having
  // been told nothing went with it. Same rule as the retention half below:
  // when we were not told, say what is true either way and claim no number.
  const chats =
    chatCount === null
      ? 'Every chat its runs have produced goes with it.'
      : chatCount === 0
        ? 'It has no chats yet.'
        : chatCount === 1
          ? 'Its 1 chat goes with it.'
          : `Its ${String(chatCount)} chats go with it.`
  const head = `“${name}” will stop running on its schedule. ${chats}`

  if (retentionDays === undefined) {
    // Same rule as above: while the policy is still loading, claim neither
    // outcome rather than guessing at someone's data.
    return `${head} You cannot undo this yourself.`
  }
  if (retentionDays === null) {
    return `${head} This cannot be undone — the routine and its messages are erased.`
  }
  const days = retentionDays === 1 ? '1 day' : `${String(retentionDays)} days`
  return (
    `${head} The routine itself is erased; this server keeps its deleted chats for ${days} so an ` +
    `administrator can review them. You cannot reach them again yourself.`
  )
}
