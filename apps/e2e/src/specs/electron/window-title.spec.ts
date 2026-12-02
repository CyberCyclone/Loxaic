/**
 * The desktop window is named after the app it belongs to.
 *
 * The web build's <title> is "Loxaic" in every build, and Electron takes a
 * page's title for its window unless main.js stops it (window-title.js). Left
 * to it, Loxaic Beta was called "Loxaic" in the taskbar and the window
 * switcher, beside the stable app of the same name.
 *
 * Follows LOXAIC_VARIANT, as wdio.electron.ts does to pick the build.
 */
import { browser } from '@wdio/globals';
import { waitForVisible } from '../../helpers/selectors.ts';

const expected = process.env.LOXAIC_VARIANT === 'beta' ? 'Loxaic Beta' : 'Loxaic';

/** Every open window's title, as the main process has it, in no set order. */
async function windowTitles(): Promise<string[]> {
  return browser.electron.execute((electron) => electron.BrowserWindow.getAllWindows().map((w) => w.getTitle()));
}

describe('the desktop window title', () => {
  it("is the app's name, not its page's title", async () => {
    // Only the beta lane can fail this one: on the stable lane the page's own
    // <title> is also "Loxaic". The next test fails on both without the fix.
    await waitForVisible('login.submit', 60_000);
    expect(await browser.getTitle()).toBe('Loxaic');
    const titles = await windowTitles();
    expect(titles.length).toBeGreaterThan(0);
    expect(titles).toEqual(titles.map(() => expected));
  });

  it("stays the app's name when the page changes its title", async () => {
    try {
      await browser.execute(() => { document.title = 'Something else'; });
      await browser.waitUntil(async () => (await browser.getTitle()) === 'Something else', { timeout: 5_000 });
      const titles = await windowTitles();
      expect(titles.length).toBeGreaterThan(0);
      expect(titles).toEqual(titles.map(() => expected));
    } finally {
      await browser.execute(() => { document.title = 'Loxaic'; });
    }
  });
});
