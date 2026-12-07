import { describe, expect, it } from 'vitest';
import { SETTINGS_PAGES } from './settingsNav';
import { hostDisplayName, PAGE_SCOPE, PAGE_TITLE, scopeLabel, SETTINGS_SCOPES, settingsRows, type SettingsRow } from './settingsScopes';

const base = { isAdmin: false, isDesktop: false, desktopMode: null, runModelsAvailable: false, images: { shared: false, personal: false } } as const;

function pages(rows: SettingsRow[]): string[] {
  return rows.flatMap((r) => (r.kind === 'page' ? [r.page] : []));
}
function kinds(rows: SettingsRow[]): string[] {
  return rows.map((r) => (r.kind === 'page' ? r.page : r.kind));
}

describe('the settings menu', () => {
  it('lists the scopes account, host, then device', () => {
    expect(SETTINGS_SCOPES).toEqual(['account', 'host', 'device']);
  });

  it('files every page under the scope that stores it', () => {
    for (const p of SETTINGS_PAGES) {
      expect(PAGE_SCOPE[p], p).toBeDefined();
      expect(PAGE_TITLE[p], p).toBeTruthy();
    }
    // The ones easiest to put in the wrong place.
    expect(PAGE_SCOPE.sandbox).toBe('host');
    expect(PAGE_SCOPE.sandboxes).toBe('account');
    expect(PAGE_SCOPE.devices).toBe('account');
    expect(PAGE_SCOPE.allDevices).toBe('host');
    // Moved off the device: the same on every device you sign in on.
    expect(PAGE_SCOPE.defaults).toBe('account');
  });

  it('puts every row a page opens under that page’s own scope', () => {
    const rows = settingsRows({ ...base, isAdmin: true, desktopMode: 'host', runModelsAvailable: true, images: { shared: true, personal: true } });
    for (const scope of SETTINGS_SCOPES) {
      for (const p of pages(rows[scope])) expect(PAGE_SCOPE[p as keyof typeof PAGE_SCOPE], p).toBe(scope);
    }
  });

  it('shows an admin every host setting, and someone else only what the host allows', () => {
    const admin = settingsRows({ ...base, isAdmin: true });
    expect(kinds(admin.host)).toEqual(['providers', 'hostModels', 'server', 'sandbox', 'allDevices']);
    const member = settingsRows(base);
    expect(kinds(member.host)).toEqual(['hostSummary', 'sandbox']);
  });

  it('gives a member the same account rows as an admin', () => {
    expect(settingsRows(base).account).toEqual(settingsRows({ ...base, isAdmin: true }).account);
  });

  it('offers the image screens the host’s policy allows', () => {
    const rows = settingsRows({ ...base, isAdmin: true, images: { shared: true, personal: true } });
    expect(pages(rows.host)).toContain('containerImages');
    expect(pages(rows.account)).toContain('myImages');
    expect(pages(settingsRows({ ...base, isAdmin: true }).account)).not.toContain('myImages');
  });

  it('files a desktop’s own server under the host, for whoever sits at that desktop', () => {
    for (const mode of ['solo', 'host'] as const) {
      expect(kinds(settingsRows({ ...base, isDesktop: true, isAdmin: true, desktopMode: mode }).host)).toContain('thisServer');
      // A member, or an account not known because the server will not start:
      // the machine's own server config is how that gets repaired.
      expect(kinds(settingsRows({ ...base, isDesktop: true, desktopMode: mode }).host)).toContain('thisServer');
    }
    expect(kinds(settingsRows({ ...base, isDesktop: true, isAdmin: true, desktopMode: 'client' }).host)).not.toContain('thisServer');
    expect(kinds(settingsRows({ ...base, isAdmin: true }).host)).not.toContain('thisServer');
  });

  it('files a desktop’s connection, its models and leaving under this device', () => {
    const client = kinds(settingsRows({ ...base, isDesktop: true, desktopMode: 'client', runModelsAvailable: true }).device);
    expect(client).toEqual(['appearance', 'serverAddress', 'connection', 'newAgentsHere', 'runModels', 'updates', 'changelog', 'detach']);
    const web = kinds(settingsRows(base).device);
    expect(web).toEqual(['appearance', 'serverAddress', 'updates', 'changelog']);
  });

  it('offers leaving the host on the desktop before its mode is known', () => {
    expect(kinds(settingsRows({ ...base, isDesktop: true, desktopMode: null }).device)).toContain('detach');
  });
});

describe('the host’s name', () => {
  it('prefers the most specific name known', () => {
    expect(hostDisplayName({ desktopHostName: 'Den', clusterSelfName: 'node-1', clusterName: 'Home', endpoint: 'https://x.example' })).toBe('Den');
    expect(hostDisplayName({ clusterSelfName: 'node-1', clusterName: 'Home' })).toBe('node-1');
    expect(hostDisplayName({ clusterSelfName: '  ', clusterName: 'Home' })).toBe('Home');
  });

  it('falls back to the address, then to nothing', () => {
    expect(hostDisplayName({ endpoint: 'https://box.tail1234.ts.net:4000' })).toBe('box.tail1234.ts.net');
    expect(hostDisplayName({ endpoint: 'not a url' })).toBeNull();
    expect(hostDisplayName({})).toBeNull();
  });

  it('names the host in a host page’s scope label only', () => {
    expect(scopeLabel('host', 'Den')).toBe('Host server · Den');
    expect(scopeLabel('host', null)).toBe('Host server');
    expect(scopeLabel('account', 'Den')).toBe('Your account');
    expect(scopeLabel('device', 'Den')).toBe('This device');
  });
});
