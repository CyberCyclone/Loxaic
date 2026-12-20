import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'ios' }));
const store = vi.hoisted(() => new Map<string, string>());
const native = vi.hoisted(() => ({
  getPermissionsAsync: vi.fn(),
  requestPermissionsAsync: vi.fn(),
  getExpoPushTokenAsync: vi.fn(),
  setNotificationChannelAsync: vi.fn(() => Promise.resolve()),
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(),
  AndroidImportance: { HIGH: 4, DEFAULT: 3 },
}));
const registerPushToken = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('expo-notifications', () => native);
// The real module's shape on a phone: `isDevice` was removed from
// expo-constants, so anything still reading it sees `undefined`.
vi.mock('expo-constants', () => ({ default: {} }));
vi.mock('@loxaic/api-client', () => ({ registerPushToken, unregisterPushToken: vi.fn() }));
vi.mock('./deviceId', () => ({ deviceIdentifier: () => 'device-1' }));
vi.mock('./storage', () => ({
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
}));
vi.mock('./pushPayload', () => ({ parsePushPayload: vi.fn(), recordTap: vi.fn() }));

const { getPushRegistration, registerForPush, subscribePush } = await import('./push');

beforeEach(() => {
  platform.OS = 'ios';
  store.clear();
  vi.clearAllMocks();
  native.getPermissionsAsync.mockResolvedValue({ granted: false, status: 'undetermined' });
  native.requestPermissionsAsync.mockResolvedValue({ granted: true, status: 'granted' });
  native.getExpoPushTokenAsync.mockResolvedValue({ data: 'ExponentPushToken[abc]' });
  registerPushToken.mockResolvedValue({ channels: { expoPush: true, webPush: false } });
});

describe('registerForPush', () => {
  it('asks an iPhone for permission and registers its token', async () => {
    const result = await registerForPush('server-a');
    expect(native.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(registerPushToken).toHaveBeenCalledWith({ kind: 'expo', token: 'ExponentPushToken[abc]', deviceId: 'device-1' });
    expect(result.state).toBe('registered');
    expect(getPushRegistration().state).toBe('registered');
  });

  it('asks an Android phone too', async () => {
    platform.OS = 'android';
    const result = await registerForPush('server-a');
    expect(native.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(result.state).toBe('registered');
  });

  it('asks once per server: a later sign-in with no answer on record is not asked again', async () => {
    store.set('loxaic-push-asked:server-a', '1');
    const result = await registerForPush('server-a');
    expect(native.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(result.state).toBe('denied');
    expect(getPushRegistration().state).toBe('denied');
  });

  it('shows why when the token cannot be had, as on a simulator with no push service', async () => {
    native.getExpoPushTokenAsync.mockRejectedValue(new Error('no valid aps-environment'));
    const result = await registerForPush('server-a');
    expect(result.state).toBe('failed');
    expect(getPushRegistration()).toMatchObject({ state: 'failed', error: 'no valid aps-environment' });
  });

  it('tells the screen when push does not exist here, rather than leaving it on "asking"', async () => {
    platform.OS = 'web';
    const seen: string[] = [];
    const stop = subscribePush(() => { seen.push(getPushRegistration().state); });
    const result = await registerForPush('server-a');
    stop();
    expect(result.state).toBe('unsupported');
    expect(seen).toEqual(['unsupported']);
    expect(native.requestPermissionsAsync).not.toHaveBeenCalled();
  });
});
