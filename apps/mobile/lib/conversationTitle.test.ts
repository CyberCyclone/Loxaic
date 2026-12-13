import { describe, expect, it } from 'vitest';
import { checkConversationTitle, MAX_CONVERSATION_TITLE_CHARS } from '@loxaic/types';
import { MAX_TITLE_CHARS, renameProblem, renameReady } from './conversationTitle';

/**
 * What the rename dialog will and will not submit. The rule itself is the
 * server's (`checkConversationTitle`); these pin the dialog's two additions —
 * stay quiet while the field is blank or unchanged, and refuse anything the
 * server would refuse before the request is made.
 */
describe('renameProblem', () => {
  it('says nothing while the field is blank or holds the name it already has', () => {
    expect(renameProblem('', 'Deploy postmortem')).toBeNull();
    expect(renameProblem('   ', 'Deploy postmortem')).toBeNull();
    expect(renameProblem('Deploy postmortem', 'Deploy postmortem')).toBeNull();
    // Trailing space alone is the same name: nothing to save, nothing wrong.
    expect(renameProblem('Deploy postmortem  ', 'Deploy postmortem')).toBeNull();
  });

  it('refuses, before asking, everything the server refuses', () => {
    expect(renameProblem('x'.repeat(MAX_CONVERSATION_TITLE_CHARS + 1), 'Old')).toMatch(/characters/);
    expect(renameProblem('two\u200Bwords', 'Old')).toMatch(/can't be shown/);
    expect(renameProblem('rev\u202Eersed', 'Old')).toMatch(/can't be shown/);
    expect(renameProblem('bell\u0007', 'Old')).toMatch(/can't be shown/);
  });

  it('accepts an ordinary rename, trimmed', () => {
    expect(renameProblem(' Weekly sync ', 'Old')).toBeNull();
    expect(checkConversationTitle(' Weekly sync ')).toEqual({ title: 'Weekly sync' });
  });

  it('keeps the joiners scripts and emoji need', () => {
    expect(checkConversationTitle('क़्‍ष')).toEqual({ title: 'क़्‍ष' });
    expect(checkConversationTitle('\u{1F468}‍\u{1F469}‍\u{1F467} family')).toEqual({
      title: '\u{1F468}‍\u{1F469}‍\u{1F467} family',
    });
  });

  it('holds the same cap the auto-title uses', () => {
    expect(MAX_TITLE_CHARS).toBe(MAX_CONVERSATION_TITLE_CHARS);
    const atCap = checkConversationTitle('x'.repeat(MAX_TITLE_CHARS));
    expect('title' in atCap && atCap.title).toHaveLength(MAX_TITLE_CHARS);
  });
});

describe('renameReady', () => {
  it('offers Save only for a changed, acceptable name', () => {
    expect(renameReady('', 'Old')).toBe(false);
    expect(renameReady('  ', 'Old')).toBe(false);
    expect(renameReady('Old', 'Old')).toBe(false);
    expect(renameReady('New', 'Old')).toBe(true);
    expect(renameReady(' New ', 'Old')).toBe(true);
    expect(renameReady('x'.repeat(MAX_TITLE_CHARS + 1), 'Old')).toBe(false);
    expect(renameReady('a\u200Bb', 'Old')).toBe(false);
  });
});
