/**
 * A permission check under way, across the phone leaving the app.
 *
 * It has no time limit, so a person is likely to put the phone down during
 * one. Coming back replaces the socket, and the bar's answer has to reach the
 * run on the new one, whether the app was only in the background or was quit
 * and everything it knows came from the server again.
 */
import { browser } from '@wdio/globals';
import { provisionAdmin, provisionUser, uniqueCreds } from '../../helpers/auth.ts';
import {
  getToolResults,
  goToSurface,
  patchSandboxSettings,
  resetSandboxSettings,
  sendInNewRun,
  signIn,
  startNewAgentRun,
  waitForRunDone,
} from '../../helpers/app.ts';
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

describe('a permission check and the phone leaving the app', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    const p = platform();
    if (p !== 'ios' && p !== 'android') this.skip();
    await provisionAdmin();
    await resetSandboxSettings();
    // With the network on, auto mode checks each command that is not read-only.
    await patchSandboxSettings({ allowNetwork: true });
    await provisionUser(creds);
    await signIn(creds);
    if (p === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    const p = platform();
    if (p !== 'ios' && p !== 'android') return;
    if (p === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await resetSandboxSettings();
  });

  afterEach(async () => {
    await unlock().catch(() => undefined);
    await returnToApp().catch(() => undefined);
  });

  /** A run whose command the mock's check never decides. */
  async function checking(): Promise<string> {
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.auto');
    const conversationId = await sendInNewRun(creds, 'make a classifier-slow note');
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.model', 'Checking with');
    return conversationId;
  }

  async function allowAndExpectItToRun(conversationId: string): Promise<void> {
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.model', 'Checking with');
    await tap('permissionCheck.allow');
    await waitForAbsent('permissionCheck.bar', 20_000);
    await waitForRunDone(creds, conversationId, 60_000);
    expect((await getToolResults(creds, conversationId))[0]).toMatchObject({ ok: true, permission: { answer: 'allowed', outcome: 'answered' } });
  }

  it('is still under way after the phone was locked, and takes the answer', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await checking();
    await lock();
    await browser.pause(5_000);
    await unlock();
    await allowAndExpectItToRun(conversationId);
  });

  it('is still under way after switching away and back, and takes the answer', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await checking();
    await leaveApp();
    await browser.pause(5_000);
    await returnToApp();
    await shot('native-permission-check-after-return');
    await allowAndExpectItToRun(conversationId);
  });

  it('is still under way after the app was quit and opened from cold, and takes the answer', async function () {
    this.timeout(4 * 60_000);
    const conversationId = await checking();
    await quitApp();
    await browser.pause(2_000);
    await returnToApp();
    await waitForVisible('composer.input', 60_000);
    await goToSurface('agent');
    await shot('native-permission-check-after-cold-start');
    await allowAndExpectItToRun(conversationId);
  });
});
