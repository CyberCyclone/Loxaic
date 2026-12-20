/**
 * The only path from "something happened" to "somebody was told".
 *
 * Callers hand a `NotificationDraft` and forget about it: this module works out
 * who may hear about it (`recipients.ts`), decides what each of them hears
 * (`plan.ts`), sends it to the channels this deployment allows
 * (`serverSettings.ts`), and marks the conversation as having activity so the
 * thread list can show a dot.
 *
 * Three rules hold everywhere:
 *
 * - **Nothing here may throw into a run.** Every entry point is fire-and-forget
 *   and swallows its own failures with a log line. A run that finished is
 *   finished; a push service being down is not a reason to fail it.
 * - **A device looking at the thread is not woken**, and a device with no
 *   socket always is. That is the whole suppression model (`focus.ts`).
 * - **One notification per pending question**, keyed on the request's call id:
 *   the registry announces activity on every change, and a run parked on one
 *   approval would otherwise buzz on each.
 */
import { db, eq } from "@loxaic/db";
import { conversations } from "@loxaic/db/schema";
import { sql } from "@loxaic/db";
import { randomUUID } from "node:crypto";
import { announceNotification, type NotificationNotice } from "../streams/watchers.ts";
import { sendExpo } from "./channels/expo.ts";
import { sendWebPush } from "./channels/webpush.ts";
import { sendNtfy } from "./channels/ntfy.ts";
import { surfaceOf } from "./copy.ts";
import { TEST_NOTIFICATION, composeNotification } from "./copy.ts";
import { createTestLimiter, type TestLimiter } from "./testLimit.ts";
import { anyDeviceFocused, isDeviceFocused } from "./focus.ts";
import { planNotification, type PlanRecipient } from "./plan.ts";
import { audienceFor, prefsOf } from "./recipients.ts";
import { getNotificationSettings, type NotificationServerSettingsView } from "./serverSettings.ts";
import { deleteTokenById, tokensForUser, type StoredToken } from "./tokens.ts";
import { decryptStoredPrivateKey } from "./vapid.ts";
import type { ChannelResult, NotificationDraft, NotificationPayload } from "./types.ts";

/** Keys announced so far, so a re-offered approval says nothing twice. Bounded:
 * a long-lived server must not grow this forever, and an entry only has to
 * outlive the run that raised it. */
const announced = new Set<string>();
const ANNOUNCED_MAX = 2_000;

/** Record a dedupe key, returning whether this is the first time. */
export function claimAnnouncement(key: string): boolean {
  if (announced.has(key)) return false;
  announced.add(key);
  if (announced.size > ANNOUNCED_MAX) {
    // Insertion order is announcement order, so the oldest go first. A key
    // evicted here belongs to a run that ended long ago; if it were still live
    // the worst case is one repeated prompt.
    for (const stale of [...announced].slice(0, announced.size - ANNOUNCED_MAX)) announced.delete(stale);
  }
  return true;
}

/** For tests: forget every dedupe key. */
export function __resetAnnouncedForTest(): void {
  announced.clear();
}

interface ConversationMeta {
  id: string;
  title: string;
  kind: string;
}

async function conversationMeta(conversationId: string): Promise<ConversationMeta | null> {
  // Through the query API rather than a select: a row that is not there types as
  // `undefined`, which is the question being asked.
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
    columns: { id: true, title: true, kind: true },
  });
  return row ? { id: row.id, title: row.title, kind: row.kind } : null;
}

/** Whether a registered token is one this deployment would actually use. A
 * channel that is switched off is not a reason to keep the row: the person may
 * turn it on later, and re-registering costs the app nothing. */
export function usableToken(token: StoredToken, settings: NotificationServerSettingsView): boolean {
  // A closed union of two: a new kind has to be added here or it is silently
  // never sent to, which is the safe direction.
  return token.kind === "expo" ? settings.expoPush : settings.webPush;
}

/**
 * Tell everyone who may be told about `draft`, and mark the conversation.
 *
 * Never throws. `dedupeKey` is the pending request's call id for a `needs_you`
 * announcement, and `undefined` for a finished run — which can legitimately
 * happen twice on one thread, and must not be swallowed as a repeat.
 */
