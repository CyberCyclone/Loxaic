/**
 * What becomes of the folders Loxaic makes on one of your desktops: deleting
 * a run asks whether its worktree goes too, and the desktop's Storage page
 * (Settings → Devices) lists what is in its Loxaic folder, which folders no
 * chat uses any more, and cleans them up. Started from another device (the
 * web app here, standing in for a phone).
 *
 * The desktop is a real executor process (helpers/desktopExecutor.ts) with its
 * own git login pointed at the harness's bare repositories, as in
 * agent-device-github.spec.ts. Every removal is read back from its disk.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_SERVER_DIR } from '../../scripts/standup.ts';
import { VALID_TOKEN } from '../../scripts/mock-github.ts';
import { toWirePath } from '../../../server/src/executor/paths.ts';
import { apiToken, provisionUser, uniqueCreds } from '../helpers/auth.ts';
import { startDesktopExecutor, type DesktopExecutor } from '../helpers/desktopExecutor.ts';
import { shot } from '../helpers/screenshot.ts';
import {
  byTestId,
  isVisible,
  platform,
  scrollTo,
  scrollToMiddle,
  tap,
  tapMenuItem,
  waitForAbsent,
  waitForExactText,
  waitForFreshText,
  waitForTextIn,
  waitForVisible,
} from '../helpers/selectors.ts';
import {
  closeSettingsPanel,
  connectGithub,
  goToSurface,
  MOCK_TOOL_DONE,
  openDevices,
  selectThread,
  sendInNewRun,
  signIn,
  signOut,
  startNewAgentRun,
  TOOL_PROMPT,
  waitForRunDone,
} from '../helpers/app.ts';

/** e2e/bugfix-app in the mock GitHub's repository list. */
const BUGFIX_APP = 1;
/** A folder named the way Loxaic names what it makes, that no chat uses. */
const LEFT_BEHIND = '2026-01-02-left0001';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

/** Taps a row in a dialog or a long page, scrolled clear of a phone's footer first. */
async function tapRow(id: string): Promise<void> {
  await scrollTo(id);
  if (platform() === 'android' || platform() === 'ios') await scrollToMiddle(id);
  await tap(id);
}

/** Starts a run on bugfix-app on the desktop, taking what the chooser
 * preselects (a new clone the first time, a worktree of it after), and has
 * the mock write notes.txt there. Returns the run's id. */
async function runOnRepo(creds: { email: string; password: string }, desktop: DesktopExecutor): Promise<string> {
  await startNewAgentRun();
  await tap('agent.workspace.button');
  await waitForVisible('agent.workspace.dialog');
  await tapRow('agent.workspace.local');
  await tapRow(`agent.workspace.executor.${desktop.id}`);
  await tapRow('agent.workspace.deviceRepo');
  await tapRow(`agent.workspace.repo.${String(BUGFIX_APP)}`);
  await scrollToMiddle('agent.workspace.branchName');
  await tap('agent.workspace.confirm');
  await tap('agent.mode.manual');
  const id = await sendInNewRun(creds, TOOL_PROMPT);
  await waitForVisible('agent.permission.bar');
  await tap('agent.permission.allow');
  await waitForTextIn('chat.messageList', MOCK_TOOL_DONE);
  await waitForRunDone(creds, id);
  return id;
}

/** Opens the delete dialog for one run, from its header's ⋮. */
async function askToDelete(runId: string): Promise<void> {
  await selectThread(runId, 'agent');
  await tap('agent.header.menu');
  await tapMenuItem('agent.header.delete', 'Delete run');
  await waitForVisible('agent.deleteConfirm.dialog');
}

/** A storage row's testID. */
const entry = (p: string) => `storage.entry.${encodeURIComponent(toWirePath(p))}`;

