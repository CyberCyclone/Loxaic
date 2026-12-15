import { describe, expect, it } from 'vitest';
import {
  ANDROID_CHANNELS,
  PUSH_PERMISSION_COPY,
  androidChannelFor,
  askedStorageKey,
  canOpenDeviceSettings,
  canSubscribeWeb,
  deviceStorageKey,
  serverCopy,
  shouldAskForPermission,
} from './pushCore';

describe('canOpenDeviceSettings', () => {
  it('offers it only where the person can fix it — a denied permission', () => {
    expect(canOpenDeviceSettings('denied')).toBe(true);
    expect(canOpenDeviceSettings('registered')).toBe(false);
    expect(canOpenDeviceSettings('unsupported')).toBe(false);
    expect(canOpenDeviceSettings('asking')).toBe(false);
  });
});

describe('PUSH_PERMISSION_COPY', () => {
  it('has a sentence for every state, so a row is never blank', () => {
    for (const state of ['unsupported', 'asking', 'granting', 'registered', 'denied', 'unavailable', 'failed'] as const) {
      expect(PUSH_PERMISSION_COPY[state]).toBeTruthy();
    }
  });

  it('says what to do when notifications are off', () => {
    expect(PUSH_PERMISSION_COPY.denied).toContain('device settings');
  });
});

describe('serverCopy', () => {
  it('says so when the server has not answered', () => {
    expect(serverCopy(null)).toContain('not said');
  });

  it('names what an admin has to do when both channels are off', () => {
    // Both are off by default, and a device registered against one hears
    // nothing however every switch is set.
    expect(serverCopy({ expoPush: false, webPush: false })).toContain('admin');
  });

  it('names the channels that are on', () => {
    expect(serverCopy({ expoPush: true, webPush: false })).toContain('the Loxaic app');
    expect(serverCopy({ expoPush: true, webPush: true })).toContain('and');
  });
});

describe('androidChannelFor', () => {
  it('gives a question the channel allowed to interrupt', () => {
    expect(androidChannelFor('needs_you')).toBe('loxaic-needs-you');
  });

  it('keeps a finished chat on the quiet one', () => {
    expect(androidChannelFor('run_finished')).toBe('loxaic-chats');
  });

  it('matches the channels the app creates', () => {
    // A mismatch would post a question to the quiet channel and have the OS
    // swallow it.
    const ids = ANDROID_CHANNELS.map((c) => c.id);
    expect(ids).toContain(androidChannelFor('needs_you'));
    expect(ids).toContain(androidChannelFor('run_finished'));
  });
});

describe('shouldAskForPermission', () => {
  it('asks when nothing is known yet', () => {
    expect(shouldAskForPermission(false, 'undetermined')).toBe(true);
  });

  it('does not ask again after a no — a prompt on every launch gets uninstalled', () => {
    expect(shouldAskForPermission(true, 'undetermined')).toBe(false);
    expect(shouldAskForPermission(true, 'denied')).toBe(false);
  });

  it('does not ask what is already allowed', () => {
    expect(shouldAskForPermission(false, 'granted')).toBe(false);
  });
});

describe('deviceStorageKey', () => {
  it('is per server, so one install can belong to two hosts', () => {
    expect(deviceStorageKey('a')).not.toBe(deviceStorageKey('b'));
  });

  it('survives a missing key rather than colliding with any server', () => {
    expect(deviceStorageKey(null)).toBe('loxaic-device-id:unknown');
  });
});

describe('askedStorageKey', () => {
  it('is separate from the device id, so a re-install still asks', () => {
    expect(askedStorageKey('a')).not.toBe(deviceStorageKey('a'));
  });
});

describe('canSubscribeWeb', () => {
  const secure = { secureContext: true, hasServiceWorker: true, standalone: true };

  it('never registers on Electron — its renderer is web, but nothing can serve it', () => {
    expect(canSubscribeWeb('electron', secure)).toEqual({ ok: false, state: 'unsupported' });
  });

  it('registers natively without asking about service workers', () => {
    expect(canSubscribeWeb('ios', { secureContext: false, hasServiceWorker: false, standalone: false })).toEqual({ ok: true });
    expect(canSubscribeWeb('android', { secureContext: false, hasServiceWorker: false, standalone: false })).toEqual({ ok: true });
  });

  it('refuses a browser with no service worker', () => {
    expect(canSubscribeWeb('web', { ...secure, hasServiceWorker: false })).toEqual({ ok: false, state: 'unavailable' });
  });

  it('refuses an insecure origin — push needs https', () => {
    expect(canSubscribeWeb('web', { ...secure, secureContext: false })).toEqual({ ok: false, state: 'unavailable' });
  });

  it('refuses an iOS tab: web push needs an installed app', () => {
    expect(canSubscribeWeb('web', { ...secure, standalone: false })).toEqual({ ok: false, state: 'unavailable' });
  });

  it('allows an installed PWA on a secure origin', () => {
    expect(canSubscribeWeb('web', secure)).toEqual({ ok: true });
  });
});
