import { describe, expect, it } from 'vitest';
import { CHECKIN_ANSWER_NUDGE, progressNoteText, type ApiMessage, type StreamSnapshot } from '@loxaic/api-client';
import { applyEventToMsgs, applySnapshotToMsgs, reconstructMessages, toolSummary } from './streamMessages';
import type { Message } from './types';
import { compactionCardState } from '@/components/chat/compactionState';

/**
 * A failed turn has to say why on all three routes a message reaches the
 * screen: live (`message.end`), catching up on a running stream (the
 * snapshot), and a cold reload (history). The reload path is the one that was
 * silently empty — it never set `error` at all.
 */
const REASON = 'Failed to load model "qwen3.8-27b@q5_k_xl". Error: out of memory';

function row(overrides: Partial<ApiMessage>): ApiMessage {
  return {
    id: 'a1',
    conversationId: 'c1',
    parentId: null,
    authorType: 'assistant',
    authorUserId: null,
    origin: 'server',
    deviceId: null,
    model: 'm',
    lamport: 1,
    content: [],
    status: 'complete',
    error: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    usage: null,
    ...overrides,
  };
}

describe('failed turns carry their reason', () => {
  it('from message.end', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '' }];
    const [m] = applyEventToMsgs(msgs, { kind: 'message.end', message_id: 'a1', status: 'error', error: REASON });
    expect(m.error).toBe(true);
    expect(m.errorText).toBe(REASON);
  });

  it('keeps the code of a reply that could not fit, live and from history, so it can offer Edit message (#166)', () => {
    const live = applyEventToMsgs([{ id: 'a1', role: 'assistant', text: '' }], {
      kind: 'message.end', message_id: 'a1', status: 'error', error: 'too long', error_code: 'context_overflow',
    });
    expect(live[0].errorCode).toBe('context_overflow');
    const [stored] = reconstructMessages([row({ status: 'error', error: 'too long', errorCode: 'context_cannot_fit' })]);
    expect(stored.errorCode).toBe('context_cannot_fit');
    // A code this client does not know is not one.
    const [unknown] = reconstructMessages([row({ status: 'error', error: 'x', errorCode: 'something_new' })]);
    expect(unknown.errorCode).toBeUndefined();
  });

  it('not from a cancelled message.end, which stays a stop', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: 'partial' }];
    const [m] = applyEventToMsgs(msgs, { kind: 'message.end', message_id: 'a1', status: 'cancelled' });
    expect(m.error).toBe(false);
    expect(m.errorText).toBeUndefined();
    expect(m.stopped).toBe(true);
  });

  it('drops a reply a progress review cut short before anything was written', () => {
    const msgs: Message[] = [
      { id: 'u1', role: 'user', text: 'go' },
      { id: 'a1', role: 'assistant', text: '' },
    ];
    expect(applyEventToMsgs(msgs, { kind: 'message.end', message_id: 'a1', status: 'cancelled', discard: true })).toEqual([msgs[0]]);
    // Without the mark it is a stop like any other, and stays.
    expect(applyEventToMsgs(msgs, { kind: 'message.end', message_id: 'a1', status: 'cancelled' })).toHaveLength(2);
  });

  it('from a stream snapshot', () => {
    const snapshot: StreamSnapshot = {
      messages: [
        {
          message_id: 'a1',
          author_type: 'assistant',
          parent_id: null,
          text: 'partial',
          thinking: '',
          tool_calls: [],
          status: 'error',
          error: REASON,
        },
      ],
    } as unknown as StreamSnapshot;
    const [m] = applySnapshotToMsgs([], snapshot);
    expect(m.error).toBe(true);
    expect(m.errorText).toBe(REASON);
    expect(m.text).toBe('partial');
  });

  it('from history, with partial text kept', () => {
    const [m] = reconstructMessages([
      row({ status: 'error', error: REASON, content: [{ kind: 'text', text: 'partial' }] }),
    ]);
    expect(m.error).toBe(true);
    expect(m.errorText).toBe(REASON);
    expect(m.text).toBe('partial');
  });

  it('from history rows that predate the column: flagged, with no invented reason', () => {
    const [m] = reconstructMessages([row({ status: 'error', error: null })]);
    expect(m.error).toBe(true);
    expect(m.errorText).toBeUndefined();
  });

  it('a failed compaction reloads as failed, not as a card still compacting', () => {
    // A failed summary row never gets a compaction block, and "no stats" used
    // to be all it took to render the live spinner.
    const [m] = reconstructMessages([
      row({ authorType: 'summary', status: 'error', error: REASON, content: [{ kind: 'text', text: 'partial sum' }] }),
    ]);
    expect(m.role).toBe('summary');
    expect(m.error).toBe(true);
    expect(m.errorText).toBe(REASON);
    expect(m.compaction).toBeUndefined();
    expect(compactionCardState(m.compaction, m.error)).toBe('failed');
  });

  it('a summary still streaming is live, and a finished one is not', () => {
    const [streaming] = reconstructMessages([row({ authorType: 'summary', status: 'streaming', content: [] })]);
    expect(compactionCardState(streaming.compaction, streaming.error)).toBe('live');
    const [done] = reconstructMessages([
      row({
        authorType: 'summary',
        content: [
          { kind: 'text', text: 'summary' },
          { kind: 'compaction', messages_compacted: 2, before_tokens: 10, after_tokens: 2, saved_tokens: 8, before_estimated: false },
        ],
      }),
    ]);
    expect(compactionCardState(done.compaction, done.error)).toBe('done');
  });

  it('a stopped compaction stops being live, from message.end', () => {
    // A stop ends the summary `cancelled`: no stats, no error — which was
    // exactly "still compacting", so the card spun on after the run was over.
    const msgs: Message[] = [
      { id: 'u1', role: 'user', text: 'hi' },
      { id: 's1', role: 'summary', text: 'half a sum' },
    ];
    const [, s] = applyEventToMsgs(msgs, { kind: 'message.end', message_id: 's1', status: 'cancelled' });
    expect(s.stopped).toBe(true);
    expect(s.error).toBe(false);
    expect(compactionCardState(s.compaction, s.error, s.stopped)).toBe('stopped');
  });

  it('a stopped compaction stays stopped after a restart, when the finished run is snapshotted back in', () => {
    // History leaves the cancelled summary out, but a fresh subscribe
    // snapshots the conversation's last few runs, finished ones included, and
    // the snapshot puts it back by lamport. That is how an automatic
    // compaction stopped mid-run went on spinning across app restarts.
    const loaded = reconstructMessages([
      row({ id: 'u1', authorType: 'user', lamport: 1, content: [{ kind: 'text', text: 'go' }] }),
      row({ id: 's1', authorType: 'summary', lamport: 2, status: 'cancelled', content: [{ kind: 'text', text: '' }] }),
    ]);
    expect(loaded.map((m) => m.id)).toEqual(['u1']);
    const snapshot = {
      messages: [
        { message_id: 's1', author_type: 'summary', parent_id: 'u1', lamport: 2, text: 'half a sum', thinking: '', tool_calls: [], status: 'cancelled' },
      ],
    } as unknown as StreamSnapshot;
    const msgs = applySnapshotToMsgs(loaded, snapshot);
    expect(msgs.map((m) => m.id)).toEqual(['u1', 's1']);
    const s = msgs[1];
    expect(compactionCardState(s.compaction, s.error, s.stopped)).toBe('stopped');
  });

  it('a stopped compaction is not reloaded at all', () => {
    expect(reconstructMessages([row({ authorType: 'summary', status: 'cancelled', content: [{ kind: 'text', text: '' }] })])).toEqual([]);
  });

  it('a failed compaction is failed even if also marked stopped, and only a stop is a stop', () => {
    expect(compactionCardState(undefined, true, true)).toBe('failed');
    expect(compactionCardState(undefined, false, false)).toBe('live');
    expect(compactionCardState(undefined, false, undefined)).toBe('live');
  });

  it('a compaction the server made on its own says so, live and reloaded', () => {
    // Dropped on both routes, every automatic compaction read "Compacted" and
    // lost the note that the conversation had reached the context limit.
    const stats = { messages_compacted: 9, before_tokens: 100, after_tokens: 10, saved_tokens: 90, before_estimated: false, auto: true };
    const live = applyEventToMsgs([{ id: 's1', role: 'summary', text: 'summary' }], { kind: 'compaction', message_id: 's1', ...stats });
    expect(live[0].compaction?.auto).toBe(true);
    const [loaded] = reconstructMessages([
      row({ authorType: 'summary', content: [{ kind: 'text', text: 'summary' }, { kind: 'compaction', ...stats }] }),
    ]);
    expect(loaded.compaction?.auto).toBe(true);
  });

  it('never on a completed history row', () => {
    const [m] = reconstructMessages([row({ content: [{ kind: 'text', text: 'fine' }] })]);
    expect(m.error).toBe(false);
    expect(m.errorText).toBeUndefined();
  });
});

