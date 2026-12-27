import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@loxaic/api-client';
import {
  __resetNoticeStateForTest,
  getNotice,
  observeNotice,
  setOpenConversation,
  showNotice,
} from './useNoticeState';
import type { Notice } from '@/lib/notificationCore';

/**
 * The notice store's own rules, which the pure functions in
 * `lib/notificationCore.ts` cannot cover: this file is about *order* and about
 * what happens when the same notice arrives twice.
 *
 * That is not a hypothetical. The banner once never appeared at all, because a
 * screen's socket folded a notice while its thread was on screen, recorded the id
 * as seen, and then the shell's socket — which every person's sockets all receive
 * it — was dropped as a repeat when the person had moved elsewhere. A test over
 * `shouldShowNotice` alone passes with that bug present.
 */

const CONV_A = '11111111-1111-4111-8111-111111111111';
const CONV_B = '22222222-2222-4222-8222-222222222222';

function notice(overrides: Partial<Notice> = {}): Notice {
  return {
    notificationId: 'n-1',
    conversationId: CONV_A,
    conversationTitle: 'A thread',
    trigger: 'run_finished',
    body: '',
    surface: 'agent',
    ...overrides,
  };
}

function item(overrides: Partial<Extract<ServerMessage, { type: 'notification.item' }>> = {}): ServerMessage {
  return {
    type: 'notification.item',
    notification_id: 'n-1',
    conversation_id: CONV_A,
    conversation_title: 'A thread',
    trigger: 'run_finished',
    body: '',
    surface: 'agent',
    ...overrides,
  };
}

afterEach(() => {
  __resetNoticeStateForTest();
  setOpenConversation(null);
});

describe('showNotice', () => {
  it('shows a notice about a thread nobody is looking at', () => {
    expect(showNotice(notice(), CONV_B)).toBe(true);
    expect(getNotice()?.conversationId).toBe(CONV_A);
  });

  it('says nothing over the thread it is about', () => {
    expect(showNotice(notice(), CONV_A)).toBe(false);
    expect(getNotice()).toBeNull();
  });

  it('shows a notice once, not twice — a replay is not news', () => {
    expect(showNotice(notice(), CONV_B)).toBe(true);
    expect(showNotice(notice(), CONV_B)).toBe(false);
  });

  it('does not spend a notice suppressed by where the person is', () => {
    // The bug this file exists for. The screen's socket folds the notice while its
    // thread is on screen, so nothing is shown; the person then moves elsewhere
    // and the shell's socket folds the very same id. It must still be raised.
    expect(showNotice(notice(), CONV_A)).toBe(false);
    expect(showNotice(notice(), CONV_B)).toBe(true);
    expect(getNotice()?.conversationId).toBe(CONV_A);
  });
});

describe('observeNotice', () => {
  it('raises the banner for a notification.item, and ignores everything else', () => {
    setOpenConversation(CONV_B);
    observeNotice(item(), CONV_B);
    expect(getNotice()?.conversationId).toBe(CONV_A);

    __resetNoticeStateForTest();
    setOpenConversation(CONV_B);
    observeNotice({ type: 'stream.end', stream_id: 's', status: 'complete' } as ServerMessage, CONV_B);
    expect(getNotice()).toBeNull();
  });

  it('says nothing when the open thread is the one it is about', () => {
    setOpenConversation(CONV_A);
    observeNotice(item(), CONV_A);
    expect(getNotice()).toBeNull();
  });
});