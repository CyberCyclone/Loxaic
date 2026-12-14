import { describe, expect, it } from 'vitest';
import { CHECKIN_ANSWER_NUDGE, progressNoteText } from '@loxaic/api-client';
import { RUN_ANSWER_AGAIN_NUDGE, RUN_CONTINUE_NUDGE } from '@loxaic/types';
import { applyRewound, canRewind, filesMessage, isContextFailure, PendingSeeds, rewindClearsLiveRun, restoreReportLine, retryAsContinue, retryIndex, rewindMessage, type Rewound } from './rewind';
import type { Message } from './types';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const user = (n: number, text = `m${String(n)}`): Message => ({ id: id(n), role: 'user', text });
const reply = (n: number): Message => ({ id: id(n), role: 'assistant', text: `r${String(n)}` });

const rewound = (from: number, removed: number[], reason: Rewound['reason'] = 'rewind'): Rewound => ({
  type: 'conversation.rewound',
  conversation_id: 'c',
  from_message_id: id(from),
  removed_ids: removed.map(id),
  removed_stream_ids: [],
  reason,
});

describe('applyRewound', () => {
  it('drops the removed messages and keeps the rest in order', () => {
    const msgs = [user(1), reply(2), user(3), reply(4)];
    expect(applyRewound(msgs, rewound(3, [3, 4]))).toEqual([user(1), reply(2)]);
  });

  it('keeps a retry\'s new reply that arrived before the event', () => {
    // The old reply 4 is replaced by 5; 5 landed first.
    const msgs = [user(1), reply(2), user(3), reply(4), reply(5)];
    expect(applyRewound(msgs, rewound(3, [4], 'retry'))).toEqual([user(1), reply(2), user(3), reply(5)]);
  });

  it('drops a bubble still waiting for its id after the point, never one before it', () => {
    const optimisticBefore: Message = { id: 'local-1', role: 'user', text: 'earlier, still waiting' };
    const optimisticAfter: Message = { id: 'local-2', role: 'user', text: 'sent meanwhile' };
    const msgs = [optimisticBefore, user(1), reply(2), optimisticAfter];
    expect(applyRewound(msgs, rewound(1, [1, 2]))).toEqual([optimisticBefore]);
  });

  it('returns the same array when nothing it holds was removed', () => {
    const msgs = [user(1), reply(2)];
    expect(applyRewound(msgs, rewound(9, [9, 10]))).toBe(msgs);
  });
});

