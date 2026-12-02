/**
 * `pnpm dev`'s desktop window: it waits for Metro and for the dev server
 * instead of going blank, and finds its way back when Metro restarts.
 *
 * Run by wdio.electron-dev.ts, which launches the checkout's own
 * `electron apps/desktop` — the development path — with the dev server and
 * Metro replaced by stand-ins: the dev server answers only a few seconds after
 * the app first asks, and Metro is not up at all until this spec starts it.
 * Before the fix the window loaded Metro once and stayed blank, and the one
 * early probe of the dev server failed, so the app opened on its own
 * configuration (here: onboarding) rather than the dev server.
 */
import { browser } from '@wdio/globals';
import { shot } from '../../helpers/screenshot.ts';
import { byTestId, waitForVisible } from '../../helpers/selectors.ts';
import { metroStandIn } from '../../../scripts/dev-stand-ins.ts';
import { BASE_URL } from '../../../scripts/standup.ts';

const metro = metroStandIn(BASE_URL, Number(process.env.E2E_DEV_METRO_PORT));

/** The app's windows, as the main process counts them — not chromedriver,
 * which may go on listing a closed window's handle for a moment. */
async function windowCount(): Promise<number> {
  return browser.electron.execute((electron) => electron.BrowserWindow.getAllWindows().length);
}

async function apiBaseUrl(): Promise<string | null> {
  return browser.execute(
    () => (window as unknown as { loxaic?: { apiBaseUrl?: string | null } }).loxaic?.apiBaseUrl ?? null,
  );
}

/**
 * Moves the session to the app's real window once it exists. The dev-server
 * waiting window closes after the real one opens, and chromedriver may list a
 * closed window's handle for a moment, so each handle is tried in turn.
 */
async function focusRealWindow(): Promise<void> {
  await browser.waitUntil(
    async () => {
      for (const handle of await browser.getWindowHandles()) {
        try {
          await browser.switchToWindow(handle);
          if (!(await browser.getTitle()).includes('Waiting for the dev server')) return true;
        } catch {
          // A handle for the window that has just closed.
        }
      }
      return false;
    },
    { timeout: 60_000, interval: 500, timeoutMsg: 'the real window never replaced the dev-server waiting window' },
  );
}

describe('the desktop app under pnpm dev', () => {
  after(async () => {
    await metro.stop();
  });

  it('shows a window saying it is waiting for the dev server, rather than nothing', async () => {
    await waitForVisible('devLaunch.serverWaiting', 30_000);
    expect(await byTestId('devLaunch.serverUrl').getText()).toBe(process.env.LOXAIC_DEV_SERVER_URL);
    // Named after the app (window-title.js), not its page, "Loxaic — Waiting for the dev server".
    const titles = await browser.electron.execute((electron) => electron.BrowserWindow.getAllWindows().map((w) => w.getTitle()));
    expect(titles).toEqual(['Loxaic']);
    await shot('dev-launch-waiting-for-server');
  });

  it('opens on a page saying it is waiting for Metro, not a blank window', async () => {
    await focusRealWindow();
    await waitForVisible('devLaunch.waiting', 60_000);
    expect(await byTestId('devLaunch.url').getText()).toBe(process.env.LOXAIC_DEV_RENDERER_URL);
    await shot('dev-launch-waiting-for-metro');
  });

  it('closes the dev-server waiting window as soon as the real one exists, not once Metro answers', async () => {
    // Metro is still down, so the real window is parked on its own waiting
    // page. The one saying "waiting for the dev server" is out of date by now.
    await browser.waitUntil(async () => (await windowCount()) === 1, {
      timeout: 10_000,
      timeoutMsg: 'the dev-server waiting window is still open beside the real one',
    });
  });

  it('reopens from the dock after the Metro-waiting window is closed, and survives a power event', async () => {
    // Closing the window while it waits for Metro, then clicking the dock
    // icon: the app must know the window has gone. Before, it held on to the
    // destroyed window, so nothing reopened and the next power event threw in
    // the main process.
    await browser.electron.execute((electron) => {
      electron.BrowserWindow.getAllWindows()[0]?.close();
    });
    await browser.waitUntil(async () => (await windowCount()) === 0, {
      timeout: 10_000,
      timeoutMsg: 'the window did not close',
    });
    // A string either way: the service hands a `null` back as `undefined`.
    const outcome = await browser.electron.execute((electron) => {
      try {
        electron.powerMonitor.emit('resume');
        return 'delivered';
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    expect(outcome).toBe('delivered');
    await browser.electron.execute((electron) => {
      electron.app.emit('activate');
    });
    await browser.waitUntil(async () => (await windowCount()) === 1, {
      timeout: 10_000,
      timeoutMsg: 'clicking the dock icon did not reopen the window',
    });
    await focusRealWindow();
    await waitForVisible('devLaunch.waiting', 30_000);
  });

  it('opens the app by itself once Metro answers', async () => {
    await metro.start();
    await waitForVisible('login.submit', 60_000);
    await shot('dev-launch-app-after-metro');
  });

  it('waited for the dev server pnpm dev started, rather than falling back', async () => {
    // The stand-in refused the app's first probes; one probe would have lost
    // the race and left the app on its own configuration, with no server.
    expect(await apiBaseUrl()).toBe(process.env.LOXAIC_DEV_SERVER_URL);
  });

  it('goes back to waiting when Metro stops, and comes back when it restarts', async () => {
    await metro.stop();
    await browser.execute(() => { window.location.reload(); });
    await waitForVisible('devLaunch.waiting', 30_000);
    await metro.start();
    await waitForVisible('login.submit', 60_000);
  });
});
