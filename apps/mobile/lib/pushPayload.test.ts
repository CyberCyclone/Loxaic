import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetPendingTapForTest,
  clearPendingTap,
  parsePushPayload,
  peekPendingTap,
  recordTap,
  takePendingTap,
} from './pushPayload';

const CONV = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  __resetPendingTapForTest();
});

describe('recordTap / takePendingTap', () => {
  it('hands a cold start the tap it was started by', () => {
    // Without this, the first push the app is started by does nothing.
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'chat' });
    expect(takePendingTap()?.conversationId).toBe(CONV);
  });

  it('hands it over exactly once', () => {
    // A screen that took it and then re-asked must not navigate again.
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'chat' });
    takePendingTap();
    expect(takePendingTap()).toBeNull();
  });

  it('is null on an ordinary launch — most were not started by a push', () => {
    expect(takePendingTap()).toBeNull();
  });

  it('keeps the first tap when a second arrives for the same notification', () => {
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'chat' });
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'agent' });
    expect(takePendingTap()?.surface).toBe('chat');
  });

  it('lets a newer notification replace an older waiting one', () => {
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'chat' });
    recordTap({ notificationId: 'n2', conversationId: CONV, surface: 'agent' });
    expect(takePendingTap()?.notificationId).toBe('n2');
  });

  it('can be peeked without being taken', () => {
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'chat' });
    expect(peekPendingTap()?.notificationId).toBe('n1');
    expect(takePendingTap()?.notificationId).toBe('n1');
  });

  it('can be dropped when the thread it names is gone', () => {
    recordTap({ notificationId: 'n1', conversationId: CONV, surface: 'chat' });
    clearPendingTap();
    expect(takePendingTap()).toBeNull();
  });
});

describe('parsePushPayload', () => {
  it('reads an Expo payload', () => {
    expect(parsePushPayload({ conversationId: CONV, surface: 'agent' })).toEqual({
      notificationId: CONV,
      conversationId: CONV,
      surface: 'agent',
    });
  });

  it('carries the notification id when there is one, so a repeat is dropped', () => {
    const tap = parsePushPayload({ conversationId: CONV, notificationId: 'n9', surface: 'chat' });
    expect(tap?.notificationId).toBe('n9');
  });

  it('falls back to chat for a surface it does not know', () => {
    expect(parsePushPayload({ conversationId: CONV, surface: 'nonsense' })?.surface).toBe('chat');
  });

  it('refuses a payload with no conversation', () => {
    expect(parsePushPayload({ body: 'hello' })).toBeNull();
  });

  it('refuses a conversation id that is not one — the app would query nothing', () => {
    // A payload can be anything; a nonsense id would reach a query.
    expect(parsePushPayload({ conversationId: '../../etc/passwd', surface: 'chat' })).toBeNull();
  });

  it('refuses something that is not an object at all', () => {
    expect(parsePushPayload('hello')).toBeNull();
    expect(parsePushPayload(null)).toBeNull();
  });
});
