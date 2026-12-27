/**
 * A tool approval in a run a person started waits for them: no countdown, and
 * still answerable after the window a routine would give up at. On both
 * surfaces, and somewhere the person can actually get to.
 *
 * Chat's request is a bar above the composer, as the agent's is, with the
 * call in full a tap away in its Details sheet. That sheet is the case that
 * needs care for reach: it is capped at the window's height (#267), so its
 * body's last rows are the first pushed below the fold, and the answers under
 * the body must stay on screen when they are. WebDriver calls such an element
 * "displayed", so this asserts reachability (a scrolling ancestor, then a
 * bounding-rect check), the same way mcp-servers.spec.ts and
 * progress-review-settings.spec.ts do.
 */
import { browser } from '@wdio/globals';
import { uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { platform, tap, testIdSelector, waitForAbsent, waitForGone, waitForVisible } from '../helpers/selectors.ts';
import { TOOL_PROMPT, goToSurface, patchPrefs, sendMessage, signUp, startNewAgentRun } from '../helpers/app.ts';
import { getWindowSize, setWindowSize } from '../helpers/window.ts';

/** Waits for a sheet to finish sliding in: displayed is true from its first
 * frame, well below the window, and a measurement then says nothing. */
async function waitForSheetSettled(id: string): Promise<void> {
  await waitForVisible(id);
  const rectOf = () =>
    browser.execute((selector: string) => {
      const r = document.querySelector(selector)?.getBoundingClientRect();
      return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), ih: window.innerHeight } : null;
    }, testIdSelector(id));
  let last = await rectOf();
  await browser.waitUntil(
    async () => {
      await browser.pause(150);
      const now = await rectOf();
      const settled = now !== null && last !== null && now.top === last.top && now.bottom === last.bottom && now.bottom <= now.ih + 1;
      last = now;
      return settled;
    },
    { timeout: 10_000, timeoutMsg: `${id} never came to rest inside the window` },
  );
}

/** The shortest window the server accepts; the wait must outlast it. */
const WINDOW_MS = 5_000;

describe('a tool approval waits for the person', () => {
  const creds = uniqueCreds();

  before(async () => {
    await signUp(creds);
    // The window a scheduled routine would use, at its shortest and never
    // stretched: an attended approval must ignore it.
    await patchPrefs(creds, { approvalTimeoutMs: WINDOW_MS, adaptiveTimeout: false });
  });

  it("on the agent's permission bar, past the routine window", async function () {
    this.timeout(2 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('agent.permission.bar');
    await waitForAbsent('agent.permission.deadline');
    await browser.pause(WINDOW_MS + 3_000);
    // Still asking: nothing timed it out.
    await waitForVisible('agent.permission.bar', 1_000);
    await waitForAbsent('agent.permission.deadline');
    await shot('approval-waits-agent');
    await tap('agent.permission.deny');
    await waitForGone('agent.permission.bar');
  });

  it("on chat's approval bar, its details reachable on a short window", async function () {
    this.timeout(2 * 60_000);
    // Overlay testIDs are not visible to the iOS driver (a known harness
    // limit), and window sizing is a browser notion.
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();

    await goToSurface('chat');
    // Chats start in Auto; this case needs one that asks.
    await tap('chat.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    await waitForAbsent('chat.approval.deadline');
    await shot('approval-waits-chat');

    // The last row of the body: the file's content (fs_write's last argument).
    const lastRow = testIdSelector('chat.approval.sheet.arg.content');
    const before = await getWindowSize();
    try {
      // Stepped down rather than fixed: how tall the sheet is depends on the
      // call being approved, and a window it still fits in proves nothing.
      // Opened at each size, as someone on a short window opens it: a sheet
      // already open does not follow the window shrinking under it.
      let verdict = { found: false, overflowing: false, scrollable: false, inView: false };
      for (const height of [420, 380, 340, 320, 300, 280]) {
        await setWindowSize(before.width, height);
        await tap('chat.approval.details');
        await waitForSheetSettled('chat.approval.sheet.panel');
        verdict = await browser.execute((selector: string) => {
          const el = document.querySelector<HTMLElement>(selector);
          if (!el) return { found: false, overflowing: false, scrollable: false, inView: false };
          let node = el.parentElement;
          let overflowing = false;
          let scrollable = false;
          while (node) {
            if (node.scrollHeight > node.clientHeight) overflowing = true;
            const overflow = getComputedStyle(node).overflowY;
            if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) {
              scrollable = true;
              break;
            }
            node = node.parentElement;
          }
          el.scrollIntoView({ block: 'nearest' });
          const r = el.getBoundingClientRect();
          return { found: true, overflowing, scrollable, inView: r.top >= 0 && r.bottom <= window.innerHeight };
        }, lastRow);
        if (!verdict.found || verdict.overflowing) break;
        await tap('chat.approval.sheet.close');
        await waitForAbsent('chat.approval.sheet.panel');
      }

      if (!verdict.found) throw new Error("the approval's last row is not rendered");
      if (!verdict.overflowing) throw new Error('no window was short enough to put the last row past the fold');
      if (!verdict.scrollable) throw new Error('the last row is past the fold with nothing able to scroll to it');
      if (!verdict.inView) throw new Error('the last row could not be brought into view');
      // The answers sit under the body, outside what scrolls (#267): the
      // window that pushed the body past the fold must not push them off.
      const answersInView = await browser.execute((selector: string) => {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight;
      }, testIdSelector('chat.approval.sheet.deny'));
      if (!answersInView) throw new Error("the sheet's answers are off the screen");
      await shot('approval-waits-chat-scrolled');
    } finally {
      await setWindowSize(before.width, before.height);
    }

    // Past the routine window, the request still takes an answer.
    await browser.pause(WINDOW_MS + 3_000);
    await waitForVisible('chat.approval.bar', 1_000);
    await tap('chat.approval.sheet.deny');
    await waitForGone('chat.approval.bar');
  });
});
