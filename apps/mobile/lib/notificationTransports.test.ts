import { describe, expect, it } from 'vitest';
import type { NotificationTransportSettings } from '@loxaic/api-client';
import {
  TRANSPORT_COPY,
  canToggleTransport,
  describeNotificationError,
  webPushBlockedReason,
} from './notificationTransports';

function settings(overrides: Partial<NotificationTransportSettings> = {}): NotificationTransportSettings {
  return {
    expoPush: false,
    webPush: false,
    ntfy: false,
    vapidSubject: '',
    vapidPublicKey: '',
    hasVapidKeys: false,
    envOverrides: { expoPush: false, webPush: false, ntfy: false },
    ...overrides,
  };
}

describe('TRANSPORT_COPY', () => {
  it('explains what each transport costs in trust, not just its name', () => {
    // The sentence an operator reads decides whether notification text leaves
    // their network.
    expect(TRANSPORT_COPY.expoPush.copy).toMatch(/Expo/);
    expect(TRANSPORT_COPY.ntfy.copy).toMatch(/preview/);
  });

  it('covers all three, so no switch renders without words', () => {
    for (const field of ['expoPush', 'webPush', 'ntfy'] as const) {
      expect(TRANSPORT_COPY[field].label).toBeTruthy();
      expect(TRANSPORT_COPY[field].copy.length).toBeGreaterThan(20);
    }
  });
});

describe('canToggleTransport', () => {
  it('refuses a field the environment pins', () => {
    // A deployment that set it in its unit file is authoritative, as with every
    // other admin setting.
    const pinned = settings({ envOverrides: { expoPush: true, webPush: false, ntfy: false } });
    expect(canToggleTransport(pinned, 'expoPush')).toBe(false);
    expect(canToggleTransport(pinned, 'webPush')).toBe(true);
  });

  it('allows an unpinned field', () => {
    expect(canToggleTransport(settings(), 'ntfy')).toBe(true);
  });
});

describe('webPushBlockedReason', () => {
  it('names the missing subject', () => {
    // The API refuses to enable it without one, and a switch that silently does
    // nothing is worse than one that says why.
    expect(webPushBlockedReason(settings())).toMatch(/subject/);
  });

  it('names the missing keys once there is a subject', () => {
    // The API refuses the switch without a key pair as well as without a subject.
    expect(webPushBlockedReason(settings({ vapidSubject: 'mailto:a@b.c' }))).toMatch(/keys/);
  });

  it('says nothing once there is a subject and keys', () => {
    expect(webPushBlockedReason(settings({ vapidSubject: 'mailto:a@b.c', hasVapidKeys: true }))).toBeNull();
  });

  it('says nothing about a pinned field, which the switch already refuses', () => {
    const pinned = settings({ envOverrides: { expoPush: false, webPush: true, ntfy: false } });
    expect(webPushBlockedReason(pinned)).toBeNull();
  });
});

describe('describeNotificationError', () => {
  it('never passes a raw message through', () => {
    const copy = describeNotificationError(new Error('ECONNRESET from db.internal'));
    expect(copy).not.toContain('db.internal');
    expect(copy).toMatch(/try again/);
  });

  it('says what to do about the refusals the API actually makes', () => {
    expect(describeNotificationError(new Error('Web push needs a VAPID subject first'))).toMatch(/subject/);
    expect(describeNotificationError(new Error('already has Web Push keys — pass regenerate'))).toMatch(/re-subscribe|Replace/i);
    expect(describeNotificationError(new Error('admin only'))).toMatch(/administrator/);
    expect(describeNotificationError(new Error('Web push needs VAPID keys — generate them before switching it on'))).toMatch(/Generate them/);
    expect(describeNotificationError(new Error('ntfy is pinned by the NTFY_ENABLED environment variable'))).toMatch(/environment variable/);
    expect(describeNotificationError(new Error('Notification settings could not be read; nothing was saved'))).toMatch(/nothing was saved/);
  });

  it('describes something that is not an Error too', () => {
    expect(describeNotificationError('boom')).toMatch(/could not be saved/);
  });
});
