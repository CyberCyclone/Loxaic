import { describe, expect, it } from 'vitest';
import { localSettingsToPush } from './localSettingsMigration';

const account = { name: 'casey', email: 'casey@example.test' };
const unchosen = { planAcceptMode: null, defaultThinkingLevel: null };

describe("a device's old settings, moving to the account", () => {
  it('pushes the defaults this device changed, where the account has none', () => {
    expect(
      localSettingsToPush({ local: { defaultMode: 'auto', defaultThinkingLevel: 'High' }, server: unchosen, account }).prefs,
    ).toEqual({ planAcceptMode: 'auto', defaultThinkingLevel: 'High' });
  });

  it('pushes nothing a device never changed: manual and Medium are what unchosen means', () => {
    expect(
      localSettingsToPush({ local: { name: '', defaultMode: 'manual', defaultThinkingLevel: 'Medium' }, server: unchosen, account }),
    ).toEqual({ prefs: {}, name: null });
  });

  it('never overwrites what the account already has', () => {
    expect(
      localSettingsToPush({
        local: { defaultMode: 'auto', defaultThinkingLevel: 'High' },
        server: { planAcceptMode: 'manual', defaultThinkingLevel: 'Low' },
        account,
      }).prefs,
    ).toEqual({});
  });

  it('maps planning to nothing: accepting a plan never runs it in planning', () => {
    expect(localSettingsToPush({ local: { defaultMode: 'planning' }, server: unchosen, account }).prefs).toEqual({});
  });

  it('says nothing to an older server, which does not know the fields', () => {
    expect(localSettingsToPush({ local: { defaultMode: 'auto', defaultThinkingLevel: 'High' }, server: {}, account }).prefs).toEqual({});
  });

  it('ignores a stored level that is not one', () => {
    expect(localSettingsToPush({ local: { defaultThinkingLevel: 'Max' }, server: unchosen, account }).prefs).toEqual({});
  });

  it("names the account only while it still has sign-up's name", () => {
    expect(localSettingsToPush({ local: { name: '  Casey G ' }, server: unchosen, account }).name).toBe('Casey G');
    expect(localSettingsToPush({ local: { name: 'Casey G' }, server: unchosen, account: { ...account, name: 'Chosen' } }).name).toBeNull();
    expect(localSettingsToPush({ local: { name: '   ' }, server: unchosen, account }).name).toBeNull();
    expect(localSettingsToPush({ local: { name: 'casey' }, server: unchosen, account }).name).toBeNull();
  });

  it('pushes nothing from a device with no old settings', () => {
    expect(localSettingsToPush({ local: null, server: unchosen, account })).toEqual({ prefs: {}, name: null });
  });
});