/**
 * Who settled a check-in has to survive every route too. The client used to
 * drop it on all three, so the transcript said "You asked" whatever happened.
 */
describe('check-in provenance', () => {
  const nudge = (authorUserId: string | null) =>
    row({ id: 'n1', authorType: 'user', authorUserId, model: null, content: [{ kind: 'text', text: CHECKIN_ANSWER_NUDGE }] });

  it('from history: null means nobody, an id means that person', () => {
    expect(reconstructMessages([nudge(null)])[0]).toHaveProperty('authorUserId', null);
    expect(reconstructMessages([nudge('u1')])[0].authorUserId).toBe('u1');
  });

  it('from history: an ordinary user message carries none', () => {
    const typed = row({ id: 'u2', authorType: 'user', authorUserId: 'u1', content: [{ kind: 'text', text: 'hello' }] });
    expect(reconstructMessages([typed])[0]).not.toHaveProperty('authorUserId');
    // A progress note's words carry theirs too: null for the server's own,
    // a name for someone who typed them.
    const noteText = progressNoteText('answer', 'It has the cause.');
    const note = (authorUserId: string | null) => row({ id: 'p1', authorType: 'user', authorUserId, model: null, content: [{ kind: 'text', text: noteText }] });
    expect(reconstructMessages([note(null)])[0]).toHaveProperty('authorUserId', null);
    expect(reconstructMessages([note('u1')])[0].authorUserId).toBe('u1');
  });

  it('from message.start, keeping silence distinct from null', () => {
    const withNull = applyEventToMsgs([], {
      kind: 'message.start',
      message_id: 'n1',
      author_type: 'user',
      parent_id: null,
      text: CHECKIN_ANSWER_NUDGE,
      author_user_id: null,
    });
    expect(withNull[0]).toHaveProperty('authorUserId', null);
    const silent = applyEventToMsgs([], {
      kind: 'message.start',
      message_id: 'n1',
      author_type: 'user',
      parent_id: null,
      text: CHECKIN_ANSWER_NUDGE,
    });
    expect(silent[0]).not.toHaveProperty('authorUserId');
  });

  it('from a snapshot', () => {
    const snapshot: StreamSnapshot = {
      messages: [
        {
          message_id: 'a1',
          author_type: 'assistant',
          parent_id: null,
          text: '',
          thinking: '',
          tool_calls: [],
          status: 'complete',
        },
        {
          message_id: 'n1',
          author_type: 'user',
          parent_id: 'a1',
          text: CHECKIN_ANSWER_NUDGE,
          thinking: '',
          tool_calls: [],
          status: 'complete',
          author_user_id: null,
        },
      ],
    };
    const msgs = applySnapshotToMsgs([], snapshot);
    expect(msgs[1]).toHaveProperty('authorUserId', null);
  });
});

