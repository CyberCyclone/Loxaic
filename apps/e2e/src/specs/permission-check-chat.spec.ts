/**
 * Auto mode's permission check in a chat and in a routine's chat: the same bar
 * and panel as on an agent run (permission-check-live.spec.ts), on two screens
 * and a session of their own. A slow check is the mock's `classifier-slow`,
 * which never answers, so a case passes only if what it does ends the check.
 */
import { browser } from '@wdio/globals';
import { provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  byTestId,
  closeSheet,
  expectNeverPresent,
  isVisible,
  platform,
  tap,
  waitForAbsent,
  waitForFreshText,
  waitForFreshTextCaseless,
  waitForTextIn,
  waitForVisible,
} from '../helpers/selectors.ts';
import {
  createRoutine,
  getToolResults,
  goToSurface,
  patchPrefs,
  patchSandboxSettings,
  relaunchApp,
  resetSandboxSettings,
  runRoutine,
  selectThread,
  sendInNewRun,
  signIn,
  startNewThread,
  waitForRunDone,
  type E2ERoutine,
} from '../helpers/app.ts';

const RUN_MODEL = 'llama-3.1-8b-instruct';
const OTHER_MODEL = 'qwen2.5-14b-instruct';
/** fixtures/scenarios.json. */
const SLOW = 'make a classifier-slow note';
/** Two commands whose check is slow on the run's own model and answers at
 * once on the other. */
const TWO_SLOW_HERE = 'make two classifier-main-slow notes';

