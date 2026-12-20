/**
 * What a notification is, as the rest of the server sees it.
 *
 * The trigger vocabulary is closed: `NotificationTrigger` names every event
 * that may notify and nothing else does, so a new caller cannot invent a kind
 * the client would render badly. `dispatch.ts` is the only path from a trigger
 * to a device; see its AGENTS.md for why the rules live there.
 */

/** Why somebody is being told something. */
export type NotificationTrigger =
  /** A chat or agent run finished answering. */
  | "run_finished"
  /** A run stopped and is waiting for this person: a tool approval, a location
   * question, or a plan/questions hand-over. */
  | "needs_you";

/** Which conversation list a trigger belongs to. A routine's conversation is
 * `kind: "routine"`, and the badge counts per surface rather than in total. */
export type NotificationSurface = "chat" | "agent" | "routine";

/** What one notification says, before anyone's preferences are applied. */
export interface NotificationDraft {
  trigger: NotificationTrigger;
  conversationId: string;
  /** The conversation's title, or the routine's name for a routine's run. */
  conversationTitle: string;
  /** `conversations.kind`, narrowed to what a list can show. */
  surface: NotificationSurface;
  /** The content a preview would carry — a question's text, a tool's name and
   * its one-line argument summary. Sent to a channel only when the recipient
   * has previews on; otherwise it never leaves the process. */
  preview?: string;
  /** A run parked on a person: the pending approval or request's id. Two
   * offers for the same call_id are one notification, not two. */
  waitKey?: string;
}

/** A recipient: one person, and the device they were looking at. */
export interface NotificationRecipient {
  userId: string;
  /** Which of this person's triggers apply. Null when the server has never
   * read their preferences, which reads as the defaults. */
  wants: (draft: NotificationDraft) => boolean;
}

/** What a payload is about: a trigger, or the test a person sends themself
 * from settings (`sendTestNotification`). A test is not a trigger — no run
 * raised it and no conversation is about it — so it never reaches `notify`,
 * the plan or the socket banner, only the channels. */
export type PayloadKind = NotificationTrigger | "test";

/** What a channel sends. `preview` is already absent unless the recipient
 * asked for it. `conversationId` is null only for a test, which a tap has
 * nothing to open for. */
export interface NotificationPayload {
  title: string;
  body: string;
  conversationId: string | null;
  trigger: PayloadKind;
}

/** A channel that may refuse.
 * - `"ok"`: delivered.
 * - `"dead"`: this registration will not work again — stop using it.
 * - `"skipped"`: nothing about the registration (a network blip, a rate limit);
 *   the row stays and a later notification may get through. */
export type ChannelResult = "ok" | "dead" | "skipped";

export interface Channel {
  name: string;
  send(payload: NotificationPayload, target: unknown): Promise<ChannelResult>;
}