describe('usage arrives per request (#193)', () => {
  const turn = {
    prompt_tokens: 1200,
    completion_tokens: 30,
    total_tokens: 1230,
    prompt_tps: null,
    gen_tps: 40,
    total_ms: 900,
    context: {
      used_tokens: 1230,
      parts: [{ category: 'history' as const, tokens: 1230 }],
      history_messages: 2,
      window_tokens: 8192,
    },
  };

  it('sets usage from message.usage, on that message only, before its message.end', () => {
    const msgs: Message[] = [
      { id: 'a0', role: 'assistant', text: 'earlier' },
      { id: 'a1', role: 'assistant', text: '' },
    ];
    const next = applyEventToMsgs(msgs, { kind: 'message.usage', message_id: 'a1', usage: turn });
    expect(next[0].usage).toBeUndefined();
    expect(next[1].usage?.in).toBe(1200);
    expect(next[1].usage?.context?.window_tokens).toBe(8192);
    // The message is not ended by it — only told what its request cost.
    expect(next[1].error).toBeUndefined();
    expect(next[1].stopped).toBeUndefined();
  });

  it('keeps it through a message.end from a server that sent none there', () => {
    const withUsage = applyEventToMsgs([{ id: 'a1', role: 'assistant', text: '' }], {
      kind: 'message.usage',
      message_id: 'a1',
      usage: turn,
    });
    const [m] = applyEventToMsgs(withUsage, { kind: 'message.end', message_id: 'a1', status: 'complete' });
    expect(m.usage?.in).toBe(1200);
  });
});

