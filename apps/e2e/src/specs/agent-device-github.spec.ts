/**
 * A GitHub repository in one of your desktops' Loxaic folder, started from
 * another device (the web app here, standing in for a phone).
 *
 * The desktop is a real executor process (helpers/desktopExecutor.ts) with a
 * git login of its own: its git is pointed at the harness's bare repositories
 * (`insteadOf`), the way a person's machine has Git Credential Manager or
 * `gh auth`. The clone, the folder, the branch, the worktree each later start
 * makes of that clone, and the other choices ("work in it as it is", "clone
 * again") are all real; what is asserted is read from the desktop's disk.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_SERVER_DIR, mockGithubUrl } from '../../scripts/standup.ts';
import { REPOS_DOWN_TOKEN, VALID_TOKEN } from '../../scripts/mock-github.ts';
import { pauseServer, resumeServer } from '../helpers/server.ts';
import { toWirePath } from '../../../server/src/executor/paths.ts';
import { apiToken, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { startDesktopExecutor, type DesktopExecutor } from '../helpers/desktopExecutor.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  byTestId,
  closeKeyboard,
  fieldValue,
  isDisabled,
  isSelected,
  isVisible,
  platform,
  scrollTo,
  scrollToMiddle,
  tap,
  typeInto,
  waitForAbsent,
  waitForFreshText,
  waitForTextIn,
  waitForVisible,
} from '../helpers/selectors.ts';
import {
  connectGithub,
  goToSurface,
  MOCK_TOOL_DONE,
  sendInNewRun,
  sendMessage,
  signIn,
  signOut,
  startNewAgentRun,
  TOOL_PROMPT,
  waitForRunDone,
} from '../helpers/app.ts';

/** e2e/bugfix-app in the mock GitHub's repository list. */
const BUGFIX_APP = 1;
/** e2e/many-branches: 31 branches, its default listed last by GitHub. */
const MANY_BRANCHES = 8;
/** e2e/slow-branches: its branches are held until the spec releases them. */
const SLOW_BRANCHES = 9;

/** Whether the machine can be made unable to read its own folder by taking
 * away its permissions: not on Windows (chmod there only sets read-only),
 * and not as root, who reads it anyway. */
const CAN_LOCK_FOLDER = process.platform !== 'win32' && process.getuid?.() !== 0;

/** Runs `fn` while `dir` cannot be read, then puts its permissions back. */
async function withFolderLocked(dir: string, fn: () => Promise<void>): Promise<void> {
  const { mode } = statSync(dir);
  chmodSync(dir, 0o000);
  try {
    await fn();
  } finally {
    chmodSync(dir, mode & 0o7777);
  }
}

/** Taps a row of the chooser, scrolling it on screen first: on a phone most
 * of the dialog is below its fold, where nothing counts as displayed. A row
 * low enough for the dialog's footer to cover it is brought to the middle;
 * the rest are left where they are, since each drag costs the Android
 * emulator seconds. */
async function tapRow(id: string): Promise<void> {
  await scrollTo(id);
  if (platform() === 'android' || platform() === 'ios') {
    const { height } = await browser.getWindowSize();
    const { y } = await byTestId(id).getLocation();
    // The footer starts at about 85% of a phone's height; a row above 80% is
    // clear of it, and the dialog may be unable to scroll it any higher.
    if (y / height > 0.8) await scrollToMiddle(id);
  }
  await tap(id);
}

/** Types into a picker's search field, then puts the keyboard away so the
 * rows under it can be tapped on a phone. */
async function searchIn(id: string, text: string): Promise<void> {
  await scrollToMiddle(id);
  await typeInto(id, text);
  await closeKeyboard();
}

