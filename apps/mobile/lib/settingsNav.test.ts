import { describe, expect, it } from 'vitest';
import { currentEntry, isSettingsPage, SETTINGS_CLOSED, settingsNav, type SettingsNavState } from './settingsNav';

const menu: SettingsNavState = { open: true, stack: [] };

describe('the settings panel', () => {
  it('opens on its menu', () => {
    const s = settingsNav(SETTINGS_CLOSED, { type: 'open' });
    expect(s).toEqual(menu);
    expect(currentEntry(s)).toBeNull();
  });

  it('opens straight at a page, with the menu under it', () => {
    const s = settingsNav(SETTINGS_CLOSED, { type: 'open', entry: { page: 'sandbox' } });
    expect(currentEntry(s)).toEqual({ page: 'sandbox' });
    expect(settingsNav(s, { type: 'back' })).toEqual(menu);
  });

  it('starts over on opening, rather than resuming a page left before', () => {
    const deep = settingsNav(settingsNav(menu, { type: 'push', entry: { page: 'devices' } }), {
      type: 'push',
      entry: { page: 'hostModels', params: { device: 'd1' } },
    });
    expect(settingsNav(deep, { type: 'open' })).toEqual(menu);
  });

  it('replaces its content with a page, and keeps what the page is aimed at', () => {
    const s = settingsNav(menu, { type: 'push', entry: { page: 'devices' } });
    const t = settingsNav(s, { type: 'push', entry: { page: 'hostModels', params: { device: 'd1' } } });
    expect(currentEntry(t)).toEqual({ page: 'hostModels', params: { device: 'd1' } });
    expect(currentEntry(settingsNav(t, { type: 'back' }))).toEqual({ page: 'devices' });
  });

  it('goes back a page at a time, then to the menu, then closes', () => {
    let s = settingsNav(menu, { type: 'push', entry: { page: 'account' } });
    s = settingsNav(s, { type: 'back' });
    expect(s).toEqual(menu);
    expect(settingsNav(s, { type: 'back' })).toEqual(SETTINGS_CLOSED);
  });

  it('closes from anywhere', () => {
    const s = settingsNav(menu, { type: 'push', entry: { page: 'account' } });
    expect(settingsNav(s, { type: 'close' })).toEqual(SETTINGS_CLOSED);
  });

  it('ignores a push or back while closed', () => {
    expect(settingsNav(SETTINGS_CLOSED, { type: 'push', entry: { page: 'account' } })).toBe(SETTINGS_CLOSED);
    expect(settingsNav(SETTINGS_CLOSED, { type: 'back' })).toBe(SETTINGS_CLOSED);
    expect(currentEntry(SETTINGS_CLOSED)).toBeNull();
  });

  it('knows its own pages, and nothing else', () => {
    expect(isSettingsPage('hostModels')).toBe(true);
    expect(isSettingsPage('host-models')).toBe(false);
    expect(isSettingsPage(undefined)).toBe(false);
  });
});
