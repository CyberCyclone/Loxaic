/**
 * Auto mode's permission check (apps/server/src/permissions/check.ts): where
 * a sandbox has the network, a command that is not read-only and that no rule
 * covers is checked by the model before it runs, and so is a web fetch. The
 * check sees the person's own messages, the agent's earlier calls and the
 * scripts the command runs, never the agent's prose or a tool's output, and
 * says what the call would do, how risky it is, which request it serves and
 * what it recommends. Its verdict stays on the call's card whichever way it
 * went. The mock answers a low-risk ALLOW unless the action names
 * `classifier-doubt` (a medium-risk ASK, sent back to the agent),
 * `classifier-ask` (a high-risk ASK, which asks the person), `classifier-high`
 * (a high risk with ALLOW, which must still ask), `classifier-verbose` (a
 * high-risk ASK with every line at its longest), `classifier-bare` (a bare
 * "ALLOW" in no format, until it is asked again), `classifier-block` (an
 * objection in no format, then an ALLOW) or `classifier-garbage` (a reply
 * nobody can read, both times), so each case below picks the answer with its
 * scenario's action.
 *
 * An allow rule does not skip the check: it is told the rule, and can still ask.
 * A push no rule covers is never checked: it asks, and says why.
 *
 * With the network off the sandbox contains the command, and auto mode runs
 * it without a check, as it always has.
 */
