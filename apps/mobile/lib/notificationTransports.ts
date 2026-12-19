import type { NotificationTransportSettings } from '@loxaic/api-client';

/**
 * What the admin's notification switches mean, in words.
 *
 * One place, because the sentence an operator reads is the one that decides
 * whether notification text leaves their network — and a switch labelled only
 * "Expo push" says nothing about that.
 */

/** The line under each switch: what the transport costs in trust. */
export const TRANSPORT_COPY: Record<'expoPush' | 'webPush' | 'ntfy', { label: string; copy: string }> = {
  expoPush: {
    label: 'The Loxaic app (Expo Push Service)',
    copy:
      'The server hands each notification to Expo, which delivers it to iOS and Android. Expo holds the Apple and Google keys, so there is nothing to set up here — but notification text travels through Expo’s servers and is stored on the device. Previews stay off unless each person turns them on.',
  },
  webPush: {
    label: 'This browser (Web Push)',
    copy:
      'The server signs each notification with its own keys and encrypts it to the browser’s push service, so nothing Loxaic-related is in the path. Browsers need a secure connection, and on iPhone an installed app rather than a tab.',
  },
  ntfy: {
    label: 'ntfy',
    copy:
      'The server posts to a topic on an ntfy you run yourself. No credentials and no third party; the notification arrives in the ntfy app rather than Loxaic, and never carries a preview.',
  },
};

/**
 * Whether a switch may be moved.
 *
 * An env-pinned field refuses to be written by the API and is read-only here, as
 * every other admin setting is: a deployment that set it in its unit file is
 * authoritative.
 */
export function canToggleTransport(
  settings: NotificationTransportSettings,
  field: 'expoPush' | 'webPush' | 'ntfy',
): boolean {
  return !settings.envOverrides[field];
}

/**
 * Why web push cannot be turned on yet.
 *
 * It needs a subject — a contact address the browser's push service can reach —
 * and the API refuses to enable it without one. Saying so here is the difference
 * between a switch that explains itself and one that silently does nothing.
 */
export function webPushBlockedReason(settings: NotificationTransportSettings): string | null {
  if (settings.envOverrides.webPush) return null;
  if (!settings.vapidSubject) return 'Set a subject address first (mailto:… or https://…). A browser refuses a subscription signed without one.';
  // The server refuses the switch without a key pair too, and a refusal the
  // switch did not warn about reads as a broken setting.
  if (!settings.hasVapidKeys) return 'Generate Web Push keys first. Every notification is signed with them.';
  return null;
}

/** What to tell someone a write failed. Never the raw message. */
export function describeNotificationError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/environment variable/i.test(message)) {
    return 'That switch is set by an environment variable on this server and cannot be changed here.';
  }
  if (/could not be read/i.test(message)) {
    return 'This server could not read its notification settings, so nothing was saved. Restart it once its database is reachable.';
  }
  if (/needs VAPID keys/i.test(message)) {
    return 'Web push needs keys before it can be turned on. Generate them first.';
  }
  if (/subject/i.test(message)) {
    return 'Web push needs a subject address before it can be turned on.';
  }
  if (/regenerate/i.test(message)) {
    return 'This server already has Web Push keys. Replacing them makes every subscribed browser re-subscribe.';
  }
  if (/admin|forbidden|unauthor/i.test(message)) {
    return 'Only an administrator can change this server’s notification settings.';
  }
  return 'That change could not be saved. Check the connection to the server and try again.';
}