describe('canRewind and retryIndex', () => {
  it('offers rewind only on stored messages a person typed', () => {
    expect(canRewind(user(1))).toBe(true);
    expect(canRewind(reply(2))).toBe(false);
    expect(canRewind({ id: 'local-1', role: 'user', text: 'waiting' })).toBe(false);
    expect(canRewind({ ...user(3), text: CHECKIN_ANSWER_NUDGE })).toBe(false);
    // A progress note is the server's only with no author. Its words typed by
    // a person are that person's message, and theirs to rewind to.
    const noteText = progressNoteText('steer', 'It keeps rereading the same file.');
    expect(canRewind({ ...user(5), text: noteText, authorUserId: null })).toBe(false);
    expect(canRewind({ ...user(6), text: noteText, authorUserId: 'u1' })).toBe(true);
    expect(canRewind({ ...user(4), fromAgent: true })).toBe(false);
    // A retry's notes likewise: the server's only with no author.
    expect(canRewind({ ...user(7), text: RUN_CONTINUE_NUDGE, authorUserId: null })).toBe(false);
    expect(canRewind({ ...user(8), text: RUN_CONTINUE_NUDGE, authorUserId: 'u1' })).toBe(true);
    expect(canRewind({ ...user(9), text: RUN_ANSWER_AGAIN_NUDGE, authorUserId: null })).toBe(false);
    expect(canRewind({ ...user(10), text: RUN_ANSWER_AGAIN_NUDGE, authorUserId: 'u1' })).toBe(true);
  });

  it('puts retry on the newest reply to the newest typed message', () => {
    expect(retryIndex([user(1), reply(2), user(3), reply(4)])).toBe(3);
    // A nudge and a later reply in the same turn: still that turn's newest reply.
    expect(retryIndex([user(1), reply(2), { ...user(3), text: CHECKIN_ANSWER_NUDGE }, reply(4)])).toBe(3);
    // The newest message has no reply yet: nothing to retry.
    expect(retryIndex([user(1), reply(2), user(3)])).toBe(-1);
    // A reply still streaming in has no server id yet.
    expect(retryIndex([user(1), { role: 'assistant', text: 'typing' }])).toBe(-1);
    expect(retryIndex([])).toBe(-1);
  });

  it('keeps retry on the newest reply when the typed message is in history not loaded', () => {
    const failed: Message = { ...reply(4), error: true };
    const note: Message = { ...user(3), text: RUN_CONTINUE_NUDGE, authorUserId: null };
    // A long run's newest page: steps, a retry's note and a failed reply, and
    // no message anyone typed.
    expect(retryIndex([reply(1), reply(2), note, failed], true)).toBe(3);
    expect(retryIndex([reply(1), reply(2)], true)).toBe(1);
    // The same page with nothing older left to load: nothing to retry.
    expect(retryIndex([reply(1), reply(2), note, failed])).toBe(-1);
    // A typed message that is loaded still decides, older history or not.
    expect(retryIndex([user(1), reply(2), user(3)], true)).toBe(-1);
    expect(retryIndex([reply(1), user(2), reply(3)], true)).toBe(2);
    // Nothing stored to put it on.
    expect(retryIndex([{ role: 'assistant', text: 'typing' }], true)).toBe(-1);
    expect(retryIndex([], true)).toBe(-1);
  });

  it('offers no retry of a context failure when the typed message is not loaded', () => {
    // The server refuses it (steps finished), and "Edit message" needs the
    // message: a Retry there could only fail.
    for (const errorCode of ['context_cannot_fit', 'context_overflow'] as const) {
      const failed: Message = { ...reply(3), error: true, errorCode };
      expect(retryIndex([reply(1), reply(2), failed], true)).toBe(-1);
      // Loaded, it keeps its place, where "Edit message" goes beside it.
      expect(retryIndex([user(1), reply(2), failed], true)).toBe(2);
    }
    // Any other failure is still retried.
    expect(retryIndex([reply(1), reply(2), { ...reply(3), error: true, errorCode: 'local_model_no_room' }], true)).toBe(2);
  });
});

describe('retryAsContinue', () => {
  const step = (n: number): Message => ({
    ...reply(n),
    tools: [{ tool: 'fs_write', summary: 'a.txt', args: {}, result: 'ok', callId: `c${String(n)}` }],
  });
  const failed = (n: number): Message => ({ ...reply(n), error: true });
  const retryNote = (n: number): Message => ({ ...user(n), text: RUN_CONTINUE_NUDGE, authorUserId: null });

  it('is a failed newest reply: what a server from before Retry kept steps carries on from', () => {
    // A machine dropping mid-run leaves this.
    expect(retryAsContinue([user(1), step(2), failed(3)])).toBe(true);
    expect(retryAsContinue([user(1), failed(2)])).toBe(true);
    // Past an earlier retry's note, which nobody typed.
    expect(retryAsContinue([user(1), step(2), retryNote(3), failed(4)])).toBe(true);
    // With the typed message in history not loaded.
    expect(retryAsContinue([step(2), retryNote(3), failed(4)], true)).toBe(true);
    expect(retryAsContinue([step(2), failed(3)], false)).toBe(false);
  });

  it('is not anything such a server would refuse as a continue', () => {
    // A reply that finished, or was stopped: a current server keeps the steps
    // on a plain retry too.
    expect(retryAsContinue([user(1), step(2), reply(3)])).toBe(false);
    expect(retryAsContinue([user(1), step(2), { ...reply(3), stopped: true }])).toBe(false);
    // Too long for the model: refused either way, and "Edit message" is offered.
    expect(retryAsContinue([user(1), step(2), { ...failed(3), errorCode: 'context_cannot_fit' }])).toBe(false);
    expect(retryAsContinue([user(1), { ...failed(2), errorCode: 'context_overflow' }])).toBe(false);
    // Not the newest thing in the thread, or nothing to retry.
    expect(retryAsContinue([user(1), failed(2), { ...user(3), text: CHECKIN_ANSWER_NUDGE }])).toBe(false);
    expect(retryAsContinue([user(1)])).toBe(false);
    expect(retryAsContinue([])).toBe(false);
  });
});