describe('a permission check in a chat and in a routine', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionAdmin();
    await resetSandboxSettings();
    // With the network on, auto mode checks each command that is not read-only.
    await patchSandboxSettings({ allowNetwork: true });
    await provisionUser(creds);
    await signIn(creds);
    // The run's counter ticks, and UiAutomator2 otherwise waits for it to stop.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  afterEach(async () => {
    // A case that failed with a sheet open must not take the rest with it, nor
    // may its run: a check nobody ends keeps the one model slot.
    for (const close of ['permissionCheck.change.cancel', 'subagent.close']) {
      if (await isVisible(close).catch(() => false)) await closeSheet(close).catch(() => undefined);
    }
    if (await isVisible('composer.stop').catch(() => false)) await byTestId('composer.stop').click().catch(() => undefined);
    // On a phone a routine's chat has Back where the menu button goes.
    if (await isVisible('routineChat.back').catch(() => false)) await byTestId('routineChat.back').click().catch(() => undefined);
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await resetSandboxSettings();
  });

  async function autoChat(prompt: string): Promise<string> {
    await goToSurface('chat');
    await startNewThread('chat');
    await tap('chat.mode.auto');
    return sendInNewRun(creds, prompt, 'chat');
  }

  /** A chat whose command is being checked, with the check ready to open. */
  async function checkingChat(prompt: string): Promise<string> {
    const conversationId = await autoChat(prompt);
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.model', `Checking with ${RUN_MODEL}`, 30_000);
    return conversationId;
  }

  async function openRoutine(routine: E2ERoutine): Promise<void> {
    await goToSurface('routines');
    await waitForVisible(`routines.open.${routine.id}`);
    await tap(`routines.open.${routine.id}`);
    await waitForVisible('routineChat.back');
  }

  it('is on the chat after a reload, opens as a transcript, and Allow there runs the command', async function () {
    this.timeout(4 * 60_000);
    const conversationId = await checkingChat(SLOW);
    await waitForTextIn('permissionCheck.summary', 'touch classifier-slow-note.txt');
    await shot('permission-check-chat-bar');

    await relaunchApp();
    await waitForVisible('composer.input', 60_000);
    await goToSurface('chat');
    await selectThread(conversationId, 'chat');
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.model', `Checking with ${RUN_MODEL}`);

    await tap('permissionCheck.open');
    await waitForVisible('subagent.check.bar', 20_000);
    await waitForFreshTextCaseless('subagent.eyebrow', 'Permission check');
    await expectNeverPresent(['permissionCheck.bar']);
    await shot('permission-check-chat-panel');
    await tap('subagent.check.allow');
    await waitForRunDone(creds, conversationId, 60_000);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'asked', answer: 'allowed', outcome: 'answered' } });
    await closeSheet('subagent.close');
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, "Answered before auto mode's check had decided · you allowed it");
  });

  it('asks in the chat when it is stopped, and moves the chat to another model from then on', async function () {
    this.timeout(4 * 60_000);
    const conversationId = await checkingChat(TWO_SLOW_HERE);
    await tap('permissionCheck.stop');
    await waitForVisible('chat.approval.bar', 30_000);
    await waitForTextIn('chat.approval.checkNote', 'was stopped, so it is asking you');
    await waitForVisible('chat.approval.retry');
    await shot('permission-check-chat-stopped');

    await tap('chat.approval.change');
    await waitForVisible('permissionCheck.change.pick', 20_000);
    await tap('permissionCheck.change.pick');
    await waitForVisible('models.search');
    await tap(`models.row.${OTHER_MODEL}`);
    await waitForFreshText('permissionCheck.change.model', OTHER_MODEL, 20_000);
    await tap('permissionCheck.change.retry');

    // This command again, and the next one, with nobody asked.
    await waitForRunDone(creds, conversationId, 90_000);
    const results = await getToolResults(creds, conversationId);
    expect(results.map((r) => [r.ok, r.permission?.by, r.permission?.model])).toEqual([
      [true, 'classifier', OTHER_MODEL],
      [true, 'classifier', OTHER_MODEL],
    ]);
  });

  it('ends when the chat is switched to Manual, which asks with no word from the check', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await checkingChat(SLOW);
    await tap('chat.mode.manual');
    await waitForVisible('chat.approval.bar', 30_000);
    await waitForAbsent('permissionCheck.bar');
    // Nothing was checked, so there is no verdict to show or to try again.
    await expectNeverPresent(['chat.approval.checkNote', 'chat.approval.retry']);
    await shot('permission-check-chat-manual');
    await tap('chat.approval.reject');
    await waitForRunDone(creds, conversationId, 60_000);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: false, output: 'User denied this tool call.' });
    expect(result.permission?.outcome).toBeUndefined();
  });

  it('is on the routine’s chat while it works, and takes the answer there', async function () {
    this.timeout(4 * 60_000);
    const routine = await createRoutine(creds, { name: `Checked ${String(Date.now())}`, prompt: SLOW, model: RUN_MODEL });
    const run = await runRoutine(creds, routine.id);
    await openRoutine(routine);
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.summary', 'touch classifier-slow-note.txt');
    await shot('permission-check-routine-bar');

    await tap('permissionCheck.open');
    await waitForVisible('subagent.check.bar', 20_000);
    await closeSheet('subagent.close');
    await waitForVisible('permissionCheck.bar', 20_000);
    await tap('permissionCheck.deny');
    await waitForAbsent('permissionCheck.bar');
    await waitForRunDone(creds, run.conversationId, 60_000);
    const [result] = await getToolResults(creds, run.conversationId);
    expect(result).toMatchObject({ ok: false, permission: { by: 'asked', answer: 'denied', outcome: 'answered' } });
  });

  it('is made by the model picked in Settings, in a chat and in a routine alike', async function () {
    this.timeout(4 * 60_000);
    await patchPrefs(creds, { permissionCheckModel: OTHER_MODEL });
    try {
      const chat = await autoChat(TWO_SLOW_HERE);
      await waitForRunDone(creds, chat, 90_000);
      const routine = await createRoutine(creds, { name: `Picked ${String(Date.now())}`, prompt: TWO_SLOW_HERE, model: RUN_MODEL });
      const run = await runRoutine(creds, routine.id);
      await waitForRunDone(creds, run.conversationId, 90_000);
      for (const id of [chat, run.conversationId]) {
        const results = await getToolResults(creds, id);
        expect(results.map((r) => [r.ok, r.permission?.by, r.permission?.model])).toEqual([
          [true, 'classifier', OTHER_MODEL],
          [true, 'classifier', OTHER_MODEL],
        ]);
      }
      // The newest card: the one before it has scrolled off.
      const last = (await getToolResults(creds, chat))[1];
      await waitForFreshText(`chat.toolCall.checkedBy.${last.call_id}`, `Checked by ${OTHER_MODEL}`);
    } finally {
      await patchPrefs(creds, { permissionCheckModel: null });
    }
  });

  it('gives up when a routine’s wait runs out, and the routine carries on without the command', async function () {
    this.timeout(3 * 60_000);
    // The shortest wait there is.
    await patchPrefs(creds, { approvalTimeoutMs: 5_000, adaptiveTimeout: false });
    const routine = await createRoutine(creds, { name: `Unwatched ${String(Date.now())}`, prompt: SLOW, model: RUN_MODEL });
    const run = await runRoutine(creds, routine.id);
    await waitForRunDone(creds, run.conversationId, 90_000);
    const [result] = await getToolResults(creds, run.conversationId);
    expect(result).toMatchObject({ ok: false, permission: { by: 'asked', answer: 'unanswered', outcome: 'timeout' } });
    await openRoutine(routine);
    await waitForTextIn('chat.messageList', '[Mock] Made the slow note.');
    await expectNeverPresent(['permissionCheck.bar', 'chat.approval.bar']);
    await shot('permission-check-routine-expired');
  });
});
