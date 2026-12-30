/**
 * The theme choice survives the app's next start.
 *
 * The preference is a device setting: set to Light or Automatic, it has to be
 * what the app shows after a relaunch, not the default (the system's).
 *
 * What this spec actually pins is the web/Electron reload path: the choice is
 * written to localStorage and must be the theme on the next page load. It
 * cannot go red with the original bug reverted — web reads localStorage
 * synchronously and always saw the stored value. The native bug (the cache
 * filling after first render, so the mount-time read latched the default) is
 * pinned by the unit suite (lib/themePreference.test.ts, which models the
 * cold start and the mid-hydration race); no native e2e relaunch case exists
 * yet — native relaunch is listed as not verified on the PR.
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
import { setSystemTheme } from '../../helpers/theme.ts';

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
    // Leave the shared profile on the default.
    await openSettings();
    await tap('settings.theme.system');
    await waitForSelected('settings.theme.system');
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

  it('follows the system on a profile with no choice stored', async () => {
    await browser.execute(() => {
      window.localStorage.removeItem('loxaic-theme');
    });
    for (const system of ['light', 'dark'] as const) {
      // The session token stays in storage, so the reload lands in the app.
      await setSystemTheme(system);
      await browser.refresh();
      await waitForComposerReady();
      await browser.waitUntil(async () => (await appliedTheme()) === system, {
        timeout: 10_000,
        timeoutMsg: `with the system set to ${system} the app did not start ${system}`,
      });
    }
    // And a change while the app is open.
    await setSystemTheme('light');
    await browser.waitUntil(async () => (await appliedTheme()) === 'light', {
      timeout: 5_000,
      timeoutMsg: 'the app did not follow the system to light',
    });
    await openSettings();
    expect(await isSelected('settings.theme.system')).toBe(true);
  });

  it('takes up the system theme the moment Automatic is chosen', async () => {
    await setSystemTheme('light');
    await openSettings();
    await tap('settings.theme.dark');
    await browser.waitUntil(async () => (await appliedTheme()) === 'dark', { timeout: 5_000 });
    await tap('settings.theme.system');
    await browser.waitUntil(async () => (await appliedTheme()) === 'light', {
      timeout: 5_000,
      timeoutMsg: 'choosing the system theme left the page dark',
    });
  });
});
