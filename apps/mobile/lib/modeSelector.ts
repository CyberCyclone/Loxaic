import type { PermissionMode } from '@loxaic/api-client';

/**
 * What the agent's mode selector shows (#311). The selector is the mode the
 * next message is sent in, and the one a run going on screen is switched to.
 * It used to start at Manual on every load, whatever the run was doing, so a
 * thread picked as Auto came back Manual after a reload and its next message
 * went out in Manual with nobody noticing.
 */

/** What the selector follows on the thread on screen. */
export interface SelectorSource<M extends PermissionMode = PermissionMode> {
  /** The thread on screen, or null for a new one not yet sent. */
  convId: string | null;
  /** Its live run's mode as the server says it is, or null with none going. */
  runMode: M | null;
  /** The thread's last mode, as the server stored it — the owner's own,
   * so null for anyone else (`ownStoredMode`) — or null if never. */
  storedMode: M | null;
  /** What a thread that already exists shows when it has neither: a chat
   * from before chats stored a mode, or anyone's but the owner's, ran in
   * Manual, so it opens in Manual rather than in whatever the switch said
   * last. Absent keeps the switch, as for a new thread. */
  fallback?: M;
}

/**
 * The stored mode this person's selector may follow: only the owner's. It is
 * the owner's last send or pick, and an editor shown it would send their own
 * next message in the owner's mode without having chosen it. Absent role is
 * a thread created here, which is always the creator's.
 */
export function ownStoredMode(conv: { role?: 'viewer' | 'editor' | 'owner'; permissionMode?: PermissionMode | null } | undefined): PermissionMode | null {
  if (!conv || (conv.role !== undefined && conv.role !== 'owner')) return null;
  return conv.permissionMode ?? null;
}

/**
 * The selector after what it follows changed from `prev` to `next`.
 *
 * Opening a thread shows its last mode, else its live run's (a thread from
 * before the mode was stored), else keeps the pick (a new thread). The last
 * mode first: it is the run's own unless Planning was picked for the next
 * message while the run went on, and that pick must survive leaving and
 * coming back. On the same thread the selector moves only when the run's mode
 * itself changes — the run starting, a switch from another device, or the
 * mode first heard on a load or reconnect — and never on a resync that says
 * the same, so that same pick stays put while the run finishes. It also takes
 * a new last mode (a pick on another device, the row read late) unless the
 * selector was moved away from the old one here.
 */
export function followSelector<M extends PermissionMode>(selector: M, prev: SelectorSource<M> | null, next: SelectorSource<M>): M {
  if (next.convId === null) return selector;
  if (prev?.convId !== next.convId) return next.storedMode ?? next.runMode ?? next.fallback ?? selector;
  if (next.runMode !== null && next.runMode !== prev.runMode) return next.runMode;
  if (next.storedMode !== null && next.storedMode !== prev.storedMode && (prev.storedMode === null || selector === prev.storedMode)) {
    return next.storedMode;
  }
  return selector;
}

/**
 * Which reads of a thread's stored mode may still be applied. A read started
 * before a pick here, or before the server's word of a pick (`conversation.mode`),
 * carries the mode from before it; landing late, it would put the switch
 * back and send the next message in a mode nobody chose now.
 */
export class ModeReads {
  private readonly moves = new Map<string, number>();

  /** A pick on this thread, here or anywhere: every read under way is older. */
  moved(convId: string): void {
    this.moves.set(convId, (this.moves.get(convId) ?? 0) + 1);
  }

  /** A read starting: what to hand `fresh` with its reply. */
  start(convId: string): number {
    return this.moves.get(convId) ?? 0;
  }

  /** A read of every thread's mode starting (the list): whether each row's
   * reply is still the latest word when it lands. */
  startAll(): (convId: string) => boolean {
    const at = new Map(this.moves);
    return (convId) => (this.moves.get(convId) ?? 0) === (at.get(convId) ?? 0);
  }

  /** Whether a reply to a read started at `token` is still the latest word. */
  fresh(convId: string, token: number): boolean {
    return (this.moves.get(convId) ?? 0) === token;
  }
}

export const MODE_LABELS: Record<PermissionMode, string> = { planning: 'Planning', manual: 'Manual', auto: 'Auto' };

/**
 * What to say when a pick does not reach the run going: Planning, in or out,
 * applies from the next message, since its prompt and tools are fixed for the
 * run (the server's `liveModeAfter`). Null when the run switches, or none is
 * going.
 */
export function modeChangeNotice(runMode: PermissionMode | null, picked: PermissionMode): string | null {
  if (runMode === null || runMode === picked) return null;
  if (runMode !== 'planning' && picked !== 'planning') return null;
  return `${MODE_LABELS[picked]} starts with your next message. This run stays in ${MODE_LABELS[runMode]}.`;
}

/** A mode as a chat's switch shows it: a chat has no Planning, so a stored
 * Planning (a thread from elsewhere) is no mode at all here. */
export function chatModeOf(mode: PermissionMode | null | undefined): Exclude<PermissionMode, 'planning'> | null {
  return mode === 'manual' || mode === 'auto' ? mode : null;
}

/** What a routine's mode reads as in its editor: its own, or Auto for a new
 * one. A routine from a server too old to have a mode runs in Manual there,
 * and says so. */
export function routineModeOf(editing: { permissionMode?: PermissionMode | null } | null | undefined): Exclude<PermissionMode, 'planning'> {
  if (!editing) return 'auto';
  return chatModeOf(editing.permissionMode) ?? 'manual';
}
