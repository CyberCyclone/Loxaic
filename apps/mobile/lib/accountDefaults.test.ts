import { describe, expect, it } from 'vitest';
import { accountDefaultsFromDevice, accountDefaultsFromPrefs } from './accountDefaults';

describe("the account's defaults for new conversations", () => {
  it('reads what was chosen', () => {
    expect(accountDefaultsFromPrefs({ planAcceptMode: 'auto', defaultThinkingLevel: 'High' })).toEqual({
      planAcceptMode: 'auto',
      defaultThinkingLevel: 'High',
      source: 'account',
    });
  });

  it('reads unchosen as manual and Medium, still kept by the server', () => {
    expect(accountDefaultsFromPrefs({ planAcceptMode: null, defaultThinkingLevel: null })).toEqual({
      planAcceptMode: 'manual',
      defaultThinkingLevel: 'Medium',
      source: 'account',
    });
  });

  it('marks an older server, which reports neither, as not keeping them', () => {
    expect(accountDefaultsFromPrefs({}).source).toBe('device');
  });
});

describe("this device's own defaults, against a server too old to keep them", () => {
  it('uses what the device chose', () => {
    expect(accountDefaultsFromDevice({ defaultMode: 'auto', defaultThinkingLevel: 'High' })).toEqual({
      planAcceptMode: 'auto',
      defaultThinkingLevel: 'High',
      source: 'device',
    });
  });

  it('reads planning, a bad level or nothing as the unchosen ones', () => {
    expect(accountDefaultsFromDevice({ defaultMode: 'planning', defaultThinkingLevel: 'Extreme' })).toEqual({
      planAcceptMode: 'manual',
      defaultThinkingLevel: 'Medium',
      source: 'device',
    });
    expect(accountDefaultsFromDevice({}).planAcceptMode).toBe('manual');
  });
});