describe('a snapshot folded into a thread loaded a page at a time (#213)', () => {
  const snap = (...ms: { id: string; lamport?: number; text: string }[]) =>
    ({
      status: 'complete',
      messages: ms.map((m) => ({
        message_id: m.id,
        author_type: 'assistant',
        parent_id: null,
        ...(m.lamport === undefined ? {} : { lamport: m.lamport }),
        text: m.text,
        thinking: '',
        tool_calls: [],
        status: 'complete',
      })),
    }) as unknown as StreamSnapshot;
  const loaded: Message[] = [
    { id: 'u2', role: 'user', text: 'long turn', lamport: 200 },
    { id: 'a2', role: 'assistant', text: 'done', lamport: 300 },
  ];

  it('leaves out a run older than the loaded page when there is more history to scroll to', () => {
    const msgs = applySnapshotToMsgs(loaded, snap({ id: 'a1', lamport: 100, text: 'old echo' }), { olderUnloaded: true });
    expect(msgs.map((m) => m.id)).toEqual(['u2', 'a2']);
  });

  it('places it by lamport when the whole thread is loaded', () => {
    const msgs = applySnapshotToMsgs(loaded, snap({ id: 'a1', lamport: 100, text: 'old echo' }));
    expect(msgs.map((m) => m.id)).toEqual(['a1', 'u2', 'a2']);
  });

  it('still appends a newer run this device missed while it was away', () => {
    const msgs = applySnapshotToMsgs(loaded, snap({ id: 'a3', lamport: 400, text: 'newer' }), { olderUnloaded: true });
    expect(msgs.map((m) => m.id)).toEqual(['u2', 'a2', 'a3']);
  });

  it('appends a message with no lamport, as an older server sends', () => {
    const msgs = applySnapshotToMsgs(loaded, snap({ id: 'x', text: 'no position' }), { olderUnloaded: true });
    expect(msgs.map((m) => m.id)).toEqual(['u2', 'a2', 'x']);
  });

  it('keeps an optimistic bubble last', () => {
    const withBubble: Message[] = [...loaded, { id: 'lm1', role: 'user', text: 'sending' }];
    const msgs = applySnapshotToMsgs(withBubble, snap({ id: 'a1', lamport: 100, text: 'old' }));
    expect(msgs.map((m) => m.id)).toEqual(['a1', 'u2', 'a2', 'lm1']);
  });

  it('gives the sent bubble its position when its message.start arrives', () => {
    // The bubble was renamed to its real id first (promotePendingUserMsg); the
    // event's lamport is what lets history be merged around it.
    const bubble: Message = { id: 'u1', role: 'user', text: 'hi' };
    const start = { kind: 'message.start', message_id: 'u1', author_type: 'user', parent_id: null, text: 'hi' } as const;
    expect(applyEventToMsgs([bubble], { ...start, lamport: 900 })).toEqual([{ ...bubble, lamport: 900 }]);
    const placed: Message = { ...bubble, lamport: 5 };
    expect(applyEventToMsgs([placed], { ...start, lamport: 900 })[0].lamport).toBe(5);
    const unplaced = [bubble];
    expect(applyEventToMsgs(unplaced, start)).toBe(unplaced);
  });
});

