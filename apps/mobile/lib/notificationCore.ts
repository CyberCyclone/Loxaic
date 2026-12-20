import type { NotificationTrigger } from '@loxaic/types';

/**
 * What an in-app notification looks like, and when it is shown at all. Pure,
 * so every rule here is pinned without a socket, a renderer or a phone.
 *
 * The server has already decided *who* hears about something (its
 * notifications module suppresses a device that is looking at the thread);
 * what is left is presentation, and one thing more: a banner must not appear
 * over the conversation it is about, on the device that is reading it. The
 * server cannot know what is on screen, so this decides.
 */

/** The words a banner and a push share. The server sends a title of its own
 * for a push; a banner renders this instead, because a banner sits inside the
 * app and can say which thread rather than only that something happened. */
export const NOTICE_TITLE: Record<NotificationTrigger, string> = {
  run_finished: 'Chat finished',
  needs_you: 'Needs your answer',
};

/** A banner is read and dismissed; it is not a toast. Kept longer than the
 * default toast's 2.5 s, because a person who is not looking at their phone
 * needs to see which thread it was. */
export const NOTICE_DURATION_MS = 8_000;

export interface Notice {
  notificationId: string;
  conversationId: string;
  conversationTitle: string;
  trigger: NotificationTrigger;
  /** Empty when the person has previews off, which is the default. */
  body: string;
  surface: 'chat' | 'agent' | 'routine';
}

/**
 * Whether a banner should appear for this notice on the screen the person is
 * on.
 *
 * False when they are already looking at the conversation it is about: the
 * thing that happened is on their screen, and a banner over the newest message
 * would cover it. True in every other case, including "no screen open" — a
 * finished run is worth telling about even when the app is on its list.
 */
export function shouldShowNotice(notice: Notice, openConversationId: string | null): boolean {
  return notice.conversationId !== openConversationId;
}

/**
 * A notice worth remembering.
 *
 * The server dedupes by `waitKey` (one prompt per pending request), but a
 * reconnect can replay what this device already had, and the same run can
 * finish while the app was backgrounded and foregrounded. `seen` is the set of
 * notification ids already shown, so a repeat is dropped.
 */
export function unseen(notices: readonly Notice[], seen: ReadonlySet<string>): Notice[] {
  return notices.filter((notice) => !seen.has(notice.notificationId));
}

/** The newest notice not yet seen — a banner shows one at a time, and two
 * stacking over each other hides both. */
export function newestUnseen(notices: readonly Notice[], seen: ReadonlySet<string>): Notice | null {
  const fresh = unseen(notices, seen);
  return fresh.length > 0 ? fresh[fresh.length - 1] : null;
}

/** A badge number, cut at 99: a count of 1,400 unread threads is not news, it
 * is a number nobody can read at a glance. */
export function badgeCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? '99+' : String(count);
}

/**
 * The body a banner shows: what the server sent, or nothing.
 *
 * There is no local fallback here — a notice with no body renders its title
 * alone, because inventing a description the server never sent would be the
 * app guessing at what happened.
 */
export function noticeBody(notice: Notice): string | null {
  const body = notice.body.trim();
  return body.length > 0 ? body : null;
}

/**
 * The thread a notice opens, or null.
 *
 * A routine's notification opens its run's conversation, which is listed by the
 * routine rather than in the thread list; the client routes it there. Anything
 * else opens the thread it names.
 */
export function noticeRoute(notice: Notice): { surface: Notice['surface']; conversationId: string } {
  return { surface: notice.surface, conversationId: notice.conversationId };
}
