import { describe, expect, it } from 'vitest';
import {
  RESET_UNREAD,
  UNKNOWN_UNREAD,
  clearAllMarks,
  clearMark,
  isUnread,
  markUnreadFailed,
  markUnreadLoading,
  marksFromList,
  marksFromNotice,
  withCounts,
  withMarks,
} from './unreadStore';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('UNKNOWN_UNREAD', () => {
  it('starts unknown, not empty-and-certain', () => {
    // "Could not ask" must stay distinct from "nothing is unread": a fresh
    // launch has not been told anything either way yet.
    expect(UNKNOWN_UNREAD.source).toBe('loading');
    expect(UNKNOWN_UNREAD.marks).toEqual({});
  });

  it('is what a sign-out resets to', () => {
    // Another account's dots must not show on this one's list.
    expect(RESET_UNREAD.source).toBe('loading');
  });
});

describe('withMarks', () => {
  it('records what the server said', () => {
    const state = withMarks(RESET_UNREAD, { [A]: true, [B]: false });
    expect(isUnread(state, A)).toBe(true);
    expect(isUnread(state, B)).toBe(false);
  });

  it('is replacement per id, leaving an id it did not mention alone', () => {
    // The server sends a mark for every row it answered; an id missing here has
    // left the list rather than become read.
    const state = withMarks(withMarks(RESET_UNREAD, { [A]: true }), { [B]: true });
    expect(isUnread(state, A)).toBe(true);
  });

  it('makes the state a server answer once folded in', () => {
    expect(withMarks(RESET_UNREAD, {}).source).toBe('server');
  });
});

describe('isUnread', () => {
  it('reads an id it was never told about as not unread', () => {
    // A badge that appeared because a request failed would be a lie.
    expect(isUnread(RESET_UNREAD, A)).toBe(false);
  });
});

describe('clearMark', () => {
  it('drops the dot when its thread opens', () => {
    const state = clearMark(withMarks(RESET_UNREAD, { [A]: true }), A);
    expect(isUnread(state, A)).toBe(false);
    expect(isUnread(state, B)).toBe(false);
  });

  it('returns the same object for an id with no dot, so React does not re-render', () => {
    const state = withMarks(RESET_UNREAD, { [A]: true });
    expect(clearMark(state, B)).toBe(state);
  });

  it('leaves the counts alone — the server is authoritative within a moment', () => {
    // This state does not know a row's kind, and taking one off the wrong
    // surface's badge would be worse than a badge one high for a second.
    const state = clearMark(withCounts(withMarks(RESET_UNREAD, { [A]: true }), { chat: 1, agent: 0, routine: 0 }), A);
    expect(state.counts.chat).toBe(1);
  });
});

describe('clearAllMarks', () => {
  it('takes every dot and every count', () => {
    const state = clearAllMarks(withCounts(withMarks(RESET_UNREAD, { [A]: true }), { chat: 4, agent: 0, routine: 0 }));
    expect(isUnread(state, A)).toBe(false);
    expect(state.counts).toEqual({ chat: 0, agent: 0, routine: 0 });
  });
});

describe('withCounts', () => {
  it('takes the server\'s numbers over whatever was shown', () => {
    const state = withCounts(RESET_UNREAD, { chat: 7, agent: 2, routine: 0 });
    expect(state.counts.chat).toBe(7);
    expect(state.source).toBe('server');
  });
});

describe('markUnreadFailed / markUnreadLoading', () => {
  it('says "could not ask" when there is no answer to show', () => {
    expect(markUnreadFailed(RESET_UNREAD).source).toBe('failed');
  });

  it('leaves an answer that is already showing alone', () => {
    // A failed refresh must not wipe the dots a good load put there.
    const state = markUnreadFailed(withCounts(RESET_UNREAD, { chat: 1, agent: 0, routine: 0 }));
    expect(state.source).toBe('server');
    expect(state.counts.chat).toBe(1);
  });

  it('goes back to loading when a retry is asked for', () => {
    expect(markUnreadLoading(markUnreadFailed(RESET_UNREAD)).source).toBe('loading');
  });

  it('stays as it is when nothing had failed', () => {
    expect(markUnreadLoading(RESET_UNREAD).source).toBe('loading');
  });
});

describe('marksFromList', () => {
  it('takes a mark from every row the server answered for', () => {
    expect(marksFromList([{ id: 'a', unread: true }, { id: 'b', unread: false }])).toEqual({ a: true, b: false });
  });

  it('leaves out a row with no mark, rather than reading it as read', () => {
    // An older server sends no field; "read" would wipe a dot a notice just set.
    expect(marksFromList([{ id: 'a' }, { id: 'b', unread: true }])).toEqual({ b: true });
  });

  it('is nothing for an empty list', () => {
    expect(marksFromList([])).toEqual({});
  });
});

describe('marksFromNotice', () => {
  it('marks the thread a notice is about', () => {
    expect(marksFromNotice('a', null)).toEqual({ a: true });
    expect(marksFromNotice('a', 'b')).toEqual({ a: true });
  });

  it('marks nothing when this device has that thread open', () => {
    expect(marksFromNotice('a', 'a')).toEqual({});
  });
});
