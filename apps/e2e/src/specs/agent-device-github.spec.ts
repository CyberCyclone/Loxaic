/**
 * A GitHub repository in one of your desktops' Loxaic folder, started from
 * another device (the web app here, standing in for a phone).
 *
 * The desktop is a real executor process (helpers/desktopExecutor.ts) with a
 * git login of its own: its git is pointed at the harness's bare repositories
 * (`insteadOf`), the way a person's machine has Git Credential Manager or
 * `gh auth`. The clone, the folder, the branch and the second-start question
 * ("work in the copy that is there, or clone a new one?") are all real; what
 * is asserted is read from the desktop's disk.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_SERVER_DIR } from '../../scripts/standup.ts';
import { VALID_TOKEN } from '../../scripts/mock-github.ts';
import { toWirePath } from '../../../server/src/executor/paths.ts';
import { apiToken, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { startDesktopExecutor, type DesktopExecutor } from '../helpers/desktopExecutor.ts';
import { shot } from '../helpers/screenshot.ts';
import { byTestId, isVisible, scrollTo, tap, waitForFreshText, waitForTextIn, waitForVisible } from '../helpers/selectors.ts';
import {
  connectGithub,
  goToSurface,
  MOCK_TOOL_DONE,
  sendInNewRun,
  sendMessage,
  signIn,
  startNewAgentRun,
  TOOL_PROMPT,
  waitForRunDone,
} from '../helpers/app.ts';

/** e2e/bugfix-app in the mock GitHub's repository list. */
const BUGFIX_APP = 1;

/** Opens the chooser on the desktop's "A GitHub repository" and picks bugfix-app. */
async function chooseRepoOn(desktop: DesktopExecutor): Promise<void> {
  await tap('agent.workspace.button');
  await waitForVisible('agent.workspace.dialog');
  await tap('agent.workspace.local');
  await tap(`agent.workspace.executor.${desktop.id}`);
  await waitForVisible('agent.workspace.deviceRepo');
  await tap('agent.workspace.deviceRepo');
  await waitForVisible(`agent.workspace.repo.${String(BUGFIX_APP)}`);
  await tap(`agent.workspace.repo.${String(BUGFIX_APP)}`);
}

