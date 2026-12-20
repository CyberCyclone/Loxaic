import { EventEmitter } from "node:events";
import type { ServerMessage } from "@loxaic/types";

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

/**
 * Process-local notice board for "a brand-new run just started on this
 * conversation" — distinct from StreamBroker's per-stream taps, since a
 * socket idly watching a conversation has no stream id to tap until a run
 * actually exists. Without this, a second device already looking at a
 * conversation only learns about a run another device started on the same
 * conversation by reconnecting or re-sending `stream.subscribe` — with it,
 * `delivery.ts`'s `handleSubscribe` stays subscribed to a conversation for
 * the life of the socket and picks up new runs live, no polling.
 */
export function announceNewRun(conversationId: string, streamId: string): void {
  emitter.emit(conversationId, streamId);
}

export function watchConversation(conversationId: string, onNewRun: (streamId: string) => void): () => void {
  emitter.on(conversationId, onNewRun);
  return () => emitter.off(conversationId, onNewRun);
}

/** Something that happened to a conversation itself rather than in one run:
 * messages removed from its end (conversations/rewind.ts), its workspace
 * moved to another image (routes/conversations.ts), or its owner's mode or
 * run limits changed (conversations/permission-mode.ts, run-limits.ts). */
export type ConversationEvent = Extract<
  ServerMessage,
  { type: "conversation.rewound" | "conversation.workspace" | "conversation.mode" | "conversation.limits" }
>;

const EVENT_CHANNEL = (conversationId: string) => `event:${conversationId}`;

/**
 * Process-local channel for "a run's activity on some conversation just
 * changed" (#282) — started, queued, moved in the queue, parked on a person,
 * picked back up, or ended.
 *
 * One channel rather than one per conversation, because the change is announced
 * by the run registry without knowing who is listening, and every listener
 * cares about a different set: `delivery.ts` filters each notice down to the
 * conversations its socket asked to watch. The notice itself carries only the
 * conversation id — the listener reads the run's current state off the
 * registry, so a socket that hears two changes in one tick sends only the
 * latest truth.
 */
const ACTIVITY_CHANNEL = "run-activity";

/** Called by the registry whenever a run's reported activity may have changed. */
export function announceRunActivity(conversationId: string): void {
  emitter.emit(ACTIVITY_CHANNEL, conversationId);
}

export function watchRunActivity(onActivity: (conversationId: string) => void): () => void {
  emitter.on(ACTIVITY_CHANNEL, onActivity);
  return () => emitter.off(ACTIVITY_CHANNEL, onActivity);
}

/** Tells every socket watching `conversationId`. Each re-authorizes before it
 * passes the event on (`delivery.ts`), as it does for a new run. */
export function announceConversationEvent(event: ConversationEvent): void {
  emitter.emit(EVENT_CHANNEL(event.conversation_id), event);
}

export function watchConversationEvents(
  conversationId: string,
  onEvent: (event: ConversationEvent) => void,
): () => void {
  const channel = EVENT_CHANNEL(conversationId);
  emitter.on(channel, onEvent);
  return () => emitter.off(channel, onEvent);
}

/** A rename, as it goes out on `RENAME_CHANNEL`. */
export type ConversationRenamed = Extract<ServerMessage, { type: "conversation.renamed" }>;

/**
 * Process-local channel for "a conversation was renamed" — deliberately *not*
 * the per-conversation event channel above.
 *
 * That one only has listeners where a socket subscribed to the thread
 * (`delivery.ts`'s `watch`), and a device sitting on its sidebar never
 * subscribes to the rows it is looking at: its list came over REST and its
 * only socket interest is the `conversations.watch` set. A rename announced
 * there would be seen by exactly the devices the bug report is about — none of
 * them. One channel with each socket filtering to the ids it cares about is
 * the same shape the run-activity notice uses, for the same reason: the
 * announcement does not know who is listening, and each listener's set is its
 * own.
 */
const RENAME_CHANNEL = "conversation-renamed";

/** Tells every socket, which decides for itself whether it follows this row
 * (`delivery.ts`), then re-authorizes before passing it on. */
export function announceConversationRenamed(event: ConversationRenamed): void {
  emitter.emit(RENAME_CHANNEL, event);
}

export function watchConversationRenames(onRenamed: (event: ConversationRenamed) => void): () => void {
  emitter.on(RENAME_CHANNEL, onRenamed);
  return () => emitter.off(RENAME_CHANNEL, onRenamed);
}

/** A notification, as it goes out on the per-person notice channel. */
export type NotificationNotice = Extract<ServerMessage, { type: "notification.item" }>;

/**
 * Process-local channel for "this person has something new" — the in-app half
 * of a notification, for the devices that are connected right now.
 *
 * One channel per *person* rather than one per conversation, for the reason the
 * rename channel is one channel at all: a device sitting on its sidebar never
 * subscribes to the conversation it is not looking at, and a finished run in a
 * thread nobody has open is exactly the case a notification exists for.
 *
 * Keyed on the recipient's id, not a shared channel, because a notice is not a
 * broadcast about a conversation: `assertConversationAccess` grants an admin
 * `viewer` on every thread, so a single shared channel would hand every admin a
 * banner (and its title) for every other user's conversation, and would tell a
 * person who switched notifications off. The sender addresses the people the
 * plan chose; a socket subscribed to nobody's channel hears nothing.
 *
 * Push is the other half and does not go through here at all — it reaches a
 * device with no socket, which is the whole reason both exist.
 */
const NOTICE_CHANNEL = (userId: string) => `notice:${userId}`;

export function announceNotification(userId: string, event: NotificationNotice): void {
  emitter.emit(NOTICE_CHANNEL(userId), event);
}

export function watchNotifications(userId: string, onNotification: (event: NotificationNotice) => void): () => void {
  const channel = NOTICE_CHANNEL(userId);
  emitter.on(channel, onNotification);
  return () => emitter.off(channel, onNotification);
}
