/**
 * The decision behind one notification: who hears about it, and what each of
 * them hears. Pure — every rule is pinned by `__tests__/plan.test.ts` without a
 * database or a push service; `dispatch.ts` only carries the plan out.
 *
 * Three rules are here rather than scattered, and each exists because of a
 * specific way this could go wrong:
 *
 * - **A device looking at the thread is not woken.** It already has the answer
 *   on screen; a buzz would be noise. Every *other* device is woken, including
 *   the same person's laptop on a different thread.
 * - **One notification per pending question.** A run parked on an approval
 *   announces its activity more than once (the registry announces on every
 *   change), and two identical prompts on one phone reads as two questions.
 * - **Content follows the switch.** A preview reaches a channel only for a
 *   person who turned previews on; otherwise the payload carries no content
 *   about the conversation beyond its title, and with that off, nothing at all.
 */
import { DEFAULT_NOTIFICATION_PREFS, composeNotification, wantsTrigger, type NotificationPrefs } from "./copy.ts";import type { NotificationDraft, NotificationPayload } from "./types.ts";

export interface PlanRecipient {
  userId: string;
  /** Their stored preferences, or null for a person who has none yet — which
   * reads as the defaults. */
  prefs: NotificationPrefs | null;
  /** The devices this person has registered, `{ id, kind, token, deviceId }`. */
  devices: readonly { id: string; kind: string; token: string; deviceId: string }[];
  /** Whether one of their devices is looking at this conversation. */
  isFocused: (deviceId: string) => boolean;
  /**
   * Whether any of their devices is looking at it — including one that has no
   * channel this deployment can use.
   *
   * Suppression of the *dot* is decided by the devices a person has, not by the
   * ones a transport would reach: a deployment with push switched off still has a
   * phone open on the thread, and marking its dot would be wrong.
   */
  anyDeviceFocused: boolean;
}

export interface PlannedTarget {
  /** The token row's id, so a channel that reports the registration dead can
   * delete exactly that one. */
  tokenId: string;
  userId: string;
  kind: string;
  token: string;
  payload: NotificationPayload;
}

export interface NotificationPlan {
  /** Empty when nobody wants to be told — which is a plan, not an error. */
  targets: PlannedTarget[];
  /** Whether the conversation should be marked as having activity at all: true
   * when at least one device is not looking at it. */
  markActivity: boolean;
  /**
   * The people to raise the in-app banner on, once each.
   *
   * Not every person the conversation is about: the plan's own filters apply,
   * so this excludes anyone whose switches refuse the trigger and anyone whose
   * devices are all looking at the thread. It is deliberately a list of ids
   * rather than a flag, because the notice must be addressed — `assertConversationAccess`
   * gives an admin `viewer` on every conversation, and an admin is not a
   * recipient.
   *
   * Independent of `targets`: a person with no push token still gets the banner,
   * and a person whose only device is focused appears in neither.
   */
  announceTo: string[];
}

/**
 * Build the plan for one draft.
 *
 * `dedupeKey` is a run's stream id or a pending request's call id: a second
 * announcement with the same key is dropped, and `undefined` means "always
 * announce" (a finished run, which can legitimately happen twice).
 */
export function planNotification(
  draft: NotificationDraft,
  recipients: readonly PlanRecipient[],
  dedupeKey: string | undefined,
  alreadyAnnounced: (key: string) => boolean,
): NotificationPlan {
  if (dedupeKey !== undefined && alreadyAnnounced(dedupeKey)) {
    return { targets: [], markActivity: false, announceTo: [] };
  }

  const targets: PlannedTarget[] = [];
  // The people the notice is addressed to, in audience order. A set because a
  // person is told once however many devices they have.
  const announceTo: string[] = [];
  const announced = new Set<string>();
  for (const recipient of recipients) {
    if (!wantsTrigger(recipient.prefs, draft)) continue;
    // Somebody is watching this thread on a device of theirs: no dot, however few
    // channels this deployment can use, and no banner for news already on screen.
    if (recipient.anyDeviceFocused) continue;
    if (!announced.has(recipient.userId)) {
      announced.add(recipient.userId);
      announceTo.push(recipient.userId);
    }
    // The same defaults `wantsTrigger` read: a person with no prefs row is told,
    // and is not given a preview they never asked for.
    const wantsPreview = (recipient.prefs ?? DEFAULT_NOTIFICATION_PREFS).notifyPreviews;
    const payload = composeNotification(draft, wantsPreview);
    for (const device of recipient.devices) {
      // Suppression is per device, not per person: a second screen open on the
      // same thread stays quiet while the phone on the sofa still buzzes.
      if (recipient.isFocused(device.deviceId)) continue;
      targets.push({ tokenId: device.id, userId: recipient.userId, kind: device.kind, token: device.token, payload });
    }
  }
  return { targets, markActivity: announceTo.length > 0, announceTo };
}
