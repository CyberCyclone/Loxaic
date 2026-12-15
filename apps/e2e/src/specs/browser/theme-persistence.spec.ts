/**
 * The theme choice survives the app's next start.
 *
 * The preference is a device setting: set to Light or Automatic, it has to be
 * what the app shows after a relaunch, not the dark default. On native the
 * storage cache fills after the first render (hydrateStorage, SessionProvider's
 * effect), so a read taken at mount missed the stored key and latched the
 * default — the exact bug this spec pins. Web and Electron reload the page;
 * the unit suite (lib/themePreference.test.ts) covers the native cold start.
 *
 * The applied theme is read from the document: the gluestack provider puts the
 * theme class on <html> (components/ui/gluestack-ui-provider/script.ts) and
 * sets its color-scheme, so a wrong theme is visible there without guessing at
 * colours.
 */
import { browser } from '@wdio/globals';
import { uniqueCreds } from '../../helpers/auth.ts';
import { shot } from '../../helpers/screenshot.ts';
import { isSelected, tap, waitForSelected } from '../../helpers/selectors.ts';
import { openSettings, signUp, waitForComposerReady } from '../../helpers/app.ts';

/** The theme class on <html>: 'light' or 'dark', never both. */
async function appliedTheme(): Promise<string> {
  return browser.execute(() => {
    const el = document.documentElement;
    return el.classList.contains('light') ? 'light' : el.classList.contains('dark') ? 'dark' : 'none';
  });
}

describe('the theme choice', () => {
  const creds = uniqueCreds();

  before(async () => {
    await signUp(creds);
  });

  after(async () => {
    // Leave the shared profile on the default: the next spec in the lane must
    // not inherit a light page.
    await openSettings();
    await tap('settings.theme.dark');
    await waitForSelected('settings.theme.dark');
  });

  it('applies Light and keeps it across a reload', async () => {
    await openSettings();
    await tap('settings.theme.light');
    await waitForSelected('settings.theme.light');
    // The provider applies the mode in a layout effect; the class is there the
    // moment the chip is selected, but wait for it rather than assume.
    await browser.waitUntil(async () => (await appliedTheme()) === 'light', {
      timeout: 5_000,
      timeoutMsg: 'the page did not apply the light theme',
    });
    await shot('theme-light');

    // A reload is the app's next start: the page reboots, storage is read
    // again, and the choice has to come back with it.
    await browser.refresh();
    await waitForComposerReady();
    await browser.waitUntil(async () => (await appliedTheme()) === 'light', {
      timeout: 10_000,
      timeoutMsg: 'the light theme did not survive the reload',
    });

    // And the settings chip still shows what is stored, not the default.
    await openSettings();
    expect(await isSelected('settings.theme.light')).toBe(true);
  });

  it('applies Dark and keeps it across a reload', async () => {
    await openSettings();
    await tap('settings.theme.dark');
    await waitForSelected('settings.theme.dark');
    await browser.waitUntil(async () => (await appliedTheme()) === 'dark', {
      timeout: 5_000,
      timeoutMsg: 'the page did not apply the dark theme',
    });

    await browser.refresh();
    await waitForComposerReady();
    await browser.waitUntil(async () => (await appliedTheme()) === 'dark', {
      timeout: 10_000,
      timeoutMsg: 'the dark theme did not survive the reload',
    });

    await openSettings();
    expect(await isSelected('settings.theme.dark')).toBe(true);
  });

  it('starts dark on a profile with no choice stored', async () => {
    // The default with nothing stored: dark is the app's default (global.css),
    // and a launch with no preference must not flash a different theme. The
    // session token stays in storage, so the reload lands in the app, not the
    // login screen.
    await browser.execute(() => {
      window.localStorage.removeItem('loxaic-theme');
    });
    await browser.refresh();
    await waitForComposerReady();
    await browser.waitUntil(async () => (await appliedTheme()) === 'dark', {
      timeout: 10_000,
      timeoutMsg: 'a profile with no stored choice did not start dark',
    });
  });
});
