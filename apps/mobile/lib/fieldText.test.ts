import { describe, expect, it } from 'vitest';
import { edited, fieldText, received, settled } from './fieldText';

describe('fieldText', () => {
  it('keeps what was typed while the app still holds the old text', () => {
    const typed = edited(fieldText('hello'), 'hexllo');
    // The commit an overlay adds: rendered again, with the previous value.
    expect(received(typed, 'hello').shown).toBe('hexllo');
  });

  it('takes an edit coming back as nothing new', () => {
    const back = received(edited(fieldText('hello'), 'hexllo'), 'hexllo');
    expect(back).toEqual({ shown: 'hexllo', value: 'hexllo', pending: [] });
  });

  it('does not go back to an earlier edit that arrives after a later one was typed', () => {
    const typed = edited(edited(fieldText(''), 'a'), 'ab');
    const first = received(typed, 'a');
    expect(first).toEqual({ shown: 'ab', value: 'a', pending: ['ab'] });
    expect(received(first, 'ab')).toEqual({ shown: 'ab', value: 'ab', pending: [] });
  });

  it('takes several edits stored at once', () => {
    const typed = edited(edited(edited(fieldText(''), 'a'), 'ab'), 'abc');
    expect(received(typed, 'abc')).toEqual({ shown: 'abc', value: 'abc', pending: [] });
  });

  it('follows a letter typed and deleted before either came back', () => {
    let s = edited(edited(edited(fieldText('x'), 'xa'), 'xab'), 'xa');
    s = received(s, 'xa');
    s = received(s, 'xab');
    expect(s.shown).toBe('xa');
    s = received(s, 'xa');
    expect(s).toEqual({ shown: 'xa', value: 'xa', pending: [] });
  });

  it('takes text the app put there: a clear, a form opened on another row, an inserted command', () => {
    const typed = received(edited(fieldText(''), 'hi'), 'hi');
    expect(received(typed, '')).toEqual(fieldText(''));
    expect(received(typed, '/compact ')).toEqual(fieldText('/compact '));
  });

  it('takes the app’s text over edits still on their way', () => {
    const typed = edited(edited(fieldText(''), 'a'), 'ab');
    expect(received(typed, 'something else')).toEqual(fieldText('something else'));
  });

  it('takes a filtered version of an edit', () => {
    expect(received(edited(fieldText('12'), '12a3'), '123')).toEqual(fieldText('123'));
  });

  it('undoes an edit the app refused, once it has had time to answer', () => {
    // No new value ever comes: '12' stays '12'.
    const refused = received(edited(fieldText('12'), '12x'), '12');
    expect(refused.shown).toBe('12x');
    expect(settled(refused)).toEqual(fieldText('12'));
  });

  it('clears after a send that emptied the text before the last edit came back', () => {
    // '' to '' is no change to see, so only settling can tell.
    expect(settled(received(edited(fieldText(''), 'hi'), ''))).toEqual(fieldText(''));
  });

  it('leaves a field with nothing on its way alone', () => {
    const state = received(edited(fieldText(''), 'hi'), 'hi');
    expect(settled(state)).toBe(state);
    expect(received(state, 'hi')).toBe(state);
  });
});