describe('the folders Loxaic makes on one of your desktops', () => {
  const creds = uniqueCreds();
  let base: string;
  let loxaic: string;
  let desktop: DesktopExecutor;
  /** Runs by role: the clone's, and two on worktrees of it. */
  const runs = { clone: '', kept: '', removed: '' };
  let clone = '';
  const worktrees = () => path.join(clone, '.loxaic', 'worktrees');
  const made = () => (existsSync(worktrees()) ? readdirSync(worktrees()).filter((f) => !f.startsWith('.')).sort() : []);
  const worktreeOf = (runWorktrees: string[]) => made().find((w) => !runWorktrees.includes(w)) ?? '';
  const paths = { kept: '', removed: '' };

  before(async function () {
    this.timeout(90_000);
    await provisionUser(creds);
    await connectGithub(creds, VALID_TOKEN);
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-device-storage-')));
    loxaic = path.join(base, 'Loxaic');
    mkdirSync(loxaic);
    // The person's own folder, and an empty one Loxaic made for a chat long gone.
    mkdirSync(path.join(loxaic, 'my-project'));
    writeFileSync(path.join(loxaic, 'my-project', 'mine.txt'), 'mine\n');
    mkdirSync(path.join(loxaic, LEFT_BEHIND));
    desktop = await startDesktopExecutor({
      token: await apiToken(creds),
      name: 'E2E Storage Desk',
      node: { available: false, enabled: false },
      apply: false,
      folders: { roots: [loxaic], defaultFolder: loxaic },
      gitConfig: { [`url.${pathToFileURL(path.join(GIT_SERVER_DIR, 'e2e')).href}/.insteadOf`]: 'https://github.com/e2e/' },
    });
    await signIn(creds);
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 0 });
  });

  after(async () => {
    if (platform() === 'android') await browser.updateSettings({ waitForIdleTimeout: 10_000 });
    await closeSettingsPanel().catch(() => undefined);
    await desktop.stop();
    rmSync(base, { recursive: true, force: true });
    await signOut();
  });

  // Set up one run per case: three in one ran past the test deadline on Android.
  it('sets up: a run that clones the repository into a new folder', async function () {
    this.timeout(3 * 60_000);
    await goToSurface('agent');
    runs.clone = await runOnRepo(creds, desktop);
    clone = path.join(loxaic, readdirSync(loxaic).find((f) => f !== 'my-project' && f !== LEFT_BEHIND) ?? '');
    expect(existsSync(path.join(clone, 'src', 'math.js'))).toBe(true);
  });

  it('sets up: a run on a worktree of that clone', async function () {
    this.timeout(3 * 60_000);
    runs.kept = await runOnRepo(creds, desktop);
    expect(made()).toHaveLength(1);
    paths.kept = path.join(worktrees(), made()[0]);
  });

  it('sets up: another run on a second worktree', async function () {
    this.timeout(3 * 60_000);
    runs.removed = await runOnRepo(creds, desktop);
    expect(made()).toHaveLength(2);
    paths.removed = path.join(worktrees(), worktreeOf([path.basename(paths.kept)]));
  });

  it('keeps a worktree with changes in it, saying why, and offers no removal', async function () {
    this.timeout(2 * 60_000);
    // notes.txt, written by the run and never committed.
    await askToDelete(runs.removed);
    await waitForFreshText('agent.deleteConfirm.folderNote', 'Its worktree has changes that are not committed, so it stays.', 30_000);
    expect(await isVisible('agent.deleteConfirm.removeFolder')).toBe(false);
    await shot('storage-delete-work');
    await tap('agent.deleteConfirm.cancel');
    await waitForAbsent('agent.deleteConfirm.dialog');
  });

  it('asks whether a run’s worktree goes with it, and removes only that one', async function () {
    this.timeout(2 * 60_000);
    rmSync(path.join(paths.removed, 'notes.txt'));
    const branch = git(paths.removed, 'rev-parse', '--abbrev-ref', 'HEAD');
    await askToDelete(runs.removed);
    await waitForVisible('agent.deleteConfirm.removeFolder', 30_000);
    await waitForTextIn('agent.deleteConfirm.removeFolder', 'Delete the run and its worktree');
    await waitForTextIn('agent.deleteConfirm.confirm', 'Delete the run, keep its worktree');
    await shot('storage-delete-ask');
    await tap('agent.deleteConfirm.removeFolder');
    await waitForAbsent('agent.deleteConfirm.dialog');
    await browser.waitUntil(() => !existsSync(paths.removed), { timeout: 30_000, timeoutMsg: 'the worktree was never removed' });
    // Out of the clone's git too, its branch (nothing on it) gone, the rest as it was.
    expect(git(clone, 'worktree', 'list', '--porcelain')).not.toContain(paths.removed);
    expect(git(clone, 'branch', '--list', branch)).toBe('');
    expect(existsSync(paths.kept)).toBe(true);
    expect(existsSync(path.join(clone, 'src', 'math.js'))).toBe(true);
  });

  it('keeps the worktree when told to, deleting only the run', async function () {
    this.timeout(2 * 60_000);
    rmSync(path.join(paths.kept, 'notes.txt'));
    await askToDelete(runs.kept);
    await waitForVisible('agent.deleteConfirm.removeFolder', 30_000);
    await tap('agent.deleteConfirm.confirm');
    await waitForAbsent('agent.deleteConfirm.dialog');
    // Give the detached cleanup the time it would take to remove it.
    await browser.pause(3000);
    expect(existsSync(path.join(paths.kept, 'src', 'math.js'))).toBe(true);
  });

  it('lists every folder in the desktop’s Loxaic folder: in use, abandoned, the person’s own, and what holds work', async function () {
    this.timeout(2 * 60_000);
    // Work in the abandoned worktree, which a clean-up must keep.
    writeFileSync(path.join(paths.kept, 'draft.txt'), 'unsaved\n');
    await openDevices();
    await scrollTo(`devices.storage.${desktop.id}`);
    await waitForFreshText(`devices.storage.${desktop.id}.line`, toWirePath(loxaic));
    await shot('storage-devices');
    await tapRow(`devices.storage.${desktop.id}.open`);
    await waitForVisible('storage.root', 60_000);
    await waitForFreshText('storage.root', toWirePath(loxaic));
    // Named by what they hold, with the chats that use them.
    await waitForExactText(`${entry(clone)}.title`, 'e2e/bugfix-app');
    await waitForFreshText(`${entry(clone)}.detail`, `${path.basename(clone)} · on ${git(clone, 'rev-parse', '--abbrev-ref', 'HEAD')}`);
    await waitForFreshText(`${entry(clone)}.chat.${runs.clone}`, TOOL_PROMPT);
    await waitForExactText(`${entry(paths.kept)}.title`, `Worktree on ${git(paths.kept, 'rev-parse', '--abbrev-ref', 'HEAD')}`);
    expect(await isVisible(`${entry(paths.kept)}.chat.${runs.kept}`)).toBe(false);
    await waitForFreshText(`${entry(paths.kept)}.status`, 'Abandoned: no chat on this server uses it.');
    await waitForFreshText(`${entry(paths.kept)}.status`, 'Has changes that are not committed, so a clean-up keeps it.');
    await waitForFreshText(`${entry(path.join(loxaic, LEFT_BEHIND))}.status`, 'Abandoned: no chat on this server uses it.');
    await waitForFreshText(`${entry(path.join(loxaic, 'my-project'))}.status`, 'Yours: Loxaic did not make it, so it is never cleaned up.');
    expect(await byTestId(`${entry(path.join(loxaic, 'my-project'))}.status`).getText()).not.toContain('clean-up keeps it');
    expect(await isVisible(`${entry(path.join(loxaic, 'my-project'))}.remove`)).toBe(false);
    await shot('storage-list');
  });

  it('cleans up only the abandoned folders that hold nothing, saying what it kept', async function () {
    this.timeout(2 * 60_000);
    await tapRow('storage.cleanup');
    await waitForVisible('storage.cleanupConfirm.dialog');
    await waitForFreshText('storage.cleanupConfirm.abandoned.label', 'Remove abandoned (1 folder');
    // The clone holds the first run's uncommitted notes.txt, so even
    // everything leaves it: only the empty folder goes either way.
    await waitForFreshText('storage.cleanupConfirm.all.label', 'Remove everything Loxaic made (1 folder');
    await shot('storage-cleanup-ask');
    await tap('storage.cleanupConfirm.abandoned');
    await waitForAbsent('storage.cleanupConfirm.dialog');
    await waitForTextIn('storage.result', 'Removed 1 folder. Kept', 60_000);
    expect(existsSync(path.join(loxaic, LEFT_BEHIND))).toBe(false);
    expect(existsSync(path.join(paths.kept, 'draft.txt'))).toBe(true);
    expect(existsSync(clone)).toBe(true);
  });

  it('removes a folder with work in it only when told to by name', async function () {
    this.timeout(2 * 60_000);
    await tapRow(`${entry(paths.kept)}.remove`);
    await waitForVisible('storage.removeConfirm.dialog');
    await tap('storage.removeConfirm.confirm');
    await waitForTextIn('storage.result', 'Removed 1 folder.', 60_000);
    expect(existsSync(paths.kept)).toBe(false);
    await waitForAbsent(entry(paths.kept));
  });

  it('cleans up everything Loxaic made, a live chat’s clone included, and never the person’s own', async function () {
    this.timeout(2 * 60_000);
    rmSync(path.join(clone, 'notes.txt'));
    await waitForVisible('storage.cleanup');
    // Wait out the reload the last removal started.
    await browser.waitUntil(async () => byTestId('storage.cleanup').isEnabled(), { timeout: 60_000 });
    await tapRow('storage.cleanup');
    await waitForVisible('storage.cleanupConfirm.dialog');
    await waitForFreshText('storage.cleanupConfirm.note', 'Removing everything takes the folders of 1 chat still using them');
    await tap('storage.cleanupConfirm.all');
    await waitForTextIn('storage.result', 'Removed 1 folder.', 60_000);
    expect(existsSync(clone)).toBe(false);
    expect(existsSync(path.join(loxaic, 'my-project', 'mine.txt'))).toBe(true);
    await shot('storage-after');
    await closeSettingsPanel();
  });

  it('says a run’s folder stays when its desktop is offline, and where to remove it later', async function () {
    this.timeout(2 * 60_000);
    // A fresh run (the clone is gone, so a new one), then the desktop goes away.
    const fresh = await runOnRepo(creds, desktop);
    await desktop.stop();
    await askToDelete(fresh);
    await waitForFreshText(
      'agent.deleteConfirm.folderNote',
      "E2E Storage Desk is offline, so its folder stays. Remove it later from E2E Storage Desk's Storage in Settings → Devices.",
      30_000,
    );
    expect(await isVisible('agent.deleteConfirm.removeFolder')).toBe(false);
    await shot('storage-delete-offline');
    await tap('agent.deleteConfirm.cancel');
  });
});
