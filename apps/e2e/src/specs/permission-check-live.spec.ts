/**
 * Auto mode's permission check, while it works and after it fails.
 *
 * A check used to have a time limit and nothing else: on a slow model it ran
 * out again and again, with no way to see it, answer it or move it. Now it is
 * a conversation a person can open, and it lasts until it decides or somebody
 * does. Every slow check here is the mock's `classifier-slow`, which never
 * answers, so a case passes only if what it does really ends the check.
 *
 * Here on agent runs; permission-check-chat.spec.ts has chats and routines.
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
  scrollTo,
  tap,
  waitForAbsent,
  waitForFreshText,
  waitForFreshTextCaseless,
  waitForTextIn,
  waitForVisible,
} from '../helpers/selectors.ts';
import {
  elapsedSeconds,
  getToolResults,
  goToSurface,
  listSubAgents,
  openSubAgentList,
  patchSandboxSettings,
  relaunchApp,
  resetSandboxSettings,
  selectThread,
  sendInNewRun,
  signIn,
  startNewAgentRun,
  waitForRunDone,
} from '../helpers/app.ts';

const RUN_MODEL = 'llama-3.1-8b-instruct';
const OTHER_MODEL = 'qwen2.5-14b-instruct';
/** fixtures/scenarios.json. */
const SLOW = 'make a classifier-slow note';
const FAILS = 'make a classifier-fail note';
/** Two commands whose check is slow on the run's own model and answers at
 * once on the other. */
const TWO_SLOW_HERE = 'make two classifier-main-slow notes';
const DELEGATED = 'delegate a classifier-slow job';

