import { describe, expect, it } from 'vitest';
import { legacySettingsStep, localSettingsToPush } from './localSettingsMigration';

const unchosen = { planAcceptMode: null, defaultThinkingLevel: null };

describe("a device's old settings, moving to the account", () => {
  it('pushes the defaults this device changed, where the account has none', () => {
    expect(localSettingsToPush({ local: { defaultMode: 'auto', defaultThinkingLevel: 'High' }, server: unchosen })).toEqual({
      planAcceptMode: 'auto',
      defaultThinkingLevel: 'High',
    });
  });

  it('pushes nothing a device never changed: manual and Medium are what unchosen means', () => {
    expect(localSettingsToPush({ local: { defaultMode: 'manual', defaultThinkingLevel: 'Medium' }, server: unchosen })).toEqual({});
  });

  it('never overwrites what the account already has', () => {
    expect(
      localSettingsToPush({
        local: { defaultMode: 'auto', defaultThinkingLevel: 'High' },
        server: { planAcceptMode: 'manual', defaultThinkingLevel: 'Low' },
      }),
    ).toEqual({});
  });

  it('maps planning to nothing: accepting a plan never runs it in planning', () => {
    expect(localSettingsToPush({ local: { defaultMode: 'planning' }, server: unchosen })).toEqual({});
  });

  it('says nothing to an older server, which does not know the fields', () => {
    expect(localSettingsToPush({ local: { defaultMode: 'auto', defaultThinkingLevel: 'High' }, server: {} })).toEqual({});
  });

  it('ignores a stored level that is not one', () => {
    expect(localSettingsToPush({ local: { defaultThinkingLevel: 'Extreme' }, server: unchosen })).toEqual({});
  });

  it("never moves the device's display name onto the account", () => {
    expect(localSettingsToPush({ local: { name: 'Casey G' }, server: unchosen })).toEqual({});
  });

  it('pushes nothing from a device with no old settings', () => {
    expect(localSettingsToPush({ local: null, server: unchosen })).toEqual({});
  });
});

describe("what happens to a device's old settings", () => {
  it('stays on the device against a server too old to keep them', () => {
    expect(legacySettingsStep({ local: { defaultMode: 'auto' }, server: {} })).toEqual({ kind: 'keep' });
    expect(legacySettingsStep({ local: { defaultMode: 'auto' }, server: { planAcceptMode: null } })).toEqual({ kind: 'keep' });
  });

  it('moves to the account once the server keeps them, even with nothing to push', () => {
    expect(legacySettingsStep({ local: { defaultMode: 'auto' }, server: unchosen })).toEqual({
      kind: 'move',
      push: { planAcceptMode: 'auto' },
    });
    expect(legacySettingsStep({ local: {}, server: unchosen })).toEqual({ kind: 'move', push: {} });
  });
});