describe('an instructions change on a user message', () => {
  const update = { kind: 'instructions_update' as const, path: 'AGENTS.md', text: '<project-instructions-update …>', summary: 'AGENTS.md: 1 section changed' };

  it('is read back from history, without touching what the user typed', () => {
    const [m] = reconstructMessages([
      row({ id: 'u1', authorType: 'user', content: [{ kind: 'text', text: 'hello' }, update] }),
    ]);
    expect(m.text).toBe('hello');
    expect(m.instructionsUpdate).toEqual({ path: 'AGENTS.md', summary: 'AGENTS.md: 1 section changed' });
  });

  it('arrives live on the message it rode on, and only that one', () => {
    const msgs = [
      { id: 'u1', role: 'user' as const, text: 'one' },
      { id: 'u2', role: 'user' as const, text: 'two' },
    ];
    const next = applyEventToMsgs(msgs, { kind: 'instructions.update', message_id: 'u2', path: 'AGENTS.md', summary: 'AGENTS.md: rewritten' });
    expect(next[0].instructionsUpdate).toBeUndefined();
    expect(next[1].instructionsUpdate).toEqual({ path: 'AGENTS.md', summary: 'AGENTS.md: rewritten' });
  });

  it('survives a reconnect through the snapshot', () => {
    const snapshot = {
      messages: [
        {
          message_id: 'u1', author_type: 'user', parent_id: null, text: 'hi', thinking: '', tool_calls: [], status: 'complete',
          instructions_update: { path: 'AGENTS.md', summary: 'AGENTS.md was removed' },
        },
      ],
    } as unknown as StreamSnapshot;
    const [m] = applySnapshotToMsgs([], snapshot);
    expect(m.instructionsUpdate).toEqual({ path: 'AGENTS.md', summary: 'AGENTS.md was removed' });
  });
});

describe('a skill on a user message (#283)', () => {
  const skill = { kind: 'skill' as const, name: 'debug', source: 'builtin' as const, text: 'The user invoked …' };
  const update = { kind: 'skills_update' as const, text: '<skills-update>…', summary: 'Skills changed: added house-style' };

  it('is read back from history, without touching what the user typed', () => {
    const [m] = reconstructMessages([
      row({ id: 'u1', authorType: 'user', content: [{ kind: 'text', text: '/debug it' }, update, skill] }),
    ]);
    expect(m.text).toBe('/debug it');
    expect(m.skill).toEqual({ name: 'debug', source: 'builtin' });
    expect(m.skillsUpdate).toEqual({ summary: 'Skills changed: added house-style' });
  });

  it('arrives live on the message it rode on, and only that one', () => {
    const msgs = [
      { id: 'u1', role: 'user' as const, text: 'one' },
      { id: 'u2', role: 'user' as const, text: '/debug two' },
    ];
    const invoked = applyEventToMsgs(msgs, { kind: 'skill.invoked', message_id: 'u2', name: 'debug', source: 'builtin' });
    const told = applyEventToMsgs(invoked, { kind: 'skills.update', message_id: 'u2', summary: 'Skills changed: removed x' });
    expect(told[0].skill).toBeUndefined();
    expect(told[1]).toMatchObject({ skill: { name: 'debug', source: 'builtin' }, skillsUpdate: { summary: 'Skills changed: removed x' } });
  });

  it('survives a reconnect through the snapshot', () => {
    const snapshot = {
      messages: [
        {
          message_id: 'u1', author_type: 'user', parent_id: null, text: '/debug', thinking: '', tool_calls: [], status: 'complete',
          skill: { name: 'debug', source: 'user' }, skills_update: { summary: 'Skills changed: added a' },
        },
      ],
    } as unknown as StreamSnapshot;
    const [m] = applySnapshotToMsgs([], snapshot);
    expect(m.skill).toEqual({ name: 'debug', source: 'user' });
    expect(m.skillsUpdate).toEqual({ summary: 'Skills changed: added a' });
  });
});

describe('why a tool call ran without asking survives every path', () => {
  const permission = { by: 'rule' as const, rule: 'npm test' };

  it('from the live result', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '', tools: [{ tool: 'bash', summary: 'npm test', result: '', callId: 'c1' }] }];
    const [m] = applyEventToMsgs(msgs, { kind: 'tool.result', message_id: 'a1', call_id: 'c1', tool: 'bash', output: 'ok', ok: true, permission });
    expect(m.tools?.[0].permission).toEqual(permission);
  });

  it('from history', () => {
    const msgs = reconstructMessages([
      row({ id: 'a1', content: [{ kind: 'tool_call', call_id: 'c1', tool: 'bash', args: { command: 'npm test' } }] }),
      row({ id: 't1', authorType: 'tool', lamport: 2, content: [{ kind: 'tool_result', call_id: 'c1', output: 'ok', ok: true, permission }] }),
    ]);
    expect(msgs.find((m) => m.id === 'a1')?.tools?.[0].permission).toEqual(permission);
  });

  it('from a snapshot', () => {
    const [m] = applySnapshotToMsgs([], {
      messages: [
        {
          message_id: 'a1',
          author_type: 'assistant',
          parent_id: null,
          text: '',
          thinking: '',
          tool_calls: [{ call_id: 'c1', tool: 'bash', args: { command: 'npm test' }, output: 'ok', ok: true, permission }],
          status: 'complete',
        },
      ],
    } as unknown as StreamSnapshot);
    expect(m.tools?.[0].permission).toEqual(permission);
  });
});

