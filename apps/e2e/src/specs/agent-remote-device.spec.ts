/**
 * Starting an agent on one of your own desktops from somewhere else (the web
 * app here, standing in for a phone): it runs in a new folder in that
 * desktop's Loxaic folder, and nowhere else on its disk. The desktop is a real
 * executor process signed in with its own session (helpers/desktopExecutor.ts),
 * so to the server this browser is another device.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BASE_URL } from '../../scripts/standup.ts';
import { apiToken, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { startDesktopExecutor, type DesktopExecutor } from '../helpers/desktopExecutor.ts';
import { shot } from '../helpers/screenshot.ts';
import { isVisible, tap, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  goToSurface,
  listConversations,
  MOCK_TOOL_DONE,
  sendMessage,
  signIn,
  startNewAgentRun,
  TOOL_PROMPT,
  waitForRunDone,
} from '../helpers/app.ts';

describe('an agent on one of your desktops, started from another device', () => {
  const creds = uniqueCreds();
  const stranger = uniqueCreds();
  let base: string;
  let loxaic: string;
  let elsewhere: string;
  let desktop: DesktopExecutor;

  before(async function () {
    this.timeout(90_000);
    await provisionUser(creds);
    await provisionUser(stranger);
    base = mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-remote-'));
    loxaic = path.join(base, 'Loxaic');
    elsewhere = path.join(base, 'code');
    mkdirSync(loxaic);
    mkdirSync(elsewhere);
    desktop = await startDesktopExecutor({
      token: await apiToken(creds),
      name: 'E2E Workstation',
      node: { available: false, enabled: false },
      apply: false,
      folders: { roots: [loxaic, elsewhere], defaultFolder: loxaic },
    });
    await signIn(creds);
  });

  after(async () => {
    await desktop.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('runs in a new folder in that desktop’s Loxaic folder', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await tap('agent.workspace.button');
    await waitForVisible('agent.workspace.dialog');
    await tap('agent.workspace.local');
    await tap(`agent.workspace.executor.${desktop.id}`);
    await waitForVisible('agent.workspace.newFolder');
    // From here only the Loxaic folder is offered, and no folder picker.
    await waitForVisible('agent.workspace.remoteFolders');
    expect(await isVisible(`agent.workspace.root.${encodeURIComponent(elsewhere)}`)).toBe(false);
    expect(await isVisible('agent.workspace.pickDirectory')).toBe(false);
    await tap('agent.workspace.newFolder');
    await shot('agent-remote-device-chooser');
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', 'new folder in', 10_000);

    await tap('agent.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('agent.permission.bar');
    await tap('agent.permission.allow');
    await waitForTextIn('chat.messageList', MOCK_TOOL_DONE);
    const [conversation] = await listConversations(creds);
    await waitForRunDone(creds, conversation.id);

    const made = readdirSync(loxaic);
    expect(made).toHaveLength(1);
    const written = path.join(loxaic, made[0], 'notes.txt');
    expect(existsSync(written)).toBe(true);
    expect(readFileSync(written, 'utf8')).toBe('written by the mock agent\n');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('refuses another folder on that desktop to a request from another device', async () => {
    const res = await fetch(`${BASE_URL}/v1/conversations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await apiToken(creds)}` },
      body: JSON.stringify({ kind: 'agent', workspace: { kind: 'local', executorId: desktop.id, path: elsewhere } }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('Loxaic folder');
  });

  it('never offers that desktop to anyone else', async () => {
    const res = await fetch(`${BASE_URL}/v1/executors`, { headers: { authorization: `Bearer ${await apiToken(stranger)}` } });
    expect(((await res.json()) as { id: string }[]).map((e) => e.id)).not.toContain(desktop.id);
  });
});