describe('what the dialog says', () => {
  it('counts what goes, names other people\'s messages, and says when admins keep it', () => {
    expect(rewindMessage({ turns: 1, others: 0, retained: false })).toBe(
      'This message and its reply will be removed, and the message comes back to the composer to edit.',
    );
    expect(rewindMessage({ turns: 3, others: 1, retained: true })).toBe(
      'This message, the 2 messages after it, and every reply will be removed. The message comes back to the composer to edit. ' +
        'One of them was sent by someone else in this conversation. Admins can still read what is removed, as this server keeps deleted chats.',
    );
    expect(rewindMessage({ turns: 2, others: 2, retained: false })).toContain('the message after it');
  });

  it('asks about files in the words of the action', () => {
    expect(filesMessage(1)).toBe('The agent changed 1 file from here on.');
    expect(filesMessage(3)).toBe('The agent changed 3 files from here on.');
  });

  it('reports a restore, naming the first file it could not put back', () => {
    expect(restoreReportLine(null)).toBeNull();
    expect(restoreReportLine({ restored: [], skipped: [] })).toBeNull();
    expect(restoreReportLine({ restored: ['/a', '/b'], skipped: [] })).toBe('Put back 2 files.');
    expect(
      restoreReportLine({
        restored: ['/a'],
        skipped: [
          { path: '/repo/big.bin', reason: 'larger than 10 MiB, so no copy was kept' },
          { path: '/repo/link', reason: 'a symbolic link' },
        ],
      }),
    ).toBe('Put back 1 file. Could not put back big.bin and 1 more: larger than 10 MiB, so no copy was kept.');
  });
});

describe('isContextFailure', () => {
  it('is a failed reply whose request could not fit, by either side', () => {
    expect(isContextFailure({ ...reply(1), error: true, errorCode: 'context_cannot_fit' })).toBe(true);
    expect(isContextFailure({ ...reply(1), error: true, errorCode: 'context_overflow' })).toBe(true);
    expect(isContextFailure({ ...reply(1), error: true, errorCode: 'local_model_no_room' })).toBe(false);
    expect(isContextFailure({ ...reply(1), error: true })).toBe(false);
    expect(isContextFailure({ ...reply(1), errorCode: 'context_overflow' })).toBe(false);
  });
});

describe('PendingSeeds', () => {
  const seed = (text: string) => ({ token: 1, text });

  it('hands a rewound message to its own thread, and only there', () => {
    const seeds = new PendingSeeds();
    // Still on A when the answer lands: straight into the composer.
    expect(seeds.deliver('A', seed('a'), 'A')).toEqual(seed('a'));
    expect(seeds.take('A')).toBeNull();
    // Moved to B meanwhile: B's composer gets nothing, A's text waits for A.
    expect(seeds.deliver('A', seed('a again'), 'B')).toBeNull();
    expect(seeds.take('B')).toBeNull();
    expect(seeds.take('A')).toEqual(seed('a again'));
    expect(seeds.take('A')).toBeNull();
  });

  it('keeps the newest per thread, and nothing for no thread', () => {
    const seeds = new PendingSeeds();
    seeds.deliver('A', seed('first'), null);
    seeds.deliver('A', seed('second'), 'B');
    expect(seeds.take('A')).toEqual(seed('second'));
    expect(seeds.take(null)).toBeNull();
  });
});

describe('rewindClearsLiveRun', () => {
  it('clears what a finished, removed run left on screen', () => {
    expect(rewindClearsLiveRun(undefined, ['old'])).toBe(true);
    expect(rewindClearsLiveRun('old', ['old'])).toBe(true);
  });

  it("keeps a retry's new run's state when the rewind lands after it began", () => {
    expect(rewindClearsLiveRun('new', ['old'])).toBe(false);
  });

  it('changes nothing when no run was removed', () => {
    expect(rewindClearsLiveRun(undefined, [])).toBe(false);
  });
});
