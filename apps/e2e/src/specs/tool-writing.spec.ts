/**
 * A tool call takes as long to write as anything else, and has no card until
 * it is whole: a slow model writing a long file showed nothing for minutes, in
 * which a run looked stopped. The thread says which call is being written, and
 * how much of it so far.
 *
 * The mock takes twenty seconds over one call ("write the long call out
 * slowly"), which needs no sandbox and no approval.
 */
import { $, browser } from '@wdio/globals';
import { provisionAdmin, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { isVisible, platform, testIdSelector, waitForAbsent, waitForFreshText, waitForTextIn } from '../helpers/selectors.ts';
import {
  LONG_CALL_DONE,
  LONG_CALL_PROMPT,
  REVIEW_STEADY_DONE,
  REVIEW_STEADY_PROMPT,
  goToSurface,
  patchPrefs,
  selectThread,
  sendInNewRun,
  signUp,
  startNewThread,
  waitForComposerReady,
  waitForRunDone,
} from '../helpers/app.ts';

const LABEL = 'chat.message.writing';

/** "Writing todo_write · 2.5K characters", as a number. */
async function charsWritten(): Promise<number> {
  const m = /· ([\d.]+)(K?) characters/.exec(await $(testIdSelector(LABEL)).getText());
  if (!m) throw new Error('the line does not say how much is written');
  return Number(m[1]) * (m[2] ? 1000 : 1);
}

describe('a long tool call', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(3 * 60_000);
    // A ticking counter keeps Android from ever looking idle, and each lookup
    // would wait for that.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
    await provisionAdmin();
    await signUp(creds);
    await patchPrefs(creds, { progressReview: false });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
  });

  async function start(prompt: string): Promise<string> {
    await goToSurface('chat');
    await startNewThread('chat');
    return sendInNewRun(creds, prompt, 'chat');
  }

  it('says what is being written and how much, then gives way to the call', async function () {
    this.timeout(2 * 60_000);
    const conversationId = await start(LONG_CALL_PROMPT);
    await waitForFreshText(LABEL, 'Writing todo_write', 20_000);
    const first = await charsWritten();
    await shot('tool-writing');
    await browser.waitUntil(async () => (await charsWritten()) > first, { timeout: 10_000, interval: 300, timeoutMsg: 'the count never moved' });
    // The prompt was read long ago.
    expect(await isVisible('chat.typing.elapsed')).toBe(false);

    await waitForRunDone(creds, conversationId, 60_000);
    await waitForTextIn('chat.messageList', LONG_CALL_DONE, 30_000);
    await waitForAbsent(LABEL);
  });

  it('is said to a client that joins half way through', async function () {
    const p = platform();
    if (p !== 'web' && p !== 'electron') this.skip();
    const conversationId = await start(LONG_CALL_PROMPT);
    await waitForFreshText(LABEL, 'Writing todo_write', 20_000);
    await browser.refresh();
    await waitForComposerReady();
    await goToSurface('chat');
    await selectThread(conversationId, 'chat');
    await waitForFreshText(LABEL, 'Writing todo_write', 10_000);
    await waitForRunDone(creds, conversationId, 60_000);
    await waitForAbsent(LABEL);
  });

  it('is not said of calls written in a moment', async function () {
    this.timeout(2 * 60_000);
    const conversationId = await start(REVIEW_STEADY_PROMPT);
    let seen = false;
    const until = Date.now() + 4_000;
    while (Date.now() < until && !seen) seen = await $(testIdSelector(LABEL)).isExisting();
    expect(seen).toBe(false);
    await waitForRunDone(creds, conversationId, 60_000);
    await waitForTextIn('chat.messageList', REVIEW_STEADY_DONE, 30_000);
  });
});
