import { describe, expect, it } from 'vitest';
import { openingOnLoad } from './chatOpening';

describe('openingOnLoad', () => {
  it('opens the newest when nothing is open', () => {
    expect(openingOnLoad({ activeId: null, fresh: false, listIds: ['a', 'b'] })).toBe('a');
  });

  it('leaves a new chat the user asked for alone', () => {
    expect(openingOnLoad({ activeId: null, fresh: true, listIds: ['a', 'b'] })).toBeNull();
  });

  it('never replaces the conversation on screen', () => {
    expect(openingOnLoad({ activeId: 'b', fresh: false, listIds: ['a', 'b'] })).toBeNull();
  });

  it('opens the wanted conversation when it is listed', () => {
    expect(openingOnLoad({ activeId: null, fresh: false, listIds: ['a', 'b'], wanted: 'b' })).toBe('b');
  });

  it('falls back to the newest when the wanted one is not listed', () => {
    expect(openingOnLoad({ activeId: null, fresh: false, listIds: ['a', 'b'], wanted: 'gone' })).toBe('a');
  });

  it('opens nothing from an empty list', () => {
    expect(openingOnLoad({ activeId: null, fresh: false, listIds: [] })).toBeNull();
  });
});