/** Opens the chooser on the desktop's "A GitHub repository" and picks bugfix-app. */
async function chooseRepoOn(desktop: DesktopExecutor): Promise<void> {
  await tap('agent.workspace.button');
  await waitForVisible('agent.workspace.dialog');
  await tapRow('agent.workspace.local');
  await tapRow(`agent.workspace.executor.${desktop.id}`);
  await tapRow('agent.workspace.deviceRepo');
  await tapRow(`agent.workspace.repo.${String(BUGFIX_APP)}`);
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
    // The real path: the desktop names its clones by it (macOS /var is /private/var).
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-device-repo-')));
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
    // The chooser's spinners and the run's live timers never let UiAutomator2
    // see the screen idle, so every lookup waited out its idle timeout and
    // the worktree case ran past the test's deadline.
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await desktop.stop();
    rmSync(base, { recursive: true, force: true });
    // The next suite signs in as someone else, from the login screen.
    await signOut();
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
    await scrollToMiddle('agent.workspace.deviceRepo');
    expect(await byTestId('agent.workspace.confirm').isEnabled()).toBe(false);
    // Disabled, and saying why.
    await waitForFreshText('agent.workspace.blockedReason', 'Choose a repository.');
    await tapRow(`agent.workspace.repo.${String(BUGFIX_APP)}`);
    await scrollToMiddle('agent.workspace.branchName');
    const branch = await fieldValue('agent.workspace.branchName');
    expect(await isVisible('agent.workspace.repoExisting')).toBe(false);
    await waitForAbsent('agent.workspace.blockedReason');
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

  /** The clone the first start made, its worktrees folder, and what is in it. */
  function theClone() {
    const [folder] = readdirSync(loxaic);
    const clone = path.join(loxaic, folder);
    const worktrees = path.join(clone, '.loxaic', 'worktrees');
    // The worktree folders only: Loxaic's own `.gitignore` sits beside them.
    const made = () => (existsSync(worktrees) ? readdirSync(worktrees).filter((f) => !f.startsWith('.')).sort() : []);
    return { folder, clone, worktrees, made };
  }

  it('makes a worktree of the copy that is there, on its own branch, without asking', async function () {
    this.timeout(3 * 60_000);
    const { folder, clone, worktrees, made } = theClone();
    const branchBefore = git(clone, 'rev-parse', '--abbrev-ref', 'HEAD');
    const statusBefore = git(clone, 'status', '--porcelain');

    await startNewAgentRun();
    await chooseRepoOn(desktop);
    const worktreeRow = `agent.workspace.repoWorktree.${encodeURIComponent(toWirePath(clone))}`;
    await scrollToMiddle(worktreeRow);
    expect(await isSelected(worktreeRow)).toBe(true);
    await scrollToMiddle('agent.workspace.branchName');
    const branch = await fieldValue('agent.workspace.branchName');
    expect(await byTestId('agent.workspace.confirm').isEnabled()).toBe(true);
    expect(await isVisible('agent.workspace.blockedReason')).toBe(false);
    await shot('agent-device-repo-worktree');

    // No branch name: disabled, and saying why.
    await typeInto('agent.workspace.branchName', '');
    await closeKeyboard();
    await waitForFreshText('agent.workspace.blockedReason', 'Name the new branch to work on.');
    expect(await byTestId('agent.workspace.confirm').isEnabled()).toBe(false);
    await shot('agent-device-repo-blocked');
    // Putting the keyboard away drags the dialog: bring the field back first.
    await scrollToMiddle('agent.workspace.branchName');
    await typeInto('agent.workspace.branchName', branch);
    await closeKeyboard();
    await waitForAbsent('agent.workspace.blockedReason');
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', `new worktree of ${folder}`, 10_000);

    await writeNotes(creds);
    expect(readdirSync(loxaic)).toEqual([folder]);
    expect(made()).toHaveLength(1);
    const worktree = path.join(worktrees, made()[0]);
    expect(existsSync(path.join(worktree, 'src', 'math.js'))).toBe(true);
    expect(existsSync(path.join(worktree, 'notes.txt'))).toBe(true);
    expect(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
    // The clone itself: same branch, same changes, its worktrees out of its status.
    expect(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branchBefore);
    expect(git(clone, 'status', '--porcelain')).toBe(statusBefore);
  });

  it('makes another worktree beside it for the next chat on that repository', async function () {
    this.timeout(3 * 60_000);
    const { clone, worktrees, made } = theClone();
    const [first] = made();
    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await scrollToMiddle(`agent.workspace.repoWorktree.${encodeURIComponent(toWirePath(clone))}`);
    await scrollToMiddle('agent.workspace.branchName');
    const branch = await fieldValue('agent.workspace.branchName');
    await tap('agent.workspace.confirm');

    await writeNotes(creds);
    expect(made()).toHaveLength(2);
    const second = made().find((w) => w !== first) ?? '';
    expect(existsSync(path.join(worktrees, second, 'notes.txt'))).toBe(true);
    expect(git(path.join(worktrees, second), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branch);
  });

  it('works in the copy that is there, as it is, when asked to', async function () {
    this.timeout(3 * 60_000);
    const { folder, clone, made } = theClone();
    const worktreesBefore = made();
    const branchBefore = git(clone, 'rev-parse', '--abbrev-ref', 'HEAD');
    // The person's own change stays as it is, and no notes.txt for the run to write.
    renameSync(path.join(clone, 'notes.txt'), path.join(clone, 'notes-before.txt'));

    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await scrollToMiddle(`agent.workspace.repoExisting.${encodeURIComponent(toWirePath(clone))}`);
    await waitForFreshText(`agent.workspace.repoExisting.detail.${encodeURIComponent(toWirePath(clone))}`, `On ${branchBefore}`);
    await tap(`agent.workspace.repoExisting.${encodeURIComponent(toWirePath(clone))}`);
    // An existing copy is used on whatever branch it is on: no branch to name.
    await waitForAbsent('agent.workspace.branchName');
    await shot('agent-device-repo-existing');
    await tap('agent.workspace.confirm');

    await writeNotes(creds);
    expect(readdirSync(loxaic)).toEqual([folder]);
    expect(made()).toEqual(worktreesBefore);
    expect(existsSync(path.join(clone, 'notes.txt'))).toBe(true);
    expect(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(branchBefore);
  });

  it('clones again beside it when asked to', async function () {
    this.timeout(3 * 60_000);
    const [first] = readdirSync(loxaic);
    await startNewAgentRun();
    await chooseRepoOn(desktop);
    await tapRow('agent.workspace.repoNew');
    await scrollToMiddle('agent.workspace.branchName');
    await tap('agent.workspace.confirm');

    await writeNotes(creds);
    const folders = readdirSync(loxaic);
    expect(folders).toHaveLength(2);
    const second = folders.find((f) => f !== first) ?? '';
    expect(existsSync(path.join(loxaic, second, 'src', 'math.js'))).toBe(true);
  });

  it('finds a repository and a branch among many by searching', async function () {
    this.timeout(3 * 60_000);
    await startNewAgentRun();
    await tap('agent.workspace.button');
    await waitForVisible('agent.workspace.dialog');
    await tapRow('agent.workspace.local');
    await tapRow(`agent.workspace.executor.${desktop.id}`);
    await tapRow('agent.workspace.deviceRepo');
    // A few repositories at a time, saying how many there are.
    await scrollToMiddle('agent.workspace.repoPicker.note');
    await waitForFreshText('agent.workspace.repoPicker.note', 'Showing 6 of 9. Type to narrow.');
    expect(await isVisible(`agent.workspace.repo.${String(MANY_BRANCHES)}`)).toBe(false);
    await shot('agent-device-repo-repo-picker');
    await searchIn('agent.workspace.repoSearch', 'many');
    await tapRow(`agent.workspace.repo.${String(MANY_BRANCHES)}`);
    await waitForFreshText('agent.workspace.repoPicker.value', 'e2e/many-branches');

    // Not on this machine: a new clone, from the default branch, which is
    // listed first though GitHub lists it last.
    await scrollToMiddle('agent.workspace.basePicker');
    await waitForFreshText('agent.workspace.basePicker.value', 'main');
    await tap('agent.workspace.basePicker');
    await scrollToMiddle('agent.workspace.basePicker.note');
    await waitForFreshText('agent.workspace.basePicker.note', 'Showing 6 of 31. Type to narrow.');
    expect(await isSelected('agent.workspace.base.main')).toBe(true);
    await shot('agent-device-repo-branch-picker');
    await searchIn('agent.workspace.baseSearch', '027');
    await waitForAbsent('agent.workspace.basePicker.note');
    await tapRow('agent.workspace.base.feature/027');
    await waitForFreshText('agent.workspace.basePicker.value', 'feature/027');
    await waitForAbsent('agent.workspace.baseSearch');
    await shot('agent-device-repo-pickers-chosen');
    // Opened again with nothing typed, what is chosen is among the rows shown.
    await tapRow('agent.workspace.basePicker');
    await scrollToMiddle('agent.workspace.base.feature/027');
    expect(await isSelected('agent.workspace.base.feature/027')).toBe(true);
    await tapRow('agent.workspace.basePicker');
    await waitForAbsent('agent.workspace.baseSearch');
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', 'new folder in', 10_000);
  });

  it("starts a picker's search afresh each time it opens", async function () {
    this.timeout(3 * 60_000);
    await startNewAgentRun();
    await tap('agent.workspace.button');
    await waitForVisible('agent.workspace.dialog');
    await tapRow('agent.workspace.local');
    await tapRow(`agent.workspace.executor.${desktop.id}`);
    await tapRow('agent.workspace.deviceRepo');
    await searchIn('agent.workspace.repoSearch', 'many');
    await tapRow(`agent.workspace.repo.${String(MANY_BRANCHES)}`);
    await tapRow('agent.workspace.basePicker');
    await searchIn('agent.workspace.baseSearch', 'zzz');
    await waitForFreshText('agent.workspace.basePicker.note', 'No matches.');
    // Closed by its own row, not by a pick: the search still goes.
    await tapRow('agent.workspace.basePicker');
    await waitForAbsent('agent.workspace.baseSearch');
    await tapRow('agent.workspace.basePicker');
    await scrollToMiddle('agent.workspace.basePicker.note');
    await waitForFreshText('agent.workspace.basePicker.note', 'Showing 6 of 31. Type to narrow.');
    await tapRow('agent.workspace.base.main');
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', 'new folder in', 10_000);
  });

  it('says when it could not ask the machine which repositories it has, and asks again', async function () {
    // The failure is made by taking the folder's permissions away.
    if (!CAN_LOCK_FOLDER) this.skip();
    this.timeout(3 * 60_000);
    const { clone } = theClone();
    await startNewAgentRun();
    await tap('agent.workspace.button');
    await waitForVisible('agent.workspace.dialog');
    await tapRow('agent.workspace.local');
    await tapRow(`agent.workspace.executor.${desktop.id}`);
    // The machine cannot read its own Loxaic folder: its answer is a failure,
    // never "nothing there".
    await withFolderLocked(loxaic, async () => {
      await tapRow('agent.workspace.deviceRepo');
      await scrollToMiddle('agent.workspace.repoCheckFailed');
      await waitForFreshText('agent.workspace.repoCheckFailed', "Couldn't ask E2E Workstation which repositories it already has");
      await shot('agent-device-repo-check-failed');
    });
    await tapRow('agent.workspace.repoCheckRetry');
    await waitForAbsent('agent.workspace.repoCheckFailed');
    await tapRow(`agent.workspace.repo.${String(BUGFIX_APP)}`);
    // Asked again, the copy there is found: a worktree of it, preselected.
    const worktreeRow = `agent.workspace.repoWorktree.${encodeURIComponent(toWirePath(clone))}`;
    await scrollToMiddle(worktreeRow);
    expect(await isSelected(worktreeRow)).toBe(true);
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', 'new worktree of', 10_000);
  });

  it("never lists one repository's branches under the next one picked", async function () {
    this.timeout(3 * 60_000);
    await startNewAgentRun();
    await tap('agent.workspace.button');
    await waitForVisible('agent.workspace.dialog');
    await tapRow('agent.workspace.local');
    await tapRow(`agent.workspace.executor.${desktop.id}`);
    await tapRow('agent.workspace.deviceRepo');
    await searchIn('agent.workspace.repoSearch', 'slow');
    await tapRow(`agent.workspace.repo.${String(SLOW_BRANCHES)}`);
    // Another, picked while the first one's branches are still held.
    await tapRow('agent.workspace.repoPicker');
    await searchIn('agent.workspace.repoSearch', 'bugfix');
    await tapRow(`agent.workspace.repo.${String(BUGFIX_APP)}`);
    // Its own branches have come; only then are the first one's let go, so
    // they arrive last, as a slow GitHub would send them.
    await tapRow('agent.workspace.basePicker');
    await scrollToMiddle('agent.workspace.base.feature/one');
    await tapRow('agent.workspace.basePicker');
    await waitForAbsent('agent.workspace.baseSearch');
    const res = await fetch(`${mockGithubUrl()}/__e2e/release-slow-branches`, { method: 'POST' });
    expect(((await res.json()) as { released: number }).released).toBeGreaterThan(0);
    // Long enough for the late answer to land, if it were going to.
    await browser.pause(3_000);
    await tapRow('agent.workspace.basePicker');
    await scrollToMiddle('agent.workspace.base.feature/one');
    expect(await isVisible('agent.workspace.base.slow-only')).toBe(false);
    expect(await isVisible('agent.workspace.basePicker.loading')).toBe(false);
    await tapRow('agent.workspace.basePicker');
    await tap('agent.workspace.confirm');
    await waitForTextIn('agent.workspace.button', 'new worktree of', 10_000);
  });

  it("says when GitHub couldn't list the repositories, and asks again when the server is back", async function () {
    this.timeout(3 * 60_000);
    await connectGithub(creds, REPOS_DOWN_TOKEN);
    try {
      await startNewAgentRun();
      await tap('agent.workspace.button');
      await waitForVisible('agent.workspace.dialog');
      await tapRow('agent.workspace.local');
      await tapRow(`agent.workspace.executor.${desktop.id}`);
      await tapRow('agent.workspace.deviceRepo');
      // Never "No repositories found for this token".
      await scrollToMiddle('agent.workspace.reposLoadError');
      await waitForFreshText('agent.workspace.reposLoadError', "Couldn't load your repositories.");
      await shot('agent-device-repo-list-failed');
      // GitHub is fine again, but the server is gone: Try again cannot work,
      // and says so by being off.
      await connectGithub(creds, VALID_TOKEN);
      pauseServer();
      await browser.waitUntil(() => isDisabled('agent.workspace.reposRetry'), {
        timeout: 60_000,
        timeoutMsg: 'Try again stayed on with the server gone',
      });
      resumeServer();
      // Back, it asks again by itself.
      await scrollTo(`agent.workspace.repo.${String(BUGFIX_APP)}`, 60_000);
      await waitForAbsent('agent.workspace.reposLoadError');
      await tapRow(`agent.workspace.repo.${String(BUGFIX_APP)}`);
      await tap('agent.workspace.confirm');
      await waitForTextIn('agent.workspace.button', 'new worktree of', 10_000);
    } finally {
      resumeServer();
      await connectGithub(creds, VALID_TOKEN);
    }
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
    await scrollToMiddle('agent.workspace.branchName');
    await tap('agent.workspace.confirm');
    await tap('agent.mode.manual');
    await sendMessage(TOOL_PROMPT);
    await waitForVisible('agent.permission.bar');
    await tap('agent.permission.allow');
    await waitForTextIn('chat.messageList', 'Sign in to GitHub on E2E Laptop', 60_000);
    await shot('agent-device-repo-signin');
  });
});
