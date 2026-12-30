/**
 * An app nobody has chosen a theme in follows the phone's light or dark setting.
 *
 * The phone picks the launch splash by that setting before any of the app's
 * code runs, so the first screen has to come up in the same one: with the app
 * always dark, a phone in light went from a white splash to a dark screen. The
 * splash itself is over before a screenshot can be relied on to catch it; which
 * image and colour each setting gets is pinned by apps/mobile/lib/appIcon.test.ts.
 */
import { browser } from '@wdio/globals';
import { relaunchApp } from '../../helpers/app.ts';
import { shot } from '../../helpers/screenshot.ts';
import { screenTone, setSystemTheme, type Tone } from '../../helpers/theme.ts';

async function waitForTone(tone: Tone, why: string): Promise<void> {
  await browser.waitUntil(async () => (await screenTone()) === tone, { timeout: 30_000, interval: 500, timeoutMsg: why });
}

describe('the theme on a phone where none was chosen', () => {
  after(async () => {
    await setSystemTheme('light');
  });

  for (const tone of ['dark', 'light'] as const) {
    it(`starts ${tone} on a phone set to ${tone}`, async () => {
      await setSystemTheme(tone);
      await relaunchApp();
      await waitForTone(tone, `the app did not start ${tone} on a phone set to ${tone}`);
      // Past the splash, which is the same tone: the app's own first screen.
      await browser.pause(3_000);
      expect(await screenTone()).toBe(tone);
      await shot(`theme-system-${tone}`);
    });
  }

  it('follows the phone while the app is open', async () => {
    await setSystemTheme('dark');
    await waitForTone('dark', 'the open app did not follow the phone to dark');
    await setSystemTheme('light');
    await waitForTone('light', 'the open app did not follow the phone back to light');
  });
});
