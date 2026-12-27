/**
 * The server going away, as the whole app sees it.
 *
 * Whether the server could be reached used to be decided by whichever screen
 * was open, and shown only by three of them: chat, agent and a routine's chat.
 * Everywhere else the buttons stayed pressable and failed, some silently, and
 * the sidebar said "Server connected" whatever was true. Now one monitor decides
 * (apps/mobile/lib/connectionMonitor.ts), one banner in the shell says it, and
 * every control that needs the server is disabled on every screen.
 *
 * The server is cut from inside the page — the web lane's server also serves
 * the page, so stopping it would take the app with it: requests to the API
 * fail as a network error would, and sockets are pointed at a port nothing
 * listens on. Hiding and showing the page makes the app replace its live
 * socket, which then gets the dead one.
 */
import { browser } from '@wdio/globals';
import { BASE_URL } from '../../scripts/standup.ts';
import { uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { expectNeverPresent, platform, tap, testIdSelector, waitForFreshText, waitForGone, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import { chooseScratchWorkspace, closeSettingsPanel, goToSurface, listFavouriteQuestions, mockEcho, openSettings, sendAndAwaitReply, sendMessage, signUp, startNewThread } from '../helpers/app.ts';
import { cutServer, restoreServer } from '../helpers/outage.ts';

const BANNER = 'shell.offlineBanner';
/** The settings panel covers the shell's banner, and draws it again. */
const SETTINGS_BANNER = 'settings.offlineBanner';
const PLAN_PROMPT = 'Propose a plan to tidy the README.';

/**
 * Coming back to the app, the server answers the return's own health check and
 * then nothing more: every later request hangs until it is given up on, and a
 * new socket sits in CONNECTING. A server going to sleep, or wedging, just
 * after the phone woke up.
 */
async function goQuietAfterReturning(): Promise<void> {
  await browser.execute(() => {
    const w = window as unknown as { __realFetch?: typeof fetch; __RealWebSocket?: typeof WebSocket };
    w.__realFetch ??= window.fetch.bind(window);
    w.__RealWebSocket ??= window.WebSocket;
    const realFetch = w.__realFetch;
    const RealWebSocket = w.__RealWebSocket;
    let answered = false;
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, location.href).pathname;
      if (!/^\/(v1|api|health)(\/|$)/.test(path) || !answered) {
        if (path === '/health') answered = true;
        return realFetch(input, init);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
      });
    };
    /** Never opens, never fails: only a close() ends it, as for a real one. */
    class HungSocket {
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      readyState = 0;
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      send(): void {
        throw new Error('not open');
      }
      close(): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        setTimeout(() => { this.onclose?.({ code: 1006 }); }, 0);
      }
      addEventListener(): void { /* the app uses the on* handlers */ }
      removeEventListener(): void { /* as above */ }
    }
    window.WebSocket = function (url: string | URL, protocols?: string | string[]) {
      return String(url).includes('/ws/') ? new HungSocket() : new RealWebSocket(url, protocols);
    } as unknown as typeof WebSocket;
    let state: DocumentVisibilityState = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
    state = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function isDisabled(id: string): Promise<boolean> {
  return browser.execute(
    (selector: string) => document.querySelector(selector)?.getAttribute('aria-disabled') === 'true',
    testIdSelector(id),
  );
}

/** Every element whose testID starts with `prefix`, and whether each is
 * disabled. */
async function allDisabled(prefix: string): Promise<{ count: number; enabled: string[] }> {
  return browser.execute((p: string) => {
    const els = Array.from(document.querySelectorAll(`[data-testid^="${p}"]`));
    return {
      count: els.length,
      enabled: els.filter((e) => e.getAttribute('aria-disabled') !== 'true').map((e) => e.getAttribute('data-testid') ?? ''),
    };
  }, prefix);
}

describe('the server becoming unreachable', () => {
  const creds = uniqueCreds();

  before(async () => {
    await signUp(creds);
  });

  afterEach(async () => {
    await restoreServer();
  });

  it('is said once for the whole app, and nothing that needs the server can be pressed', async function () {
    this.timeout(4 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();

    // The sidebar names the host the app really talks to — the API's, which
    // on Electron is not the page's (that is app://) — and its real state.
    await waitForTextIn('sidebar.serverHost', new URL(BASE_URL).hostname);
    await waitForTextIn('sidebar.serverStatus', 'Server connected');

    // A plan waiting on a decision.
    await goToSurface('agent');
    await chooseScratchWorkspace();
    await tap('agent.mode.planning');
    await sendMessage(PLAN_PROMPT);
    await waitForVisible('agent.plan.panel', 90_000);
    await waitForVisible('agent.plan.accept');

    await cutServer();
    await waitForTextIn(BANNER, "Can't reach your server", 30_000);
    await waitForTextIn('sidebar.serverStatus', "Can't reach server");
    // The decision waits, and the panel — which covers the banner — says why.
    await waitForTextIn('agent.plan.status', "Can't reach your server");
    await shot('unreachable-agent-plan');
    await tap('agent.plan.close');
    await waitForGone('agent.plan.panel');
    // Unchanged by #266 except in *where* it lives: the mode control is the
    // run header's segmented switch now, but every segment keeps the chips'
    // `agent.mode.<mode>` id and still reports itself disabled rather than
    // disappearing, so the header keeps saying which mode the run is in.
    for (const mode of ['planning', 'manual', 'auto']) {
      if (!(await isDisabled(`agent.mode.${mode}`))) throw new Error(`agent.mode.${mode} was pressable while unreachable`);
    }
    if (!(await isDisabled('agent.workspace.button'))) throw new Error('the workspace chooser was pressable while unreachable');

    // Chat: the same banner, and a composer that explains instead of sending.
    await tap('sidebar.nav.chat');
    await waitForVisible('composer.readOnly', 20_000);
    await waitForTextIn(BANNER, "Can't reach your server");
    await shot('unreachable-chat');

    // Back: Retry clears it at once.
    await restoreServer();
    await tap('shell.offlineRetry');
    await waitForGone(BANNER, 15_000);
    await waitForTextIn('sidebar.serverStatus', 'Server connected');

    // A settings screen, which has no socket of its own, used to say nothing
    // at all when the server went away. Loaded while reachable, then cut — on
    // a screen with nothing to replace, the monitor's own probe has to notice.
    await tap('sidebar.settings');
    await tap('settings.nav.checkins');
    await waitForVisible('checkins.scroll', 20_000);
    // The choices follow the screen's prefs request, a moment after the screen.
    await browser
      .waitUntil(async () => (await allDisabled('settings.progressCheck.')).count > 0, { timeout: 15_000 })
      .catch(() => undefined);
    const before = await allDisabled('settings.progressCheck.');
    if (before.count === 0) throw new Error('no review-cadence choices rendered');
    if (before.enabled.length !== before.count) throw new Error('settings were disabled while the server was reachable');

    await cutServer();
    await waitForTextIn(SETTINGS_BANNER, "Can't reach your server", 30_000);
    const cut = await allDisabled('settings.progressCheck.');
    if (cut.enabled.length > 0) throw new Error(`pressable while unreachable: ${cut.enabled.join(', ')}`);
    await shot('unreachable-settings');

    await restoreServer();
    await tap('settings.offlineRetry');
    await waitForGone(SETTINGS_BANNER, 15_000);
    // Retry reconnects, and leaves Settings where it was.
    await waitForVisible('checkins.scroll');
    const after = await allDisabled('settings.progressCheck.');
    if (after.enabled.length !== after.count) throw new Error('settings stayed disabled after the server came back');

    // And the chat that was cut off sends again.
    await closeSettingsPanel();
    await goToSurface('chat');
    await sendAndAwaitReply('Hello again', mockEcho('Hello again'));
    await shot('unreachable-recovered');
  });

  it('is said inside Settings at phone width, where the panel hides everything behind it', async function () {
    this.timeout(2 * 60_000);
    // Phone width is a viewport here (Chrome's window will not go that
    // narrow); a real phone is native/connection-lifecycle.spec.ts.
    if (platform() !== 'web') this.skip();
    const size = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
    await browser.setViewport({ width: 375, height: 812 });
    try {
      await openSettings();
      // Nothing is said while the server answers.
      await expectNeverPresent([SETTINGS_BANNER]);

      await cutServer();
      await waitForTextIn(SETTINGS_BANNER, "Can't reach your server", 30_000);
      await waitForVisible('settings.offlineRetry');
      // On top, not only in the page: a covered button is still "displayed".
      const onTop = await browser.execute((selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }, testIdSelector('settings.offlineRetry'));
      expect(onTop).toBe(true);
      await shot('unreachable-settings-phone');

      await restoreServer();
      await tap('settings.offlineRetry');
      await waitForGone(SETTINGS_BANNER, 15_000);
      await waitForVisible('settings.section.account');
    } finally {
      await restoreServer();
      await closeSettingsPanel();
      await browser.setViewport(size);
    }
  });

  it('keeps loaded favourite questions on screen, none of them pressable', async function () {
    this.timeout(2 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();

    await goToSurface('chat');
    await startNewThread('chat');
    const questions = await listFavouriteQuestions(creds);
    for (const q of questions) await waitForFreshText(`favourites.label.${q.id}`, q.text);

    await cutServer();
    await waitForTextIn(BANNER, "Can't reach your server", 30_000);
    // Still readable: the list is what was loaded.
    for (const q of questions) await waitForFreshText(`favourites.label.${q.id}`, q.text);
    for (const prefix of ['favourites.question.', 'favourites.remove.', 'favourites.add']) {
      const { count, enabled } = await allDisabled(prefix);
      expect(count).toBeGreaterThan(0);
      expect(enabled).toEqual([]);
    }
    await shot('unreachable-favourites');

    await restoreServer();
    await tap('shell.offlineRetry');
    await waitForGone(BANNER, 15_000);
    await browser.waitUntil(async () => !(await isDisabled(`favourites.question.${questions[0].id}`)), {
      timeout: 15_000,
      timeoutMsg: 'the favourite questions stayed disabled after the server came back',
    });
  });

  it('notices a server that goes quiet just after the app comes back', async function () {
    this.timeout(2 * 60_000);
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();
    await goToSurface('chat');
    await goQuietAfterReturning();
    // The new socket never connects, so the app checks again after 3 s, and
    // three failed checks later says it cannot reach the server — about 18 s.
    // Leaving it to the 25 s heartbeat took about 40.
    await waitForTextIn(BANNER, "Can't reach your server", 25_000);
    await shot('unreachable-quiet-after-return');
    await restoreServer();
    await tap('shell.offlineRetry');
    await waitForGone(BANNER, 15_000);
  });
});
