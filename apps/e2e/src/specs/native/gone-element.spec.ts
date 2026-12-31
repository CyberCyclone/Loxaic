/**
 * The driver says at once that an element has gone.
 *
 * Left to itself, UiAutomator2 looks for a vanished element again for ten
 * seconds before it answers (`waitForSelectorTimeout`, set in
 * wdio.android.ts). A spec that dismissed something and then looked for a
 * state lasting seconds found it already over, on some runs and not others:
 * only when the element went between being found and being asked about. Here
 * it has certainly gone.
 */
import { browser } from '@wdio/globals';
import { provisionAdmin, uniqueCreds } from '../../helpers/auth.ts';
import { byTestId, platform, tap, waitForVisible } from '../../helpers/selectors.ts';
import { TOOL_PROMPT, goToSurface, sendMessage, signUp, startNewThread } from '../../helpers/app.ts';

describe('an element that has gone', () => {
  before(async function () {
    if (platform() !== 'android') this.skip();
    await provisionAdmin();
    await signUp(uniqueCreds());
    // The other wait, for the screen to settle, is not the one under test.
    await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
  });

  it('is reported gone without waiting for it to come back', async () => {
    await goToSurface('chat');
    await startNewThread('chat');
    await tap('chat.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('chat.approval.bar', 30_000);
    const bar = await byTestId('chat.approval.bar').getElement();
    await tap('chat.approval.reject');
    await browser.pause(2_500);

    // Asked of the driver itself: WebdriverIO's `isDisplayed` would look the
    // element up afresh and never ask about this one.
    const asked = Date.now();
    const displayed = await browser.isElementDisplayed(bar.elementId).catch(() => false);
    const took = Date.now() - asked;
    expect(displayed).toBe(false);
    if (took > 5_000) throw new Error(`the driver took ${String(took)} ms to say the bar had gone`);
  });
});