/** Runs the mock's file-writing tool once, in a new agent run. */
async function writeNotes(creds: { email: string; password: string }): Promise<void> {
  await tap('agent.mode.manual');
  const id = await sendInNewRun(creds, TOOL_PROMPT);
  await waitForVisible('agent.permission.bar');
  await tap('agent.permission.allow');
  await waitForTextIn('chat.messageList', MOCK_TOOL_DONE);
  await waitForRunDone(creds, id);
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

describe('a GitHub repository on one of your desktops, started from another device', () => {
  const creds = uniqueCreds();
  let base: string;
  let loxaic: string;
  let desktop: DesktopExecutor;

  before(async function () {
    this.timeout(90_000);
    await provisionUser(creds);
    await connectGithub(creds, VALID_TOKEN);
    base = mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-device-repo-'));
    loxaic = path.join(base, 'Loxaic');
    mkdirSync(loxaic);
    desktop = await startDesktopExecutor({
      token: await apiToken(creds),
      name: 'E2E Workstation',
      node: { available: false, enabled: false },
      apply: false,
      folders: { roots: [loxaic], defaultFolder: loxaic },
      gitConfig: { [`url.${pathToFileURL(path.join(GIT_SERVER_DIR, 'e2e')).href}/.insteadOf`]: 'https://github.com/e2e/' },
    });
    await signIn(creds);
  });

  after(async () => {
    await desktop.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('clones into a new folder on a new branch, without asking, when it is not there yet', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await tap('agent.workspace.confirm');
    // Reopened, it is still a repository on that machine, asked for again
    // like a remote one: Confirm alone must not turn it into an empty folder.
    await tap('agent.workspace.button');
    await waitForVisible('agent.workspace.deviceRepo');
    expect(await byTestId('agent.workspace.confirm').isEnabled()).toBe(false);
    await waitForVisible(`agent.workspace.repo.${String(BUGFIX_APP)}`);
    await tap(`agent.workspace.repo.${String(BUGFIX_APP)}`);
    await scrollTo('agent.workspace.branchName');
    const field = byTestId('agent.workspace.branchName');
    const branch = await field.getValue();
    expect(await isVisible('agent.workspace.repoExisting')).toBe(false);
    await shot('agent-device-repo-new');
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', 'new folder in', 10_000);

    await writeNotes(creds);
    const made = readdirSync(loxaic);
    expect(made).toHaveLength(1);
    const clone = path.join(loxaic, made[0]);
    expect(existsSync(path.join(clone, 'src', 'math.js'))).toBe(true);
    expect(existsSync(path.join(clone, 'notes.txt'))).toBe(true);
    expect(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
  });

  it('asks the second time, and works in the copy that is there, as it is', async function () {
    this.timeout(3 * 60_000);
    const [folder] = readdirSync(loxaic);
    const clone = path.join(loxaic, folder);
    const branchBefore = git(clone, 'rev-parse', '--abbrev-ref', 'HEAD');
    // The person's own change stays as it is, and no notes.txt for the run to write.
    renameSync(path.join(clone, 'notes.txt'), path.join(clone, 'notes-before.txt'));

    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await waitForVisible('agent.workspace.repoExisting');
    await waitForFreshText(`agent.workspace.repoExisting.detail.${encodeURIComponent(toWirePath(clone))}`, `${folder} · on ${branchBefore}`);
    await shot('agent-device-repo-existing');
    // An existing copy is used on whatever branch it is on: no branch to name.
    expect(await isVisible('agent.workspace.branchName')).toBe(false);
    await tap(`agent.workspace.repoExisting.${encodeURIComponent(toWirePath(clone))}`);
    await tap('agent.workspace.confirm');

    await writeNotes(creds);
    expect(readdirSync(loxaic)).toEqual([folder]);
    expect(existsSync(path.join(clone, 'notes.txt'))).toBe(true);
    expect(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branchBefore);
  });

  it('clones again beside it when asked to', async function () {
    this.timeout(3 * 60_000);
    const [first] = readdirSync(loxaic);
    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await waitForVisible('agent.workspace.repoNew');
    await tap('agent.workspace.repoNew');
    await scrollTo('agent.workspace.branchName');
    await tap('agent.workspace.confirm');

    await writeNotes(creds);
    const folders = readdirSync(loxaic);
    expect(folders).toHaveLength(2);
    const second = folders.find((f) => f !== first) ?? '';
    expect(existsSync(path.join(loxaic, second, 'src', 'math.js'))).toBe(true);
  });
});

describe('a GitHub repository on a desktop that is not signed in to GitHub', () => {
  const creds = uniqueCreds();
  let base: string;
  let loxaic: string;
  let desktop: DesktopExecutor;

  before(async function () {
    this.timeout(90_000);
    await provisionUser(creds);
    await connectGithub(creds, VALID_TOKEN);
    base = mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-device-repo-nologin-'));
    loxaic = path.join(base, 'Loxaic');
    mkdirSync(loxaic);
    desktop = await startDesktopExecutor({
      token: await apiToken(creds),
      name: 'E2E Laptop',
      node: { available: false, enabled: false },
      apply: false,
      folders: { roots: [loxaic], defaultFolder: loxaic },
      // Its git can reach nothing: what a machine with no GitHub login gets.
      gitConfig: { [`url.${pathToFileURL(path.join(base, 'nowhere')).href}/.insteadOf`]: 'https://github.com/e2e/' },
    });
    await signIn(creds);
  });

  after(async () => {
    await desktop.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('says to sign in to GitHub on that machine', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await scrollTo('agent.workspace.branchName');
    await tap('agent.workspace.confirm');
    await tap('agent.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('agent.permission.bar');
    await tap('agent.permission.allow');
    await waitForTextIn('chat.messageList', 'Sign in to GitHub on E2E Laptop', 60_000);
    await shot('agent-device-repo-signin');
  });
});