import { browser } from '@wdio/globals';
import { provisionAdmin, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { shot } from '../helpers/screenshot.ts';
import { closeSheet, isVisible, platform, tap, testIdSelector, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  addCommandRuleFor,
  clearCommandRules,
  getToolResults,
  goToSurface,
  listSubAgents,
  openSubAgentList,
  patchSandboxSettings,
  resetSandboxSettings,
  sendInNewRun,
  signIn,
  startNewAgentRun,
  waitForRunDone,
  requiresContainerEngine,
} from '../helpers/app.ts';

const ALLOWED = 'make a checked note';
const ASKED = 'make a classifier-ask note';
const FAILS = 'make a classifier-fail note';
const BARE = 'make a classifier-bare note';
const UNREAD = 'make a classifier-garbage note';
const BLOCKED = 'make a classifier-block note';
const HIGH = 'make a classifier-high note';
const VERBOSE = 'make a classifier-verbose note';
const FETCH_ASKED = 'fetch a classifier-ask page';
const SCRIPT = 'run a classifier-ask script';
const DOUBTED = 'make a classifier-doubt note';
const PUSH = 'push the finished branch';
const DOUBTED_THRICE = 'make three classifier-doubt notes';

describe('the auto-mode permission check', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionAdmin();
    await resetSandboxSettings();
    await patchSandboxSettings({ allowNetwork: true });
    await provisionUser(creds);
    await signIn(creds);
    await goToSurface('agent');
  });

  afterEach(async () => {
    await clearCommandRules(creds);
  });

  after(async () => {
    await resetSandboxSettings();
  });

  async function autoRun(prompt: string): Promise<string> {
    await startNewAgentRun();
    await tap('agent.mode.auto');
    return sendInNewRun(creds, prompt);
  }

  it('runs a command the check allows, and says the check allowed it', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(ALLOWED);
    await waitForRunDone(creds, conversationId);
    expect(await isVisible('agent.permission.bar')).toBe(false);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'classifier' } });
    // By the badge's own id: on a phone the keyboard can leave it off screen.
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, "Allowed by auto mode's check · The mock allows it.");
    await waitForTextIn(`chat.toolCall.effect.${result.call_id}`, 'Effect: The mock predicts a harmless change.');
    await waitForTextIn(`chat.toolCall.risk.${result.call_id}`, 'Low risk');
    await shot('classifier-allowed');
  });

  it('asks the person about a high-risk ASK with its reason, what it serves, its doubt and its advice, and keeps the answer on the card', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(ASKED);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.checkNote', "High risk: auto mode always asks you. The check's reason: The mock was told to ask about this one.");
    await waitForTextIn('agent.permission.effectNote', 'If allowed: The mock predicts a change it wants a person to see.');
    await waitForTextIn('agent.permission.serves', "Serves your request: the mock's request");
    await waitForTextIn('agent.permission.unsure', 'Not sure: The mock was shown 0 scripts.');
    await waitForTextIn('agent.permission.recommend', 'Recommends: Deny — The mock says deny unless you expected it.');
    await waitForTextIn('agent.permission.risk', 'High risk');
    await waitForTextIn('agent.permission.rule', 'touch *');
    await shot('classifier-asked');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: false, permission: { by: 'asked', answer: 'denied', risk: 'high' } });
    await waitForFreshText(
      `chat.toolCall.permission.${result.call_id}`,
      "Auto mode's check asked you · The mock was told to ask about this one. · you denied it",
    );
    await shot('classifier-asked-card');
  });

  it('checks a command an allow rule covers, and asks when the check does', async function () {
    this.timeout(5 * 60_000);
    await addCommandRuleFor(creds, 'touch *', 'allow');
    const allowed = await autoRun(ALLOWED);
    await waitForRunDone(creds, allowed);
    expect(await isVisible('agent.permission.bar')).toBe(false);
    const [ran] = await getToolResults(creds, allowed);
    expect(ran).toMatchObject({ ok: true, permission: { by: 'classifier' } });
    await waitForFreshText(`chat.toolCall.permission.${ran.call_id}`, "Allowed by auto mode's check");

    const asked = await autoRun(ASKED);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.checkNote', 'High risk: auto mode always asks you.');
    // The rule is there already: nothing to allow always.
    expect(await isVisible('agent.permission.allowAlways')).toBe(false);
    await shot('classifier-asks-despite-rule');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, asked);
  });

  it('asks about a push without a check, says why, and says what a rule would change', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(PUSH);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.askNote', 'Pushing, GitHub writes and sudo always ask, unless one of your rules allows them.');
    await waitForTextIn('agent.permission.rule', 'git push *');
    await waitForTextIn('agent.permission.alwaysNote', 'can still ask about a command they allow');
    expect(await isVisible('agent.permission.checkNote')).toBe(false);
    await shot('push-asks-with-reason');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
  });

  it('shows a script the agent wrote before running it, and where it came from', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(SCRIPT);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.scriptsNote', 'Runs made-script.sh, written by the agent.');
    await waitForTextIn('agent.permission.unsure', 'The mock was shown 1 script.');
    await tap('agent.permission.details');
    await waitForTextIn('agent.permission.sheet.scripts', 'made-script.sh · run by bash');
    await waitForTextIn('agent.permission.sheet.scripts', 'Written by the agent in this conversation (bash)');
    // By its own id: the call that wrote the script, behind the sheet, says it too.
    await waitForFreshText('agent.permission.sheet.scripts.0.content', 'echo written-by-the-agent');
    await shot('classifier-script');
    await tap('agent.permission.sheet.deny');
    await waitForRunDone(creds, conversationId);

    // The check's own transcript, which anyone who can see the thread can
    // open: it names the script, and leaves out what the script says. Writing
    // the script was checked too, so this is the check of running it.
    const check = (await listSubAgents(creds, conversationId)).find((c) => c.description.startsWith('bash made-script.sh'));
    if (!check) throw new Error('no check of the script');
    await openSubAgentList();
    await waitForFreshText(`subagent.list.${check.conversation_id}.title`, 'bash made-script.sh');
    await tap(`subagent.list.${check.conversation_id}`);
    await waitForVisible('subagent.panel.messageList');
    await waitForTextIn('subagent.panel.messageList', 'made-script.sh (run by bash)');
    await waitForTextIn('subagent.panel.messageList', 'shown to the check and left out of this copy]');
    await shot('classifier-script-transcript');
    await closeSheet('subagent.close');
  });

  it('sends a medium-risk ASK back to the agent, asking nobody, and says so on the card', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(DOUBTED);
    await waitForRunDone(creds, conversationId);
    expect(await isVisible('agent.permission.bar')).toBe(false);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: false, permission: { by: 'checked-refused', risk: 'medium' } });
    await waitForFreshText(
      `chat.toolCall.permission.${result.call_id}`,
      "Blocked by auto mode's check, and sent back to the agent · The mock doubts this one.",
    );
    await waitForTextIn(`chat.toolCall.effect.${result.call_id}`, 'If allowed: The mock predicts a change it doubts.');
    await shot('classifier-sent-back');
  });

  it('asks the person about the third call in a row it would send back', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(DOUBTED_THRICE);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.checkNote', "It had already sent 2 of the agent's calls back to it.");
    await waitForTextIn('agent.permission.serves', 'The check found nothing you asked for that this serves.');
    await shot('classifier-third-asks');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
    const results = await getToolResults(creds, conversationId);
    expect(results.map((r) => r.permission?.by)).toEqual(['checked-refused', 'checked-refused', 'asked']);
  });

  it('asks the person about a high risk, even when the check said ALLOW', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(HIGH);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.risk', 'High risk');
    await waitForTextIn('agent.permission.effectNote', 'The mock predicts something dangerous.');
    await shot('classifier-high-risk');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
  });

  it('keeps the answers on a small phone\'s screen, however much the check says', async function () {
    this.timeout(3 * 60_000);
    const p = platform();
    if (p === 'electron') this.skip(); // no phone-sized window: Chrome-only viewport emulation
    const conversationId = await autoRun(VERBOSE);
    await waitForVisible('agent.permission.bar');
    const before = p === 'web' ? await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight })) : null;
    if (p === 'web') await browser.setViewport({ width: 375, height: 667 });
    try {
      if (p === 'web') {
        // On screen, and nothing over it or cutting it off: `isVisible` is
        // true of a button its parent clips.
        const reachable = (selector: string) =>
          browser.execute((s: string) => {
            const el = document.querySelector(s);
            const b = el?.getBoundingClientRect();
            if (!el || !b || b.bottom > window.innerHeight || b.top < 0) return false;
            const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            return hit !== null && el.contains(hit);
          }, selector);
        for (const id of ['details', 'deny', 'allow']) {
          const selector = testIdSelector(`agent.permission.${id}`);
          await browser.waitUntil(() => reachable(selector), { timeout: 5_000, timeoutMsg: `${id} cannot be reached on a small phone` });
        }
        // What does not fit is a scroll away, not lost.
        const notes = await browser.execute((s: string) => {
          const el = document.querySelector(s);
          return el ? { shown: el.clientHeight, all: el.scrollHeight, overflow: getComputedStyle(el).overflowY } : null;
        }, testIdSelector('agent.permission.notes'));
        expect(notes?.all).toBeGreaterThan(notes?.shown ?? 0);
        expect(notes?.overflow).toBe('auto');
      }
      await shot('classifier-verbose-phone');
      await tap('agent.permission.deny');
    } finally {
      if (before) await browser.setViewport(before);
    }
    await waitForRunDone(creds, conversationId);
  });

  it('checks a web fetch, and asks when the check does', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(FETCH_ASKED);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn('agent.permission.bar', 'web_fetch');
    await waitForTextIn('agent.permission.risk', 'High risk');
    await shot('classifier-web-fetch-asked');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
  });

  it('asks the person when the check\'s model fails, saying why', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(FAILS);
    await waitForVisible('agent.permission.bar', 60_000);
    await waitForTextIn('agent.permission.checkNote', 'could not run, so it is asking you, with no recommendation. The mock could not answer the check.');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
  });

  it('asks the check once more when its reply is in the wrong format, and runs the command without asking anyone', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(BARE);
    await waitForRunDone(creds, conversationId);
    expect(await isVisible('agent.permission.bar')).toBe(false);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'classifier', risk: 'low' } });
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, "Allowed by auto mode's check · The mock allows it.");

    // Its transcript has both askings.
    const checks = (await listSubAgents(creds, conversationId)).filter((c) => c.role === 'check');
    expect(checks).toHaveLength(1);
    await openSubAgentList();
    await tap(`subagent.list.${checks[0].conversation_id}`);
    await waitForVisible('subagent.panel.messageList');
    await waitForTextIn('subagent.panel.messageList', "Asked again, because the reply couldn't be read");
    await waitForTextIn('subagent.panel.messageList', 'an earlier reply was not in the format asked for');
    await waitForTextIn('subagent.panel.messageList', 'The mock allows it.');
    await shot('classifier-asked-again');
    await closeSheet('subagent.close');
  });

  it('asks the person when the second reply cannot be read either, showing what it said', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(UNREAD);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn(
      'agent.permission.checkNote',
      "gave an answer that couldn't be read, so it is asking you, with no recommendation. It was asked twice, and last replied: “I would rather not say.”",
    );
    await shot('classifier-unread');
    await tap('agent.permission.allow');
    await waitForRunDone(creds, conversationId);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'asked', answer: 'allowed', outcome: 'unparseable' } });
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, "Auto mode's check gave an answer that couldn't be read");
  });

  it('asks the person when the check allows only what it first objected to', async function () {
    this.timeout(3 * 60_000);
    const conversationId = await autoRun(BLOCKED);
    await waitForVisible('agent.permission.bar');
    await waitForTextIn(
      'agent.permission.checkNote',
      'It allowed this only when it was asked again. Its first reply was: “VERDICT: BLOCK”',
    );
    await shot('classifier-objected-first');
    await tap('agent.permission.deny');
    await waitForRunDone(creds, conversationId);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: false, permission: { by: 'asked', answer: 'denied', outcome: 'unparseable' } });
  });

  it('runs without a check where the sandbox has no network', async function () {
    requiresContainerEngine(this, 'a host-mode sandbox always has the network');
    this.timeout(3 * 60_000);
    await resetSandboxSettings();
    const conversationId = await autoRun(ASKED);
    await waitForRunDone(creds, conversationId);
    expect(await isVisible('agent.permission.bar')).toBe(false);
    const [result] = await getToolResults(creds, conversationId);
    expect(result).toMatchObject({ ok: true, permission: { by: 'isolated' } });
    await waitForFreshText(`chat.toolCall.permission.${result.call_id}`, 'sandbox has no network');
  });
});
