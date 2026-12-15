/**
 * A chat waiting on someone, across the phone leaving the app.
 *
 * This is how a chat on beta came to sit for hours: a run parked on a
 * permission prompt, the phone put down, and back in the app nothing on
 * screen said the run was waiting — no prompt, a tool card saying "No result
 * yet", only Stop to show it was alive. The prompt is now a bar above the
 * composer with the status line over it, so whatever brings the app back
 * must bring both.
 *
 * Both ways out of the app, since they are different OS events (a lock, and
 * switching away), and a cold start: the lock and the switch keep the prompt
 * in React state, so only the cold start proves the server's snapshot brings
 * it back on its own (apps/e2e/AGENTS.md).
 */
import { browser } from '@wdio/globals';
import { uniqueCreds } from '../../helpers/auth.ts';
import { TOOL_PROMPT, goToSurface, listConversations, sendMessage, signUp, startNewThread, waitForRunDone } from '../../helpers/app.ts';
import { shot } from '../../helpers/screenshot.ts';
import { platform, tap, waitForAbsent, waitForTextIn, waitForVisible } from '../../helpers/selectors.ts';

const APP_ID = 'com.loxaic.app';
const appArg = () => (platform() === 'ios' ? { bundleId: APP_ID } : { appId: APP_ID });
const unlock = () => browser.execute('mobile: unlock');
/** Appium's app states: 4 is running in the foreground. */
const FOREGROUND = 4;

async function lock(): Promise<void> {
  await browser.execute('mobile: lock');
  await browser.waitUntil(async () => (await browser.execute('mobile: isLocked')) === true, {
    timeout: 5_000,
    timeoutMsg: 'the device did not lock',
  });
}

async function leaveApp(): Promise<void> {
  await browser.execute('mobile: backgroundApp', { seconds: -1 });
  await browser.waitUntil(async () => (await browser.execute('mobile: queryAppState', appArg())) !== FOREGROUND, {
    timeout: 5_000,
    timeoutMsg: 'the app is still in the foreground',
  });
}
const returnToApp = () => browser.execute('mobile: activateApp', appArg());
const quitApp = () => browser.execute('mobile: terminateApp', appArg());

describe('a chat’s approval and the phone leaving the app', () => {
  const creds = uniqueCreds();

  before(async function () {
    const p = platform();
    if (p !== 'ios' && p !== 'android') this.skip();
    await signUp(creds);
    // The status line's timer ticks: UiAutomator2 would wait for idle.
    if (p === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
  });

  afterEach(async () => {
    await unlock().catch(() => undefined);
    await returnToApp().catch(() => undefined);
  });

  /** A chat whose run waits to write a file; its id. */
  async function parkOnApproval(): Promise<string> {
    await goToSurface('chat');
    await startNewThread('chat');
    // Chats start in Auto; this one needs to ask.
    await tap('chat.mode.manual');
    const before = new Set((await listConversations(creds)).map((c) => c.id));
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('chat.approval.bar', 60_000);
    let id = '';
    await browser.waitUntil(
      async () => {
        id = (await listConversations(creds)).find((c) => c.kind === 'chat' && !before.has(c.id))?.id ?? '';
        return id !== '';
      },
      { timeout: 30_000, timeoutMsg: 'the new chat never appeared' },
    );
    return id;
  }

  async function stillAsksAndHearsTheAnswer(convId: string, name: string): Promise<void> {
    await waitForVisible('chat.approval.bar', 30_000);
    await waitForTextIn('run.status.awaitingApproval', 'Waiting for your permission to run notes.txt');
    await shot(name);
    await tap('chat.approval.reject');
    await waitForAbsent('chat.approval.bar', 20_000);
    await waitForRunDone(creds, convId, 60_000);
    await waitForAbsent('run.status', 30_000);
  }

  it('still asks, and says so, after the phone was locked', async function () {
    this.timeout(3 * 60_000);
    const convId = await parkOnApproval();
    await lock();
    await browser.pause(5_000);
    await unlock();
    await stillAsksAndHearsTheAnswer(convId, 'native-chat-approval-after-unlock');
  });

  it('still asks, and says so, after switching away and back', async function () {
    this.timeout(3 * 60_000);
    const convId = await parkOnApproval();
    await leaveApp();
    await browser.pause(5_000);
    await returnToApp();
    await stillAsksAndHearsTheAnswer(convId, 'native-chat-approval-after-return');
  });

  it('asks again, and says so, after the app was quit and opened from cold', async function () {
    this.timeout(4 * 60_000);
    const convId = await parkOnApproval();
    await quitApp();
    await browser.pause(2_000);
    await returnToApp();
    // Nothing survives a quit but the session: the question comes from the server.
    await waitForVisible('composer.input', 60_000);
    await goToSurface('chat');
    await stillAsksAndHearsTheAnswer(convId, 'native-chat-approval-after-cold-start');
  });
});
