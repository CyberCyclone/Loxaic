/**
 * With "New agents run on this computer" on, a new agent conversation on the
 * desktop starts in a new folder in this computer's Loxaic folder, run
 * directly, instead of on the server. Each conversation gets its own folder;
 * switching it off brings back the server.
 *
 * The Loxaic folder here is the harness's E2E_WORK_DIR, seeded in
 * scripts/electron-env.ts with the switch off, as every other spec expects.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { E2E_WORK_DIR } from '../../../scripts/electron-env.ts';
import { provisionUser, uniqueCreds } from '../../helpers/auth.ts';
import { shot } from '../../helpers/screenshot.ts';
import { isSwitchOn, tap, waitForTextIn, waitForVisible } from '../../helpers/selectors.ts';
import {
  closeSettingsPanel,
  goToSurface,
  listConversations,
  MOCK_TOOL_DONE,
  openThisDeviceSettings,
  sendMessage,
  signIn,
  startNewAgentRun,
  TOOL_PROMPT,
  waitForRunDone,
} from '../../helpers/app.ts';

/** The folders made in the Loxaic folder so far. */
function madeFolders(): string[] {
  return readdirSync(E2E_WORK_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

async function setNewAgentsHere(on: boolean): Promise<void> {
  await openThisDeviceSettings();
  if ((await isSwitchOn('settings.device.newAgentsHere')) !== on) await tap('settings.device.newAgentsHere');
  await browser.waitUntil(async () => (await isSwitchOn('settings.device.newAgentsHere')) === on, {
    timeout: 10_000,
    timeoutMsg: 'the switch did not move',
  });
  await closeSettingsPanel();
}

async function runToolInNewAgent(creds: { email: string; password: string }): Promise<void> {
  await startNewAgentRun();
  await waitForTextIn('agent.workspace.button', 'new folder in', 20_000);
  await tap('agent.mode.manual');
  await sendMessage(TOOL_PROMPT);
  await waitForVisible('agent.permission.bar');
  await tap('agent.permission.allow');
  await waitForTextIn('chat.messageList', MOCK_TOOL_DONE);
  const [conversation] = await listConversations(creds);
  await waitForRunDone(creds, conversation.id);
}

describe('new agents on this computer', () => {
  const creds = uniqueCreds();

  before(async function () {
    this.timeout(60_000);
    await provisionUser(creds);
    await signIn(creds);
  });

  after(async () => {
    await setNewAgentsHere(false).catch(() => undefined);
  });

  it('starts each new agent in its own new folder in the Loxaic folder', async function () {
    this.timeout(4 * 60_000);
    await setNewAgentsHere(true);
    await shot('settings-new-agents-here');
    await goToSurface('agent');

    const before = madeFolders();
    await runToolInNewAgent(creds);
    const first = madeFolders().filter((f) => !before.includes(f));
    expect(first).toHaveLength(1);
    // The mock agent's write landed there: on this machine, in that folder.
    const written = path.join(E2E_WORK_DIR, first[0], 'notes.txt');
    expect(existsSync(written)).toBe(true);
    expect(readFileSync(written, 'utf8')).toBe('written by the mock agent\n');
    await shot('agent-default-local');

    await runToolInNewAgent(creds);
    const second = madeFolders().filter((f) => !before.includes(f) && !first.includes(f));
    expect(second).toHaveLength(1);
  });

  it('goes back to the server when switched off', async function () {
    this.timeout(60_000);
    await setNewAgentsHere(false);
    await goToSurface('agent');
    await startNewAgentRun();
    await waitForTextIn('agent.workspace.button', 'Empty workspace', 20_000);
  });
});
