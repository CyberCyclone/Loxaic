import { describe, expect, it } from 'vitest';
import { PICK_LIMIT, pickList } from './pickList';

const text = (s: string) => s;
const branches = (n: number) => Array.from({ length: n }, (_, i) => `feature/${String(i + 1).padStart(3, '0')}`);

describe('pickList', () => {
  it('shows a few, and says how many more there are', () => {
    const list = pickList(['main', ...branches(99)], '', { text });
    expect(list.shown).toHaveLength(PICK_LIMIT);
    expect(list.matching).toBe(100);
    expect(list.note).toBe(`Showing ${String(PICK_LIMIT)} of 100. Type to narrow.`);
  });

  it('says nothing when everything fits, and nothing about an empty list', () => {
    expect(pickList(['main', 'dev'], '', { text }).note).toBeNull();
    expect(pickList([], '', { text })).toEqual({ shown: [], matching: 0, note: null });
  });

  it('keeps the given order with no query, pinned ones first', () => {
    const list = pickList(['b', 'a', 'main', 'c'], '', { text, pinned: (s) => s === 'main' });
    expect(list.shown).toEqual(['main', 'b', 'a', 'c']);
  });

  it('narrows by what is typed, case ignored, and counts what matches', () => {
    const list = pickList(['main', ...branches(30)], 'FEATURE/02', { text });
    expect(list.shown).toEqual(branches(30).slice(19, 19 + PICK_LIMIT));
    expect(list.matching).toBe(10);
    expect(list.note).toBe(`Showing ${String(PICK_LIMIT)} of 10. Type to narrow.`);
  });

  it('puts an exact name before one starting with it before one containing it', () => {
    const list = pickList(['my-api-client', 'api-gateway', 'acme/api', 'api'], 'api', { text });
    expect(list.shown).toEqual(['acme/api', 'api', 'api-gateway', 'my-api-client']);
  });

  it('matches a repository by its own name, after the owner', () => {
    const list = pickList(['octo/tools', 'someone/loxaic-docs', 'CyberCyclone/Loxaic'], 'loxaic', { text });
    expect(list.shown).toEqual(['CyberCyclone/Loxaic', 'someone/loxaic-docs']);
  });

  it('breaks ties with pinned first', () => {
    const list = pickList(['octo/app-a', 'octo/app-b'], 'app', { text, pinned: (s) => s === 'octo/app-b' });
    expect(list.shown).toEqual(['octo/app-b', 'octo/app-a']);
  });

  it('says so when nothing matches', () => {
    expect(pickList(['main'], 'zzz', { text })).toEqual({ shown: [], matching: 0, note: 'No matches.' });
  });

  it('ignores spaces around the query', () => {
    expect(pickList(['main', 'dev'], '  dev ', { text }).shown).toEqual(['dev']);
  });
});
