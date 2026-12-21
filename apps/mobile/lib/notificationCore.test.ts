import { describe, expect, it } from 'vitest';
import {
  NOTICE_TITLE,
  badgeCount,
  newestUnseen,
  noticeBody,
  noticeRoute,
  shouldShowNotice,
  unseen,
  type Notice,
} from './notificationCore';

function notice(overrides: Partial<Notice> = {}): Notice {
  return {
    notificationId: 'n1',
    conversationId: '11111111-1111-4111-8111-111111111111',
    conversationTitle: 'Fix the flaky test',
    trigger: 'run_finished',
    body: '',
    surface: 'chat',
    ...overrides,
  };
}

describe('shouldShowNotice', () => {
  it('stays quiet on the device already looking at that conversation', () => {
    // The whole point of the check: the thing that happened is on their screen,
    // and a banner over the newest message would cover it.
    expect(shouldShowNotice(notice(), '11111111-1111-4111-8111-111111111111')).toBe(false);
  });

  it('shows it on a device looking at another thread', () => {
    expect(shouldShowNotice(notice(), '22222222-2222-4222-8222-222222222222')).toBe(true);
  });

  it('shows it with no screen open', () => {
    // A finished run is worth telling about even on the thread list.
    expect(shouldShowNotice(notice(), null)).toBe(true);
  });
});

describe('unseen / newestUnseen', () => {
  const a = notice({ notificationId: 'a' });
  const b = notice({ notificationId: 'b' });

  it('drops a notice already seen — a reconnect replaying it is not news', () => {
    expect(unseen([a, b], new Set(['a']))).toEqual([b]);
  });

  it('keeps every notice when none was seen', () => {
    expect(unseen([a, b], new Set())).toHaveLength(2);
  });

  it('hands over the newest, not the oldest', () => {
    // Two stacking over each other hides both, so a banner shows one.
    expect(newestUnseen([a, b], new Set())?.notificationId).toBe('b');
  });

  it('is null when everything has been seen', () => {
    expect(newestUnseen([a], new Set(['a']))).toBeNull();
  });
});

describe('noticeBody', () => {
  it('is null with previews off — the banner then shows its title alone', () => {
    // The default: no content about the conversation beyond its title.
    expect(noticeBody(notice({ body: '' }))).toBeNull();
    expect(noticeBody(notice({ body: '   ' }))).toBeNull();
  });

  it('carries what the server sent when previews are on', () => {
    expect(noticeBody(notice({ body: 'Run the migrations?' }))).toBe('Run the migrations?');
  });

  it('never invents a description the server did not send', () => {
    // An empty body stays empty rather than becoming "something happened".
    expect(noticeBody(notice({ body: '' }))).toBeNull();
  });
});

describe('badgeCount', () => {
  it('is null at zero — a badge of 0 is not a badge', () => {
    expect(badgeCount(0)).toBeNull();
  });

  it('is null for a figure that was never known', () => {
    // An unknown figure is omitted, never shown as 0 (apps/mobile/AGENTS.md).
    expect(badgeCount(Number.NaN)).toBeNull();
    expect(badgeCount(-1)).toBeNull();
  });

  it('counts a plain number as itself', () => {
    expect(badgeCount(3)).toBe('3');
  });

  it('cuts at 99', () => {
    expect(badgeCount(1_400)).toBe('99+');
    expect(badgeCount(100)).toBe('99+');
  });
});

describe('noticeRoute', () => {
  it('names the surface and the thread it opens', () => {
    const route = noticeRoute(notice({ surface: 'routine' }));
    expect(route).toEqual({ surface: 'routine', conversationId: notice().conversationId });
  });
});

describe('NOTICE_TITLE', () => {
  it('says which of the two things happened', () => {
    expect(NOTICE_TITLE.run_finished).toBe('Chat finished');
    expect(NOTICE_TITLE.needs_you).toBe('Needs your answer');
  });
});
