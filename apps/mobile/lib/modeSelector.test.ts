import { describe, expect, it } from 'vitest';
import { followSelector, modeChangeNotice, ownStoredMode, type SelectorSource, chatModeOf, ModeReads, routineModeOf } from './modeSelector';

const at = (convId: string | null, runMode: SelectorSource['runMode'], storedMode: SelectorSource['storedMode']): SelectorSource => ({
  convId,
  runMode,
  storedMode,
});

describe('the mode selector follows the thread on screen (#311)', () => {
  it('opens a thread in its last mode, not Manual', () => {
    expect(followSelector('manual', null, at('A', null, 'auto'))).toBe('auto');
    expect(followSelector('manual', at('B', null, 'manual'), at('A', null, 'auto'))).toBe('auto');
  });

  it('opens a thread with a run going but no stored mode in the run’s mode', () => {
    expect(followSelector('manual', null, at('A', 'auto', null))).toBe('auto');
  });

  it('keeps a Planning pick made while a Manual run went on, on coming back', () => {
    expect(followSelector('auto', at('B', null, 'auto'), at('A', 'manual', 'planning'))).toBe('planning');
  });

  it('keeps the pick for a new thread, and for one with nothing recorded', () => {
    expect(followSelector('auto', at('A', null, 'manual'), at(null, null, null))).toBe('auto');
    expect(followSelector('auto', at('A', null, 'manual'), at('B', null, null))).toBe('auto');
  });

  it('follows the run when its mode changes: on a load, a reconnect, or a switch elsewhere', () => {
    // Heard for the first time once the snapshot lands.
    expect(followSelector('manual', at('A', null, null), at('A', 'auto', null))).toBe('auto');
    // Switched on another device.
    expect(followSelector('manual', at('A', 'manual', 'manual'), at('A', 'auto', 'manual'))).toBe('auto');
  });

  it('stays put when a resync says what it already knew', () => {
    expect(followSelector('planning', at('A', 'manual', 'planning'), at('A', 'manual', 'planning'))).toBe('planning');
  });

  it('stays put when the run ends', () => {
    expect(followSelector('planning', at('A', 'manual', 'planning'), at('A', null, 'planning'))).toBe('planning');
  });

  it('takes a last mode that arrives after the thread opened', () => {
    expect(followSelector('manual', at('A', null, null), at('A', null, 'auto'))).toBe('auto');
    // But never over a pick made here once one was known.
    expect(followSelector('planning', at('A', null, 'auto'), at('A', null, 'planning'))).toBe('planning');
  });
});

describe('a new last mode for the thread on screen', () => {
  it('is taken when the selector still shows the old one: a pick on another device', () => {
    expect(followSelector('auto', at('A', null, 'auto'), at('A', null, 'manual'))).toBe('manual');
    expect(followSelector('manual', at('A', 'manual', 'manual'), at('A', 'manual', 'planning'))).toBe('planning');
  });

  it('is not taken over a pick made here since', () => {
    expect(followSelector('planning', at('A', null, 'auto'), at('A', null, 'manual'))).toBe('planning');
  });
});

describe('whose last mode a selector follows', () => {
  it('follows the owner’s own, and a thread created here', () => {
    expect(ownStoredMode({ role: 'owner', permissionMode: 'auto' })).toBe('auto');
    expect(ownStoredMode({ permissionMode: 'planning' })).toBe('planning');
  });

  it('never follows it for an editor or a viewer, whose next message would go out in the owner’s mode', () => {
    expect(ownStoredMode({ role: 'editor', permissionMode: 'auto' })).toBeNull();
    expect(ownStoredMode({ role: 'viewer', permissionMode: 'auto' })).toBeNull();
  });

  it('is nothing for an unknown thread or one with none stored', () => {
    expect(ownStoredMode(undefined)).toBeNull();
    expect(ownStoredMode({ role: 'owner', permissionMode: null })).toBeNull();
  });
});

describe('what a pick says when it does not reach the run', () => {
  it('says nothing when the run switches, or none is going', () => {
    expect(modeChangeNotice('manual', 'auto')).toBeNull();
    expect(modeChangeNotice('auto', 'manual')).toBeNull();
    expect(modeChangeNotice(null, 'planning')).toBeNull();
    expect(modeChangeNotice('planning', 'planning')).toBeNull();
  });

  it('says Planning, in or out, waits for the next message', () => {
    expect(modeChangeNotice('manual', 'planning')).toBe('Planning starts with your next message. This run stays in Manual.');
    expect(modeChangeNotice('planning', 'auto')).toBe('Auto starts with your next message. This run stays in Planning.');
  });
});

