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

async function windowTitle(): Promise<string | null> {
  return browser.electron.execute((electron) => electron.BrowserWindow.getAllWindows()[0]?.getTitle() ?? null);
}

describe('the desktop window title', () => {
  it("is the app's name, not its page's title", async () => {
    await waitForVisible('login.submit', 60_000);
    expect(await browser.getTitle()).toBe('Loxaic');
    expect(await windowTitle()).toBe(expected);
  });

  it('stays the app\'s name when the page changes its title', async () => {
    await browser.execute(() => { document.title = 'Something else'; });
    await browser.waitUntil(async () => (await browser.getTitle()) === 'Something else', { timeout: 5_000 });
    expect(await windowTitle()).toBe(expected);
    await browser.execute(() => { document.title = 'Loxaic'; });
  });
});