describe('a permission check a person can watch, answer, stop and move', () => {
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
    // A case that failed with a sheet open must not take the rest with it.
    for (const close of ['permissionCheck.change.cancel', 'subagent.close', 'subagent.list.close']) {
      if (await isVisible(close).catch(() => false)) await closeSheet(close).catch(() => undefined);
    }
    // Nor may its run: a check nobody ends keeps the one model slot.
    if (await isVisible('composer.stop').catch(() => false)) await byTestId('composer.stop').click().catch(() => undefined);
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await resetSandboxSettings();
  });

  async function autoRun(prompt: string): Promise<string> {
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.auto');
    return sendInNewRun(creds, prompt);
  }

  /** A run whose command is being checked, with the check ready to open. */
  async function checking(prompt: string, model = RUN_MODEL): Promise<string> {
    const conversationId = await autoRun(prompt);
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.model', `Checking with ${model}`, 30_000);
    return conversationId;
  }

  /** What a check's bar first reads, in seconds; asked again only while there
   * is no figure to read, as in a panel still sliding in. */
  async function checkedFor(bar: string): Promise<number> {
    let seconds = Number.NaN;
    await browser.waitUntil(
      async () => {
        seconds = elapsedSeconds(await byTestId(`${bar}.elapsed`).getText().catch(() => ''));
        return !Number.isNaN(seconds);
      },
      { timeout: 10_000, interval: 200, timeoutMsg: `${bar} never said how long the check has taken` },
    );
    return seconds;
  }

  const checksOf = async (conversationId: string) =>
    (await listSubAgents(creds, conversationId)).filter((s) => s.role === 'check');

  it('opens from the bar as a transcript, thinking aloud, and Allow there runs the command', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await checking(SLOW);
    await waitForTextIn('permissionCheck.summary', 'touch classifier-slow-note.txt');
    await waitForVisible('permissionCheck.stop');
    await shot('permission-check-bar');
    await browser.waitUntil(async () => (await checkedFor('permissionCheck')) >= 8, {
      timeout: 30_000,
      timeoutMsg: 'the check never read eight seconds',
    });

    await tap('permissionCheck.open');
    await waitForVisible('subagent.panel');
    await waitForFreshTextCaseless('subagent.eyebrow', 'Permission check');
    await waitForVisible('subagent.check.bar');
    // Counted from the check's start, not from when this bar appeared.
    expect(await checkedFor('subagent.check')).toBeGreaterThanOrEqual(8);
    // The same question once: the bar under the thread is behind the panel.
    await expectNeverPresent(['permissionCheck.bar', 'subagent.check.stop']);
    await shot('permission-check-panel');
    await tap('subagent.check.allow');

    await waitForRunDone(creds, conversationId, 60_000);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'asked', answer: 'allowed', outcome: 'answered' } });
    await closeSheet('subagent.close');
    await waitForAbsent('subagent.panel', 10_000);
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, "Answered before auto mode's check had decided · you allowed it");
  });

  it('is in the sub-agents list under its own heading, and Deny from the bar ends it', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await checking(SLOW);
    const [check] = await checksOf(conversationId);
    await openSubAgentList();
    await waitForFreshText(`subagent.list.${check.conversation_id}.title`, 'touch classifier-slow-note.txt');
    await shot('permission-check-list');
    await tap(`subagent.list.${check.conversation_id}`);
    await waitForVisible('subagent.check.bar', 20_000);
    await closeSheet('subagent.close');
    await waitForVisible('permissionCheck.bar', 20_000);

    await tap('permissionCheck.deny');
    await waitForAbsent('permissionCheck.bar', 20_000);
    await waitForRunDone(creds, conversationId, 60_000);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: false, output: 'User denied this tool call.', permission: { answer: 'denied' } });
    await openSubAgentList();
    // Over now, so in the checks' own section and not among the sub-agents.
    await waitForFreshTextCaseless('subagent.list.checks.title', 'Permission checks · 1');
    await waitForFreshText(`subagent.list.${check.conversation_id}.status`, 'Stopped');
    await expectNeverPresent(['subagent.list.finished']);
    await closeSheet('subagent.list.close');
  });

  it('asks the person when they stop it, and moves this chat to another model from then on', async function () {
    this.timeout(4 * 60_000);
    const conversationId = await checking(TWO_SLOW_HERE);
    await tap('permissionCheck.stop');
    await waitForVisible('agent.permission.bar', 30_000);
    await waitForTextIn('agent.permission.checkNote', 'was stopped, so it is asking you');
    await waitForTextIn('agent.permission.checkedBy', `It was checking with ${RUN_MODEL}`);
    await waitForVisible('agent.permission.retry');
    await shot('permission-check-stopped');

    await tap('agent.permission.change');
    await waitForVisible('permissionCheck.change.pick', 20_000);
    await waitForFreshText('permissionCheck.change.defaultModel', "My saved setting (the run's own model)");
    await tap('permissionCheck.change.pick');
    await waitForVisible('models.search');
    await tap(`models.row.${OTHER_MODEL}`);
    await waitForFreshText('permissionCheck.change.model', OTHER_MODEL, 20_000);
    await scrollTo('permissionCheck.change.effort.Medium');
    await tap('permissionCheck.change.effort.Medium');
    await shot('permission-check-change');
    await tap('permissionCheck.change.retry');

    // Both commands: this one again, and the next without anybody being asked.
    await waitForRunDone(creds, conversationId, 90_000);
    const results = await getToolResults(creds, conversationId);
    expect(results.map((r) => [r.ok, r.permission?.by, r.permission?.model])).toEqual([
      [true, 'classifier', OTHER_MODEL],
      [true, 'classifier', OTHER_MODEL],
    ]);
    await waitForFreshText(`chat.toolCall.checkedBy.${results[1].call_id}`, `Checked by ${OTHER_MODEL} · thinking on`);
    expect((await checksOf(conversationId)).map((c) => c.status).sort()).toEqual(['cancelled', 'complete', 'complete']);

    // Another chat still uses the saved setting.
    const other = await checking(TWO_SLOW_HERE, RUN_MODEL);
    await tap('permissionCheck.deny');
    await waitForFreshText('permissionCheck.summary', 'classifier-main-slow-2', 30_000);
    await tap('permissionCheck.deny');
    await waitForRunDone(creds, other, 60_000);
  });

  it('is moved while it still works, without stopping it first', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await checking(TWO_SLOW_HERE);
    await tap('permissionCheck.change');
    await waitForVisible('permissionCheck.change.pick', 20_000);
    await tap('permissionCheck.change.pick');
    await waitForVisible('models.search');
    await tap(`models.row.${OTHER_MODEL}`);
    await waitForFreshText('permissionCheck.change.model', OTHER_MODEL, 20_000);
    await tap('permissionCheck.change.retry');
    await waitForRunDone(creds, conversationId, 90_000);
    const results = await getToolResults(creds, conversationId);
    expect(results.map((r) => r.permission?.model)).toEqual([OTHER_MODEL, OTHER_MODEL]);
  });

  it('offers a retry when it fails, and asks again when that fails too', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(FAILS);
    await waitForVisible('agent.permission.bar', 60_000);
    await waitForTextIn('agent.permission.checkNote', 'The mock could not answer the check.');
    await shot('permission-check-failed');
    await tap('agent.permission.retry');
    await browser.waitUntil(async () => (await checksOf(conversationId)).filter((c) => c.status === 'error').length === 2, {
      timeout: 30_000,
      timeoutMsg: 'the retry never made a second check',
    });
    await waitForVisible('agent.permission.retry', 20_000);
    await tap('agent.permission.allow');
    await waitForRunDone(creds, conversationId, 60_000);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'asked', answer: 'allowed', outcome: 'error' } });
  });

  it('is still there, and still takes an answer, after the app is loaded afresh', async function () {
    this.timeout(4 * 60_000);
    const conversationId = await checking(SLOW);
    await relaunchApp();
    await waitForVisible('composer.input', 60_000);
    await goToSurface('agent');
    await selectThread(conversationId, 'agent');
    await waitForVisible('permissionCheck.bar', 60_000);
    await waitForTextIn('permissionCheck.model', `Checking with ${RUN_MODEL}`);
    await shot('permission-check-after-reload');
    await tap('permissionCheck.allow');
    await waitForRunDone(creds, conversationId, 60_000);
    expect((await getToolResults(creds, conversationId))[0]).toMatchObject({ ok: true, permission: { answer: 'allowed' } });
  });

  it('of a sub-agent\'s command says whose it is, and the answer reaches the sub-agent', async function () {
    this.timeout(4 * 60_000);
    const conversationId = await checking(DELEGATED);
    await waitForTextIn('permissionCheck.source', 'Slowly checked job');
    await shot('permission-check-subagent');
    const child = (await listSubAgents(creds, conversationId)).find((s) => s.role !== 'check');
    if (!child) throw new Error('the run started no sub-agent');
    await tap('permissionCheck.deny');
    await waitForRunDone(creds, conversationId, 90_000);
    expect((await getToolResults(creds, child.conversation_id))[0]).toMatchObject({ ok: false, permission: { answer: 'denied', outcome: 'answered' } });
  });
});