describe('chatModeOf', () => {
  it('is a chat’s Manual or Auto, and nothing for Planning or none', () => {
    expect(chatModeOf('manual')).toBe('manual');
    expect(chatModeOf('auto')).toBe('auto');
    expect(chatModeOf('planning')).toBeNull();
    expect(chatModeOf(null)).toBeNull();
    expect(chatModeOf(undefined)).toBeNull();
  });

  it('follows a chat’s stored mode on opening it, and keeps the pick for a new chat', () => {
    // A new chat (no id) keeps what the switch says: Auto to begin with.
    expect(followSelector('auto', null, { convId: null, runMode: null, storedMode: null })).toBe('auto');
    expect(followSelector<'manual' | 'auto'>('auto', null, { convId: 'c1', runMode: null, storedMode: 'manual' })).toBe('manual');
  });
});

describe('a chat that exists with no mode of this person’s', () => {
  type Chat = SelectorSource<'manual' | 'auto'>;
  const chat = (convId: string | null, runMode: Chat['runMode'], storedMode: Chat['storedMode'], fallback?: 'manual'): Chat => ({ convId, runMode, storedMode, fallback });

  it('opens in Manual, as it ran before chats had a switch', () => {
    expect(followSelector<'manual' | 'auto'>('auto', chat(null, null, null), chat('old', null, null, 'manual'))).toBe('manual');
  });

  it('still opens in its stored mode, else its run’s, before the fallback', () => {
    expect(followSelector<'manual' | 'auto'>('manual', null, chat('c1', null, 'auto', 'manual'))).toBe('auto');
    expect(followSelector<'manual' | 'auto'>('manual', null, chat('c1', 'auto', null, 'manual'))).toBe('auto');
  });

  it('takes the stored mode when it is read after opening', () => {
    const opened = chat('c1', null, null, 'manual');
    const selector = followSelector<'manual' | 'auto'>('auto', null, opened);
    expect(selector).toBe('manual');
    expect(followSelector(selector, opened, chat('c1', null, 'auto', 'manual'))).toBe('auto');
  });

  it('leaves a chat not yet sent on the switch’s Auto', () => {
    expect(followSelector<'manual' | 'auto'>('auto', chat('old', null, null, 'manual'), chat(null, null, null))).toBe('auto');
    expect(followSelector<'manual' | 'auto'>('auto', null, chat('c-local', null, null))).toBe('auto');
  });
});

describe('ModeReads', () => {
  it('lets a read with no pick since apply', () => {
    const reads = new ModeReads();
    const token = reads.start('c1');
    expect(reads.fresh('c1', token)).toBe(true);
  });

  it('drops a read that a pick on its thread overtook', () => {
    const reads = new ModeReads();
    const token = reads.start('c1');
    reads.moved('c1');
    expect(reads.fresh('c1', token)).toBe(false);
    // A read started after the pick is news again.
    expect(reads.fresh('c1', reads.start('c1'))).toBe(true);
  });

  it('keeps a read of one thread when another is picked', () => {
    const reads = new ModeReads();
    const token = reads.start('c1');
    reads.moved('c2');
    expect(reads.fresh('c1', token)).toBe(true);
  });

  it('tells a list read which rows were picked while it was out', () => {
    const reads = new ModeReads();
    reads.moved('c1');
    const fresh = reads.startAll();
    reads.moved('c2');
    expect(fresh('c1')).toBe(true);
    expect(fresh('c2')).toBe(false);
    expect(fresh('c3')).toBe(true);
  });
});

describe('routineModeOf', () => {
  it('is Auto for a new routine', () => {
    expect(routineModeOf(null)).toBe('auto');
    expect(routineModeOf(undefined)).toBe('auto');
  });

  it('is the routine’s own mode', () => {
    expect(routineModeOf({ permissionMode: 'manual' })).toBe('manual');
    expect(routineModeOf({ permissionMode: 'auto' })).toBe('auto');
  });

  it('is Manual for a routine from a server with no mode, which runs it in Manual', () => {
    expect(routineModeOf({})).toBe('manual');
    expect(routineModeOf({ permissionMode: null })).toBe('manual');
  });
});