describe('a web_fetch screenshot reaches the card on every path (#281)', () => {
  const images = [{ ref: '00000000-0000-4000-8000-000000000001', mime: 'image/png', name: 'screenshot-c1.png' }];
  const fetchCall = { kind: 'tool_call' as const, call_id: 'c1', tool: 'web_fetch', args: { url: 'https://example.com', screenshot: true } };

  it('from the live result', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '', tools: [{ tool: 'web_fetch', summary: 'example.com', result: '', callId: 'c1' }] }];
    const [m] = applyEventToMsgs(msgs, { kind: 'tool.result', message_id: 'a1', call_id: 'c1', tool: 'web_fetch', output: 'ok', ok: true, images, browser: true });
    expect(m.tools?.[0].images).toEqual(images);
    expect(m.tools?.[0].browser).toBe(true);
  });

  it('from history', () => {
    const msgs = reconstructMessages([
      row({ id: 'a1', content: [fetchCall] }),
      row({ id: 't1', authorType: 'tool', lamport: 2, content: [{ kind: 'tool_result', call_id: 'c1', output: 'ok', ok: true, images, images_sent_to_model: true, browser: true }] }),
    ]);
    expect(msgs.find((m) => m.id === 'a1')?.tools?.[0].images).toEqual(images);
    expect(msgs.find((m) => m.id === 'a1')?.tools?.[0].browser).toBe(true);
  });

  it('from a snapshot', () => {
    const [m] = applySnapshotToMsgs([], {
      messages: [
        {
          message_id: 'a1',
          author_type: 'assistant',
          parent_id: null,
          text: '',
          thinking: '',
          tool_calls: [{ call_id: 'c1', tool: 'web_fetch', args: fetchCall.args, output: 'ok', ok: true, images, browser: true }],
          status: 'complete',
        },
      ],
    } as unknown as StreamSnapshot);
    expect(m.tools?.[0].images).toEqual(images);
    expect(m.tools?.[0].browser).toBe(true);
  });

  it('and a result without one carries none', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '', tools: [{ tool: 'web_fetch', summary: 'x', result: '', callId: 'c1' }] }];
    const [m] = applyEventToMsgs(msgs, { kind: 'tool.result', message_id: 'a1', call_id: 'c1', tool: 'web_fetch', output: 'ok', ok: true });
    expect(m.tools?.[0].images).toBeUndefined();
    expect(m.tools?.[0].browser).toBeUndefined();
  });
});

describe('a tool call keeps its arguments in full on every path (#267)', () => {
  const args = { command: `touch a.txt && ${'echo more; '.repeat(30)}`, timeout: 30 };

  it('from the live call', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '' }];
    const [m] = applyEventToMsgs(msgs, { kind: 'tool.call', message_id: 'a1', call_id: 'c1', tool: 'bash', args });
    expect(m.tools?.[0].args).toEqual(args);
  });

  it('from history', () => {
    const msgs = reconstructMessages([row({ id: 'a1', content: [{ kind: 'tool_call', call_id: 'c1', tool: 'bash', args }] })]);
    expect(msgs.find((m) => m.id === 'a1')?.tools?.[0].args).toEqual(args);
  });

  it('from a snapshot', () => {
    const [m] = applySnapshotToMsgs([], {
      messages: [
        {
          message_id: 'a1',
          author_type: 'assistant',
          parent_id: null,
          text: '',
          thinking: '',
          tool_calls: [{ call_id: 'c1', tool: 'bash', args }],
          status: 'streaming',
        },
      ],
    } as unknown as StreamSnapshot);
    expect(m.tools?.[0].args).toEqual(args);
  });
});

