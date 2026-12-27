/**
 * Copy for a notification, and whether a trigger is worth telling anybody
 * about. Pure: every rule here is pinned by `__tests__/copy.test.ts` without a
 * database, a socket or a push service.
 *
 * Two rules are load-bearing and easy to undo by accident:
 *
 * - **A run the person stopped is not news.** `cancelled` never reaches this
 *   module at all — the starters do not call `notify` for it — because the
 *   person who pressed stop knows the run stopped (the same rule the routine
 *   scheduler has always had).
 * - **Content leaves the network only with permission.** `body` carries a
 *   preview only when `preview` says the recipient wants it, so the default is
 *   a sentence that says nothing about the conversation.
 */
import type { NotificationDraft, NotificationPayload, NotificationSurface } from "./types.ts";

/** Previews are truncated rather than summarised: a question or a tool name is
 * useful whole, and a reply's first line is useful cut. */
export const PREVIEW_MAX_CHARS = 140;

/** What a notification says when its person has previews off.
 *
 * Deliberately a fixed sentence naming nothing: a title is content about a
 * specific conversation, and titles are often auto-generated from the first
 * message. With previews off the payload still travels to a third party (Expo,
 * a browser's push service) and lands on a lock screen, so it says only that
 * something happened and which app to open. */
export const GENERIC_BODY = "Open Loxaic to see it";

/** Titles are the same on every platform, because the OS shows them above the
 * app name and a title that varies with the trigger is a title nobody learns. */
const TITLES: Record<NotificationDraft["trigger"], string> = {
  run_finished: "Chat finished",
  needs_you: "Needs your answer",
};

/** What a test notification says. Fixed, and about nothing but the device it
 * lands on: it is sent to every registration of the person who asked, so the
 * sentence has to be true on whichever of them shows it. */
export const TEST_NOTIFICATION: NotificationPayload = {
  title: "Test notification",
  body: "Notifications from this server reach this device.",
  conversationId: null,
  trigger: "test",
};

export function truncatePreview(text: string, max = PREVIEW_MAX_CHARS): string | undefined {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return undefined;
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** The sentence a notification says. `preview` is the caller's content, which
 * is dropped unless `wantsPreview`. */
export function composeNotification(
  draft: NotificationDraft,
  wantsPreview: boolean,
): NotificationPayload {
  const title = TITLES[draft.trigger];
  if (!wantsPreview) {
    // Nothing about *this* conversation, title included: see GENERIC_BODY. The
    // conversation id still rides on the payload so a tap can open the thread —
    // an id names nothing and reads nothing without a signed-in session.
    return {
      title,
      body: GENERIC_BODY,
      conversationId: draft.conversationId,
      trigger: draft.trigger,
    };
  }
  // With previews on, the title is a better sentence than nothing when a run
  // left no text to quote (a routine that produced no reply, a handover).
  return {
    title,
    body: truncatePreview(draft.preview ?? "") ?? draft.conversationTitle,
    conversationId: draft.conversationId,
    trigger: draft.trigger,
  };
}

/**
 * Which of this person's triggers apply, given their stored preferences.
 *
 * `null` is "no preferences row yet", which reads as every switch on — the
 * settings screen shows the same defaults, so a person who never opened it is
 * not silently told about nothing.
 */
export interface NotificationPrefs {
  notifyEnabled: boolean;
  notifyRunFinished: boolean;
  notifyNeedsYou: boolean;
  notifyRoutines: boolean;
  notifyPreviews: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  notifyEnabled: true,
  notifyRunFinished: true,
  notifyNeedsYou: true,
  notifyRoutines: true,
  notifyPreviews: false,
};

export function wantsTrigger(prefs: NotificationPrefs | null, draft: NotificationDraft): boolean {
  const p = prefs ?? DEFAULT_NOTIFICATION_PREFS;
  if (!p.notifyEnabled) return false;
  if (draft.surface === "routine") return p.notifyRoutines;
  return draft.trigger === "run_finished" ? p.notifyRunFinished : p.notifyNeedsYou;
}

/** A draft's conversation kind to the list it lights a badge on. Anything the
 * thread list never shows does not notify, which is how a sub-agent's own
 * conversation and a compaction run are kept out without a special case in
 * every caller. */
export function surfaceOf(conversationKind: string): NotificationSurface | null {
  return conversationKind === "chat" || conversationKind === "agent" || conversationKind === "routine"
    ? conversationKind
    : null;
}
