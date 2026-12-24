/**
 * The model and effort chosen for each review (Settings, Approvals &
 * progress): the permission check and the progress review each keep their
 * own, apart from the sub-agents' model, and what is chosen is what makes the
 * next one. The card says which model that was, so a change can be seen to
 * have worked.
 */
import { browser } from '@wdio/globals';
import { apiToken, provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { expectNeverPresent, platform, scrollTo, tap, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  REVIEW_STUCK_PROMPT,
  closeThreadKeyboard,
  getToolResults,
  goToSurface,
  listConversations,
  openSettings,
  patchPrefs,
  patchSandboxSettings,
  resetSandboxSettings,
  revealInSettings,
  scrollThreadBackTo,
  sendInNewRun,
  sendMessage,
  signIn,
  startNewAgentRun,
  startNewThread,
  waitForRunDone,
} from '../helpers/app.ts';
import { BASE_URL } from '../../scripts/standup.ts';

/** The mock's two models: the first is what a new run uses and takes graded
 * levels; the second only thinks or does not. */
const RUN_MODEL = 'llama-3.1-8b-instruct';
const OTHER_MODEL = 'qwen2.5-14b-instruct';

describe('choosing the model and effort of a review', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionAdmin();
    await resetSandboxSettings();
    // With the network on, auto mode checks each command that is not read-only.
    await patchSandboxSettings({ allowNetwork: true });
    await provisionUser(creds);
    await signIn(creds);
    // A run's counters tick, and UiAutomator2 otherwise waits for each to stop.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await resetSandboxSettings();
  });

  async function pref(key: string): Promise<unknown> {
    const res = await fetch(`${BASE_URL}/v1/prefs`, { headers: { authorization: `Bearer ${await apiToken(creds)}` } });
    if (!res.ok) throw new Error(`[e2e] GET prefs failed (${String(res.status)})`);
    return ((await res.json()) as Record<string, unknown>)[key];
  }

  async function saved(key: string, value: unknown): Promise<void> {
    await browser.waitUntil(async () => (await pref(key)) === value, {
      timeout: 10_000,
      interval: 250,
      timeoutMsg: `expected ${key} to be saved as ${JSON.stringify(value)}`,
    });
  }

  async function openPage(): Promise<void> {
    await openSettings();
    await revealInSettings('settings.nav.checkins');
    await tap('settings.nav.checkins');
    await waitForVisible('checkins.permissionCheck');
  }

  async function checkedRun(prompt: string): Promise<{ call_id: string }> {
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.auto');
    const conversationId = await sendInNewRun(creds, prompt);
    await waitForRunDone(creds, conversationId);
    const [result] = await getToolResults(creds, conversationId);
    return result;
  }

  it('checks on the run\'s own model, asked not to think, until something is chosen', async function () {
    this.timeout(3 * 60_000);
    const result = await checkedRun('make a checked note');
    await waitForFreshText(`chat.toolCall.checkedBy.${result.call_id}`, `Checked by ${RUN_MODEL} · thinking off`);
  });

  it('saves a model and effort for the permission check, and leaves the other two settings alone', async function () {
    this.timeout(2 * 60_000);
    await openPage();
    await waitForTextIn('settings.permissionCheck.defaultModel', "The run's own model");
    await scrollTo('settings.permissionCheck.effort.default');
    await waitForTextIn('settings.permissionCheck.effort.default', 'Lowest');
    await tap('settings.permissionCheck.pick');
    await waitForVisible('models.search');
    await tap(`models.row.${OTHER_MODEL}`);
    await saved('permissionCheckModel', OTHER_MODEL);
    await waitForFreshText('settings.permissionCheck.model', OTHER_MODEL);
    // The effort chips are now this model's own: on or off, no levels. (A
    // chip is a pressable, which has no text of its own on Android.)
    await scrollTo('settings.permissionCheck.effort.Medium');
    await expectNeverPresent(['settings.permissionCheck.effort.High']);
    await waitForTextIn('settings.permissionCheck.effort.Medium', 'On');
    await tap('settings.permissionCheck.effort.Medium');
    await saved('permissionCheckEffort', 'Medium');
    await shot('reviewer-choice-permission-check');
    expect(await pref('progressReviewModel')).toBeNull();
    expect(await pref('subagentModel')).toBeNull();
  });

  it('makes the next check on that model at that effort, and says so on the card', async function () {
    this.timeout(3 * 60_000);
    const result = await checkedRun('make a checked note');
    await waitForFreshText(`chat.toolCall.checkedBy.${result.call_id}`, `Checked by ${OTHER_MODEL} · thinking on`);
    await shot('reviewer-choice-card');
  });

  it('names the model on the approval when the check asks', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.mode.auto');
    const conversationId = await sendInNewRun(creds, 'make a classifier-ask note');
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.checkedBy', `Checked by ${OTHER_MODEL} · thinking on`);
    await shot('reviewer-choice-asked');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
  });

  it('saves a model for the progress review, and leaves the sub-agents\' alone', async () => {
    await openPage();
    await scrollTo('settings.progressReviewer.pick');
    await tap('settings.progressReviewer.pick');
    await waitForVisible('models.search');
    await tap(`models.row.${OTHER_MODEL}`);
    await saved('progressReviewModel', OTHER_MODEL);
    await scrollTo('settings.progressReviewer.effortHelp');
    await shot('reviewer-choice-progress-review');
    expect(await pref('subagentModel')).toBeNull();
  });

  it('makes the next progress review on that model, and says so on its card', async () => {
    await patchPrefs(creds, { progressCheckSteps: 3 });
    await goToSurface('chat');
    await startNewThread('chat');
    await sendMessage(REVIEW_STUCK_PROMPT);
    await closeThreadKeyboard();
    await waitForFreshText('progress.note.reason', 'Progress check', 90_000);
    const [conversation] = await listConversations(creds);
    await waitForRunDone(creds, conversation.id);
    const token = await apiToken(creds);
    const res = await fetch(`${BASE_URL}/v1/conversations/${conversation.id}/reviews`, { headers: { authorization: `Bearer ${token}` } });
    const { reviews } = (await res.json()) as { reviews: { id: string; model: string | null }[] };
    const byIt = reviews.find((r) => r.model === OTHER_MODEL);
    if (!byIt) throw new Error(`no review was made by the chosen model: ${JSON.stringify(reviews.map((r) => r.model))}`);
    await scrollThreadBackTo(`review.card.${byIt.id}.open`);
    await waitForTextIn(`review.card.${byIt.id}`, OTHER_MODEL);
    await shot('reviewer-choice-review-card');
  });

  it('goes back to the run\'s own model', async function () {
    this.timeout(3 * 60_000);
    await openPage();
    await scrollTo('settings.permissionCheck.runModel');
    await tap('settings.permissionCheck.runModel');
    await saved('permissionCheckModel', null);
    await scrollTo('settings.permissionCheck.effort.default');
    await tap('settings.permissionCheck.effort.default');
    await saved('permissionCheckEffort', null);
    const result = await checkedRun('make a checked note');
    await waitForFreshText(`chat.toolCall.checkedBy.${result.call_id}`, `Checked by ${RUN_MODEL} · thinking off`);
  });
});