describe('a call knows when its result came back, empty or not (#267)', () => {
  it('from the live result, and not before it', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '' }];
    const [called] = applyEventToMsgs(msgs, { kind: 'tool.call', message_id: 'a1', call_id: 'c1', tool: 'bash', args: { command: 'touch a' } });
    expect(called.tools?.[0].hasResult).toBeUndefined();
    const [done] = applyEventToMsgs([called], { kind: 'tool.result', message_id: 'a1', call_id: 'c1', tool: 'bash', output: '', ok: true });
    expect(done.tools?.[0].hasResult).toBe(true);
  });

  it('from history, on a row older than `ok` whose command printed nothing', () => {
    const msgs = reconstructMessages([
      row({ id: 'a1', content: [{ kind: 'tool_call', call_id: 'c1', tool: 'bash', args: { command: 'touch a' } }] }),
      row({ id: 't1', authorType: 'tool', lamport: 2, content: [{ kind: 'tool_result', call_id: 'c1', output: '' }] }),
    ]);
    const tool = msgs.find((m) => m.id === 'a1')?.tools?.[0];
    expect(tool?.ok).toBeUndefined();
    expect(tool?.hasResult).toBe(true);
  });

  it('from history, not for a call whose result was never written', () => {
    const msgs = reconstructMessages([row({ id: 'a1', content: [{ kind: 'tool_call', call_id: 'c1', tool: 'bash', args: {} }] })]);
    expect(msgs[0]?.tools?.[0].hasResult).toBeUndefined();
  });

  it('from a snapshot: with an output, and not while the call waits', () => {
    const snap = (output?: string) =>
      ({
        messages: [
          {
            message_id: 'a1',
            author_type: 'assistant',
            parent_id: null,
            text: '',
            thinking: '',
            tool_calls: [{ call_id: 'c1', tool: 'bash', args: {}, ...(output === undefined ? {} : { output }) }],
            status: 'streaming',
          },
        ],
      }) as unknown as StreamSnapshot;
    expect(applySnapshotToMsgs([], snap(''))[0]?.tools?.[0].hasResult).toBe(true);
    expect(applySnapshotToMsgs([], snap())[0]?.tools?.[0].hasResult).toBeUndefined();
  });
});

describe('a full sandbox allocation reaches the card on every path (#254)', () => {
  const notice = { kind: 'sandbox_allocation' as const, reason: 'count' as const };
  const output = 'Could not start a sandbox: You have 1 sandbox running or starting, and your allocation allows 1.';
  const bashCall = { kind: 'tool_call' as const, call_id: 'c1', tool: 'bash', args: { command: 'ls' } };

  it('from the live result', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '', tools: [{ tool: 'bash', summary: 'ls', result: '', callId: 'c1' }] }];
    const [m] = applyEventToMsgs(msgs, { kind: 'tool.result', message_id: 'a1', call_id: 'c1', tool: 'bash', output, ok: false, notice });
    expect(m.tools?.[0].notice).toEqual(notice);
  });

  it('from history', () => {
    const msgs = reconstructMessages([
      row({ id: 'a1', content: [bashCall] }),
      row({ id: 't1', authorType: 'tool', lamport: 2, content: [{ kind: 'tool_result', call_id: 'c1', output, ok: false, notice }] }),
    ]);
    expect(msgs.find((m) => m.id === 'a1')?.tools?.[0].notice).toEqual(notice);
  });

  it('from a snapshot', () => {
    const [m] = applySnapshotToMsgs([], {
      messages: [
        {
          message_id: 'a1',
          author_type: 'assistant',
          parent_id: null,
          text: '',
          thinking: '',
          tool_calls: [{ call_id: 'c1', tool: 'bash', args: bashCall.args, output, ok: false, notice }],
          status: 'complete',
        },
      ],
    } as unknown as StreamSnapshot);
    expect(m.tools?.[0].notice).toEqual(notice);
  });

  it('and any other failure carries none', () => {
    const msgs: Message[] = [{ id: 'a1', role: 'assistant', text: '', tools: [{ tool: 'bash', summary: 'ls', result: '', callId: 'c1' }] }];
    const [m] = applyEventToMsgs(msgs, { kind: 'tool.result', message_id: 'a1', call_id: 'c1', tool: 'bash', output: 'exit 1', ok: false });
    expect(m.tools?.[0].notice).toBeUndefined();
  });
});

describe('a get_location call', () => {
  it('says what was asked, whatever reason the model gave', () => {
    expect(toolSummary('get_location', { reason: 'For the weather' })).toBe('Asked for the location');
    expect(toolSummary('get_location', {})).toBe('Asked for the location');
  });
});
