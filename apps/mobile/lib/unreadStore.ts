import type { NotificationCounts } from '@loxaic/types';

/**
 * Unread state: which threads have activity their reader has not looked at,
 * and the per-surface counts the sidebar shows. One copy for the whole app, so
 * the thread list, the sidebar and a settings page that renders through a
 * portal all read the same thing (the `accountDefaults.ts` pattern).
 *
 * The server is the source of truth: a dot comes from comparing
 * `conversations.activity_at` against this reader's own mark, and opening a
 * thread tells the server, which re-announces. Nothing here derives unreadness
 * from messages, and no count is invented — a figure that could not be asked
 * for stays unknown, which renders as no badge rather than as zero
 * (apps/mobile/AGENTS.md).
 */
export type UnreadSource = 'server' | 'loading' | 'failed';

export interface UnreadState {
  /**
   * Conversation id → unread. Only the ids the server has told us about, so a
   * lookup that misses is a real answer ("no news here"), not a missing key.
   */
  marks: Partial<Record<string, boolean>>;
  counts: NotificationCounts;
  source: UnreadSource;
}

export const UNKNOWN_UNREAD: UnreadState = {
  marks: {},
  counts: { chat: 0, agent: 0, routine: 0 },
  source: 'loading',
};

/**
 * Fold one conversation's mark in.
 *
 * Replacement, not a delta, and an absent id is left alone: the server sends a
 * mark for every row of the list it answered, so an id missing here has simply
 * left the list rather than become read.
 */
export function withMarks(state: UnreadState, marks: Record<string, boolean>): UnreadState {
  return { ...state, marks: { ...state.marks, ...marks }, source: 'server' };
}

/** The marks a loaded list carries, one per row the server answered for. A row
 * without the field (an older server) says nothing, so it is left out rather
 * than read as "read". */
export function marksFromList(rows: readonly { id: string; unread?: boolean }[]): Record<string, boolean> {
  const marks: Record<string, boolean> = {};
  for (const row of rows) if (typeof row.unread === 'boolean') marks[row.id] = row.unread;
  return marks;
}

/** The mark a `notification.item` means. The server announces only to a person
 * none of whose devices had the thread open, having just marked it, so it is
 * unread here too — unless this device has it open now, where it is being read. */
export function marksFromNotice(conversationId: string, openConversationId: string | null): Record<string, boolean> {
  return conversationId === openConversationId ? {} : { [conversationId]: true };
}

/** Whether one row shows a dot. Unknown reads as no: a badge that appeared
 * because a request failed would be a lie in the other direction from the one
 * AGENTS.md warns about, since the row would insist there is news there is no
 * way to confirm. */
export function isUnread(state: UnreadState, conversationId: string): boolean {
  // Compared rather than returned: an id this state was never told about is
  // `undefined`, and the answer is a boolean either way.
  return state.marks[conversationId] === true;
}

/** Clear a row's dot locally, the moment its thread opens.
 *
 * Optimistic, and safe: the server's mark can only move forward, so if the
 * thread turns out to have newer activity by the time the next list loads the
 * dot comes back rather than being lost.
 *
 * The counts are left alone on purpose. This state does not know a row's kind,
 * and taking one off the wrong surface's badge would be worse than a badge
 * sitting one high for the moment between opening a thread and reloading —
 * the server's counts are authoritative within that moment either way. */
export function clearMark(state: UnreadState, conversationId: string): UnreadState {
  if (!(conversationId in state.marks)) return state;
  const marks = Object.fromEntries(Object.entries(state.marks).filter(([id]) => id !== conversationId));
  return { ...state, marks };
}

/** Every dot gone: what "mark all read" did. */
export function clearAllMarks(state: UnreadState): UnreadState {
  return { ...state, marks: {}, counts: { chat: 0, agent: 0, routine: 0 }, source: 'server' };
}

/** The server's own counts, which are the truth about the badges. */
export function withCounts(state: UnreadState, counts: NotificationCounts): UnreadState {
  return { ...state, counts, source: 'server' };
}

/** Could not ask: say so, unless an answer is already showing. */
export function markUnreadFailed(state: UnreadState): UnreadState {
  return state.source === 'server' ? state : { ...state, source: 'failed' };
}

export function markUnreadLoading(state: UnreadState): UnreadState {
  return state.source === 'failed' ? { ...state, source: 'loading' } : state;
}

/** Reset for a sign-out or a server switch: another account's dots must not
 * show on this one's list, even for a moment. */
export const RESET_UNREAD: UnreadState = UNKNOWN_UNREAD;