export async function notify(draft: NotificationDraft, dedupeKey?: string): Promise<void> {
  try {
    const meta = await conversationMeta(draft.conversationId);
    if (!meta) return;
    // A conversation kind that is listed nowhere — a sub-agent's transcript, a
    // compaction run — is not something a person waits on. This is also what
    // keeps a child's approval from notifying about the parent's thread.
    const surface = surfaceOf(meta.kind);
    if (surface === null) return;
    // Claimed here, once, before anything is sent: `planNotification` is
    // decided on the assumption that this call won the key.
    if (dedupeKey !== undefined && !claimAnnouncement(dedupeKey)) return;

    const settings = getNotificationSettings();
    const audience = await audienceFor(meta.id);
    if (audience.length === 0) return;

    const recipients: PlanRecipient[] = [];
    for (const row of audience) {
      const devices = (await tokensForUser(row.userId)).filter((t) => usableToken(t, settings));
      recipients.push({
        userId: row.userId,
        prefs: prefsOf(row),
        devices,
        isFocused: (deviceId) => isDeviceFocused(row.userId, deviceId, meta.id),
        // Every device of theirs, registered or not.
        anyDeviceFocused: anyDeviceFocused(row.userId, meta.id),
      });
    }

    // The dedupe key was claimed above, so `planNotification` is told there is
    // nothing left to claim rather than being handed the check again.
    const plan = planNotification({ ...draft, surface }, recipients, undefined, () => false);
    // A person whose every device is open on this very thread gets nothing at
    // all: no push, and no dot for a conversation they are already reading.
    if (plan.markActivity) await markActivity(meta.id);
    // The socket announcement is *not* part of a delivery. Both channels are off by
    // default and most installs register no token at all, so a notice that rode a
    // successful push would reach nobody but the few with a transport set up — and
    // the in-app banner is the half of this feature that needs no credentials.
    for (const recipientId of plan.announceTo) announceToPerson(recipientId, draft, meta);
    for (const target of plan.targets) await deliver(target);
  } catch (err) {
    console.error(
      `[notifications] could not notify about ${draft.conversationId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** Send to one target's channel, telling its socket and pruning the
 * registration when the push service says it is gone. */
/**
 * The two sends a delivery makes, overridable for tests.
 *
 * Injected rather than faked with a global: a test that stubbed the module would
 * be testing the stub, and the one thing worth proving end to end is that a dead
 * registration is pruned and a live one is not.
 */
export interface Senders {
  expo(payload: NotificationPayload, token: string): Promise<"ok" | "dead">;
  webpush(payload: NotificationPayload, token: string): Promise<ChannelResult>;
}

const realSenders: Senders = {
  async expo(payload, token) {
    const { sent, dead } = await sendExpo(payload, [token]);
    return dead.includes(token) || sent === 0 ? "dead" : "ok";
  },
  async webpush(payload, token) {
    // Read at send time, not booted once: an admin can generate or replace the
    // keys while this process is up, and a snapshot taken at boot would pin
    // every later send to a pair that may no longer be the stored one.
    const settings = getNotificationSettings();
    if (!settings.vapidPublicKey || !settings.vapidPrivateKeyEnc) {
      return sendWebPush(payload, token);
    }
    let privateKey: string;
    try {
      // The derive behind this is cached per salt (`provider-secrets.ts`), as
      // `apps/server/AGENTS.md` requires: an uncached scrypt on a path a
      // notification takes would block the event loop.
      privateKey = decryptStoredPrivateKey(settings.vapidPrivateKeyEnc);
    } catch (err) {
      // The encryption key changed under a stored private half (a restore onto
      // another BETTER_AUTH_SECRET). Unfixable from here — say so once per send
      // rather than failing silently forever.
      console.error("[notifications] could not decrypt the stored VAPID private key — regenerate them:", err instanceof Error ? err.message : err);
      return "skipped";
    }
    return sendWebPush(payload, token, undefined, {
      subject: settings.vapidSubject,
      publicKey: settings.vapidPublicKey,
      privateKey,
    });
  },
};

let senders: Senders = realSenders;

/** For tests: replace the sends, and put the real ones back. */
export function __setSendersForTest(next: Senders | null): void {
  senders = next ?? realSenders;
}

/** Send to one target, pruning its registration when the push service says it
 * is gone. Never throws; a send that threw answers `"skipped"`, like any other
 * failure that says nothing about the registration. */
async function deliver(
  target: { tokenId: string; userId: string; kind: string; token: string; payload: NotificationPayload },
): Promise<ChannelResult> {
  try {
    // A token's kind decides the channel, and `usableToken` already refused a
    // registration whose channel is switched off, so both are reachable here.
    const result: ChannelResult =
      target.kind === "expo"
        ? await senders.expo(target.payload, target.token)
        : await senders.webpush(target.payload, target.token);
    if (result === "dead") {
      // The app was uninstalled, or the subscription expired. Keeping the row
      // means trying it again on every notification forever.
      await deleteTokenById(target.tokenId).catch(() => undefined);
    }
    // Nothing else to do here: the socket announcement is made once per person,
    // whether or not any transport was on (see `notify`).
    return result;
  } catch (err) {
    console.error(`[notifications] channel ${target.kind} failed:`, err instanceof Error ? err.message : err);
    return "skipped";
  }
}

/** What pressing "Send a test notification" did. */
export type TestNotificationResult =
  /** Handed to the push services: `accepted` of `devices` registrations were
   * taken, and ntfy said yes when `ntfy`. Accepted is not delivered — a push
   * service queues — which is why the person is asked to look at the device. */
  | { outcome: "sent"; devices: number; accepted: number; ntfy: boolean }
  /** This deployment has every transport off: nothing could carry it. */
  | { outcome: "no_channel" }
  /** A transport is on, but this person has no registration it can use. */
  | { outcome: "no_device" }
  /** Too soon after the last one (`testLimit.ts`). */
  | { outcome: "limited"; retryAfterMs: number };

const testLimiter = createTestLimiter();

/**
 * Send the person who asked a test notification on every registration of
 * theirs this deployment can use, and ntfy when it is on.
 *
 * Their own switches do not apply — they asked for this one — and nothing is
 * marked or announced: a test is about no conversation. Rate-limited per person,
 * and the limit is taken only when there is something to send, after the reads
 * and before the first send, with no await between the check and the record, so
 * two presses that arrive together cannot both pass.
 */
export async function sendTestNotification(
  userId: string,
  limiter: TestLimiter = testLimiter,
  clock: () => number = Date.now,
): Promise<TestNotificationResult> {
  const settings = getNotificationSettings();
  if (!settings.expoPush && !settings.webPush && !settings.ntfy) return { outcome: "no_channel" };
  const devices = (await tokensForUser(userId)).filter((t) => usableToken(t, settings));
  if (devices.length === 0 && !settings.ntfy) return { outcome: "no_device" };
  const verdict = limiter.take(userId, clock());
  if (!verdict.ok) return { outcome: "limited", retryAfterMs: verdict.retryAfterMs };
  let accepted = 0;
  for (const device of devices) {
    const result = await deliver({ tokenId: device.id, userId, kind: device.kind, token: device.token, payload: TEST_NOTIFICATION });
    if (result === "ok") accepted++;
  }
  // ntfy is generic-only and the test says nothing private, so it goes as is.
  const ntfy = settings.ntfy ? await sendNtfy(userId, TEST_NOTIFICATION).catch(() => false) : false;
  return { outcome: "sent", devices: devices.length, accepted, ntfy };
}

/**
 * Tell this person's connected devices over their sockets.
 *
 * Addressed to **one** person. Independent of any transport, and once per person
 * rather than once per device: the devices a socket reaches are this person's own,
 * and each client dedupes on `notification_id`. `watchers.ts` keys its channel on
 * the recipient for the reason `notify` filters here — an admin resolves to a
 * viewer of every conversation and is not a recipient of any of them.
 *
 * The body carries **no** preview. The socket is this server's own, so it could
 * carry one — but a banner that said more than a push did would make the two look
 * like different events, and previews are a per-person choice the socket is not
 * told about. The title says which conversation; the thread has the rest.
 */
function announceToPerson(userId: string, draft: NotificationDraft, meta: ConversationMeta): void {
  const event: NotificationNotice = {
    type: "notification.item",
    notification_id: randomUUID(),
    conversation_id: meta.id,
    conversation_title: meta.title,
    trigger: draft.trigger,
    body: "",
    surface: surfaceOf(meta.kind) ?? "chat",
  };
  announceNotification(userId, event);
}

/**
 * Tell a person's devices with no channel this deployment can use — ntfy, the
 * one that needs no credentials at all.
 *
 * Separate from `notify` because it is a different transport with a different
 * threat model (a topic anybody who guesses it can read), so it is decided by
 * the operator's switch rather than by a token row.
 */
export async function notifyNtfy(userId: string, draft: NotificationDraft): Promise<void> {
  if (!getNotificationSettings().ntfy) return;
  // ntfy is generic-only, so the preview argument is `false` whatever the
  // person's switch says: the topic is not encrypted to one reader.
  await sendNtfy(userId, composeNotification(draft, false)).catch(() => undefined);
}

/** Stamp `activity_at`, which is what a thread's dot is compared against. */
export async function markActivity(conversationId: string): Promise<void> {
  await db.update(conversations).set({ activityAt: new Date() }).where(eq(conversations.id, conversationId));
}

/**
 * Mark a conversation read for one person: their read mark becomes the
 * conversation's current activity, never `now()`.
 *
 * `now()` would mark as read whatever a run wrote while this request was in
 * flight — the dot would go away without the thread having been looked at.
 * `activity_at` is the newest thing that happened, so reading up to it is
 * exactly right, and a conversation with no activity is marked read at null,
 * which the unread rule reads as read.
 */
export async function markRead(userId: string, conversationId: string): Promise<void> {
  // One statement, and the value comes from the conversation rather than from
  // `now()`: reading must not be able to mark as read whatever a run wrote while
  // this request was in flight. The insert's own value is a placeholder for the
  // no-row-yet case, immediately overwritten by the same subselect — a first
  // read of a thread with no activity lands on that thread's null.
  await db.execute(sql`
    INSERT INTO conversation_reads (user_id, conversation_id, last_read_at)
    SELECT ${userId}, ${conversationId}::uuid, c.activity_at
      FROM conversations c
     WHERE c.id = ${conversationId}::uuid
    ON CONFLICT (user_id, conversation_id)
      DO UPDATE SET last_read_at = EXCLUDED.last_read_at
  `);
}
