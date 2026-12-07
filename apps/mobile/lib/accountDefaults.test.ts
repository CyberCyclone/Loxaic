import { describe, expect, it } from 'vitest';
import { accountDefaultsFromPrefs } from './accountDefaults';

describe("the account's defaults for new conversations", () => {
  it('reads what was chosen', () => {
    expect(accountDefaultsFromPrefs({ planAcceptMode: 'auto', defaultThinkingLevel: 'High' })).toEqual({
      planAcceptMode: 'auto',
      defaultThinkingLevel: 'High',
      known: true,
    });
  });

  it('reads unchosen as manual and Medium, still kept by the server', () => {
    expect(accountDefaultsFromPrefs({ planAcceptMode: null, defaultThinkingLevel: null })).toEqual({
      planAcceptMode: 'manual',
      defaultThinkingLevel: 'Medium',
      known: true,
    });
  });

  it('marks an older server, which reports neither, as not keeping them', () => {
    expect(accountDefaultsFromPrefs({}).known).toBe(false);
  });
});
