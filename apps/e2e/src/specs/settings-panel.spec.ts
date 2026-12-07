/**
 * Settings is one large panel over the app, grouped by whose setting each one
 * is: Your account, the Host server (an admin's), and This device. A row opens
 * its page inside the panel, in place of the menu, with Back to return — the
 * app underneath never navigates.
 *
 * Driven on every platform; Escape and the address bar only where they exist
 * (web and Electron), Android's back button only on Android.
 */
import { browser } from '@wdio/globals';
import { BASE_URL } from '../../scripts/standup.ts';
import { provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  byTestId,
  isVisible,
  platform,
  scrollTo,
  tap,
  waitForAbsent,
  waitForFreshText,
  waitForVisible,
} from '../helpers/selectors.ts';
import { closeSettingsPanel, openSettings, signIn, signOut } from '../helpers/app.ts';

const desktop = (): boolean => platform() === 'web' || platform() === 'electron';

/** Where an element's top edge is on screen. */
async function topOf(id: string): Promise<number> {
  return (await byTestId(id).getLocation()).y;
}

/** The server's own name for itself, as the menu should show it. */
async function clusterName(): Promise<string> {
  const res = await fetch(`${BASE_URL}/v1/cluster`);
  const body = (await res.json()) as { cluster: { name: string }; hosts: { name: string; self: boolean }[] };
  return body.hosts.find((h) => h.self)?.name ?? body.cluster.name;
}

describe('the settings panel', () => {
  const member = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionUser(member);
    await signIn(await provisionAdmin());
  });

  afterEach(async () => {
    await closeSettingsPanel().catch(() => undefined);
  });

  it('covers most of a wide window, and all of a phone', async () => {
    await openSettings();
    const panel = await byTestId('settings.panel').getSize();
    const window = await browser.getWindowSize();
    expect(panel.width / window.width).toBeGreaterThan(desktop() ? 0.8 : 0.98);
    expect(panel.height / window.height).toBeGreaterThan(desktop() ? 0.8 : 0.9);
    await shot('settings-panel-menu');
  });

  it("groups an admin's settings under Your account, Host server and This device, in that order", async () => {
    await openSettings();
    await waitForVisible('settings.section.account');
    // In order down the menu, each a heading the person can read.
    await scrollTo('settings.section.device');
    const account = await topOf('settings.section.account');
    const host = await topOf('settings.section.host');
    const device = await topOf('settings.section.device');
    expect(account).toBeLessThan(host);
    expect(host).toBeLessThan(device);
    await waitForFreshText('settings.section.host.name', await clusterName());
    await waitForFreshText('settings.section.host.subtitle', 'Applies to everyone');
    // The rows only an admin has.
    for (const row of ['settings.nav.providers', 'settings.nav.localModels', 'settings.nav.server', 'settings.nav.allDevices']) {
      expect(await byTestId(row).isExisting()).toBe(true);
    }
    await shot('settings-panel-sections-admin');
  });

  it('opens a page inside the panel, says whose it is, and Back returns to the menu', async () => {
    const before = desktop() ? await browser.getUrl() : null;
    await openSettings();
    await scrollTo('settings.nav.sandbox');
    await tap('settings.nav.sandbox');
    await waitForVisible('settings.page.sandbox');
    // The panel's content was replaced, not the app's screen.
    expect(await isVisible('settings.section.account')).toBe(false);
    expect(await isVisible('settings.panel')).toBe(true);
    if (before !== null) expect(await browser.getUrl()).toBe(before);
    await waitForFreshText('settings.header.title', 'Server sandbox');
    await waitForFreshText('settings.header.scope', 'Host server');
    await shot('settings-panel-page');

    await tap('settings.back');
    await waitForAbsent('settings.page.sandbox');
    await waitForVisible('settings.section.account');
    expect(await isVisible('settings.panel')).toBe(true);
  });

  it("files a page under its own scope: an account page says it's yours", async () => {
    await openSettings();
    await scrollTo('settings.nav.sandboxes');
    await tap('settings.nav.sandboxes');
    await waitForVisible('settings.page.sandboxes');
    await waitForFreshText('settings.header.scope', 'Your account');
  });

  it("opens a page's own dialog over the panel, and gives the page back", async () => {
    await openSettings();
    await scrollTo('settings.nav.mcp');
    await tap('settings.nav.mcp');
    await waitForVisible('settings.page.mcp');
    await tap('mcp.addServer');
    await waitForVisible('mcp.serverModal.dialog');
    await shot('settings-panel-dialog-over-page');
    if (desktop()) {
      // One Escape is one level: the dialog, not the page under it.
      await browser.keys('Escape');
    } else {
      await tap('mcp.serverModal.cancel');
    }
    await waitForAbsent('mcp.serverModal.dialog');
    expect(await isVisible('settings.page.mcp')).toBe(true);
  });

  it('goes back a level at a time with Escape or the back button, then closes', async function () {
    if (platform() === 'ios') this.skip(); // No back key: the header's Back covers it.
    await openSettings();
    await scrollTo('settings.nav.account');
    await tap('settings.nav.account');
    await waitForVisible('settings.page.account');
    const back = async () => {
      if (desktop()) await browser.keys('Escape');
      else await browser.back();
    };
    await back();
    await waitForAbsent('settings.page.account');
    await waitForVisible('settings.section.account');
    await back();
    await waitForAbsent('settings.panel');
  });

  it('opens at the page an old settings address names', async function () {
    if (!desktop()) this.skip(); // Only web and Electron have an address to type.
    await browser.url(platform() === 'electron' ? 'app://-/sandbox' : `${BASE_URL}/sandbox`);
    await waitForVisible('settings.page.sandbox');
    await tap('settings.back');
    await waitForVisible('settings.section.account');
  });

  it("shows someone who isn't an admin what the host allows, and nothing they could change", async () => {
    await signOut();
    await signIn(member);
    try {
      await openSettings();
      await scrollTo('settings.host.summary');
      await waitForFreshText('settings.section.host.subtitle', 'Set by an administrator');
      for (const row of ['settings.nav.providers', 'settings.nav.localModels', 'settings.nav.server', 'settings.nav.allDevices']) {
        expect(await byTestId(row).isExisting()).toBe(false);
      }
      // The sandbox page stays, read-only: where their agents run.
      expect(await byTestId('settings.nav.sandbox').isExisting()).toBe(true);
      await shot('settings-panel-sections-member');
    } finally {
      await closeSettingsPanel().catch(() => undefined);
      await signOut();
      await signIn(await provisionAdmin());
    }
  });
});
