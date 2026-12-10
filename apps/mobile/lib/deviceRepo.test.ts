import { describe, expect, it } from 'vitest';
import type { DeviceRepo, GithubRepo } from '@loxaic/api-client';
import {
  branchPickerItems,
  confirmBlockedReason,
  copiesOf,
  deviceRepoWorkspace,
  initialTarget,
  machineRepoView,
  makesBranch,
  repoPickerItems,
  type ChooserState,
} from './deviceRepo';
import { pickList } from './pickList';

const copy = (path: string, repo: string | null): DeviceRepo => ({ path, repo, origin: null, branch: 'main' });
const executor = { id: 'pc', name: "Casey's PC", defaultRoot: 'C:/Users/casey/Loxaic' };

describe('copiesOf', () => {
  it('offers only clones of that repository, whatever its case', () => {
    const list = [copy('C:/L/a', 'Octo/Real'), copy('C:/L/b', 'octo/other'), copy('C:/L/c', null)];
    expect(copiesOf(list, 'octo/real').map((c) => c.path)).toEqual(['C:/L/a']);
  });
});

describe('initialTarget', () => {
  it('clones when there is no copy, and makes a worktree of the first copy when there is', () => {
    expect(initialTarget([])).toBe('new');
    expect(initialTarget([copy('C:/L/a', 'octo/real'), copy('C:/L/b', 'octo/real')])).toEqual({ worktree: 'C:/L/a' });
  });
});

describe('makesBranch', () => {
  it('asks for branches for a new clone and a worktree, not for a copy used as it is', () => {
    expect(makesBranch('new')).toBe(true);
    expect(makesBranch({ worktree: 'C:/L/a' })).toBe(true);
    expect(makesBranch({ existing: 'C:/L/a' })).toBe(false);
    expect(makesBranch(null)).toBe(false);
  });
});

describe('deviceRepoWorkspace', () => {
  it('asks for a new folder in the Loxaic folder for a new clone, with its branches', () => {
    expect(
      deviceRepoWorkspace({ executor, isolation: 'direct', repo: 'octo/real', target: 'new', baseBranch: 'main', branch: ' loxaic/x ' }),
    ).toEqual({
      kind: 'local',
      executorId: 'pc',
      executorName: "Casey's PC",
      isolation: 'direct',
      path: 'C:/Users/casey/Loxaic',
      newFolder: true,
      github: { repo: 'octo/real', baseBranch: 'main', branch: 'loxaic/x' },
    });
  });

  it('uses an existing copy as it is: its folder, no branches', () => {
    expect(
      deviceRepoWorkspace({ executor, isolation: 'direct', repo: 'octo/real', target: { existing: 'C:/Users/casey/Loxaic/real' }, baseBranch: 'main', branch: 'loxaic/x' }),
    ).toEqual({
      kind: 'local',
      executorId: 'pc',
      executorName: "Casey's PC",
      isolation: 'direct',
      path: 'C:/Users/casey/Loxaic/real',
      github: { repo: 'octo/real', reused: true },
    });
  });

  it('makes a worktree of an existing copy, on its own branch from the base', () => {
    expect(
      deviceRepoWorkspace({ executor, isolation: 'direct', repo: 'octo/real', target: { worktree: 'C:/Users/casey/Loxaic/real' }, baseBranch: 'main', branch: ' loxaic/x ' }),
    ).toEqual({
      kind: 'local',
      executorId: 'pc',
      executorName: "Casey's PC",
      isolation: 'direct',
      path: 'C:/Users/casey/Loxaic/real',
      github: { repo: 'octo/real', baseBranch: 'main', branch: 'loxaic/x', worktree: true },
    });
  });

  it('cannot make a worktree without a base branch or a branch name', () => {
    const args = { executor, isolation: 'direct' as const, repo: 'octo/real', target: { worktree: 'C:/L/real' }, baseBranch: 'main', branch: 'loxaic/x' };
    expect(deviceRepoWorkspace({ ...args, baseBranch: '' })).toBeNull();
    expect(deviceRepoWorkspace({ ...args, branch: ' ' })).toBeNull();
    // The Loxaic folder is not needed: the worktree goes inside the clone.
    expect(deviceRepoWorkspace({ ...args, executor: { ...executor, defaultRoot: null } })).not.toBeNull();
  });

  it('cannot clone without a Loxaic folder, a base branch or a branch name', () => {
    const args = { executor, isolation: 'direct' as const, repo: 'octo/real', target: 'new' as const, baseBranch: 'main', branch: 'loxaic/x' };
    expect(deviceRepoWorkspace({ ...args, executor: { ...executor, defaultRoot: null } })).toBeNull();
    expect(deviceRepoWorkspace({ ...args, baseBranch: '' })).toBeNull();
    expect(deviceRepoWorkspace({ ...args, branch: '  ' })).toBeNull();
  });
});

describe('confirmBlockedReason', () => {
  const machine = { name: 'Workstation', defaultRoot: '/home/c/Loxaic' };
  const ready: ChooserState = {
    where: 'local',
    source: 'scratch',
    imagesReady: true,
    machine,
    noShellDirect: false,
    deviceRepo: true,
    folderChosen: false,
    repo: 'octo/real',
    target: { worktree: '/home/c/Loxaic/real' },
    baseBranch: 'main',
    branch: 'loxaic/x',
  };

  it('says nothing when a worktree, a new clone or a copy as it is can be used', () => {
    expect(confirmBlockedReason(ready)).toBeNull();
    expect(confirmBlockedReason({ ...ready, target: 'new' })).toBeNull();
    expect(confirmBlockedReason({ ...ready, target: { existing: '/home/c/Loxaic/real' }, branch: '', baseBranch: '' })).toBeNull();
  });

  it('says what a repository on a machine is waiting for', () => {
    expect(confirmBlockedReason({ ...ready, repo: null })).toBe('Choose a repository.');
    expect(confirmBlockedReason({ ...ready, target: null })).toBe('Checking whether octo/real is already on Workstation…');
    expect(confirmBlockedReason({ ...ready, baseBranch: '' })).toBe('Choose a branch to start from.');
    expect(confirmBlockedReason({ ...ready, branch: '  ' })).toBe('Name the new branch to work on.');
    expect(confirmBlockedReason({ ...ready, target: 'new', machine: { ...machine, defaultRoot: null } })).toBe(
      'Workstation has no Loxaic folder to clone into.',
    );
  });

  it('says what a folder on a machine is waiting for', () => {
    const folder = { ...ready, deviceRepo: false };
    expect(confirmBlockedReason({ ...folder, machine: null })).toBe('Choose a machine.');
    expect(confirmBlockedReason({ ...folder, noShellDirect: true })).toMatch(/can't run commands directly/);
    expect(confirmBlockedReason(folder)).toBe('Choose a folder.');
    expect(confirmBlockedReason({ ...folder, folderChosen: true })).toBeNull();
  });

  it('says what the server is waiting for', () => {
    const remote = { ...ready, where: 'remote' as const, source: 'github' as const, target: null };
    expect(confirmBlockedReason({ ...remote, imagesReady: false })).toBe('Checking which images you can use…');
    expect(confirmBlockedReason({ ...remote, source: 'scratch' })).toBeNull();
    expect(confirmBlockedReason({ ...remote, repo: null })).toBe('Choose a repository.');
    expect(confirmBlockedReason({ ...remote, branch: '' })).toBe('Name the new branch to work on.');
    expect(confirmBlockedReason(remote)).toBeNull();
  });
});

describe('repoPickerItems', () => {
  const gh = (id: number, full_name: string, isPrivate = false): GithubRepo =>
    ({ id, full_name, private: isPrivate, default_branch: 'main' });
  const repos = [gh(1, 'octo/newest'), gh(2, 'Octo/Real', true), gh(3, 'octo/oldest')];

  it("lists a repository already on the machine first, and says so, whatever its case", () => {
    const items = repoPickerItems(repos, [copy('C:/L/real', 'octo/real'), copy('C:/L/x', null)]);
    expect(items.map((i) => [i.title, i.pinned, i.detail])).toEqual([
      ['octo/newest', false, 'public · default main'],
      ['Octo/Real', true, 'On this machine · private · default main'],
      ['octo/oldest', false, 'public · default main'],
    ]);
    expect(pickList(items, '', { text: (i) => i.title, pinned: (i) => i.pinned === true }).shown.map((i) => i.title)).toEqual([
      'Octo/Real',
      'octo/newest',
      'octo/oldest',
    ]);
    expect(items[1]).toMatchObject({ key: '2', testID: 'agent.workspace.repo.2' });
  });

  it('pins nothing when no clone is there', () => {
    expect(repoPickerItems(repos, []).some((i) => i.pinned)).toBe(false);
  });
});

describe('branchPickerItems', () => {
  it("pins the repository's default branch, wherever GitHub lists it", () => {
    const items = branchPickerItems(['feature/a', 'feature/b', 'main'], 'main');
    expect(pickList(items, '', { text: (i) => i.title, pinned: (i) => i.pinned === true }).shown.map((i) => i.key)).toEqual([
      'main',
      'feature/a',
      'feature/b',
    ]);
    expect(items[2]).toMatchObject({ testID: 'agent.workspace.base.main', title: 'main' });
  });

  it('adds the default branch when GitHub\'s list stopped before it', () => {
    const items = branchPickerItems(['feature/a', 'feature/b'], 'main');
    expect(items.map((i) => [i.key, i.pinned])).toEqual([
      ['main', true],
      ['feature/a', false],
      ['feature/b', false],
    ]);
    expect(branchPickerItems(['main'], 'main')).toHaveLength(1);
  });
});

describe('machineRepoView', () => {
  const there = [copy('C:/L/real', 'octo/real'), copy('C:/L/x', 'octo/x')];

  it('on the server: the list at once, nothing pinned, nothing to ask', () => {
    expect(machineRepoView({ onMachine: false, answer: there, repo: 'octo/real' })).toEqual({
      listReady: true,
      onMachine: [],
      copies: null,
      target: null,
      failed: false,
    });
  });

  it('holds the list back until the machine answers, so no row moves under a finger', () => {
    expect(machineRepoView({ onMachine: true, answer: 'asking', repo: null })).toMatchObject({ listReady: false, copies: null, target: null });
  });

  it('pins what is there, and preselects a worktree of a copy of the chosen repository', () => {
    expect(machineRepoView({ onMachine: true, answer: there, repo: null })).toEqual({
      listReady: true,
      onMachine: there,
      copies: null,
      target: null,
      failed: false,
    });
    expect(machineRepoView({ onMachine: true, answer: there, repo: 'Octo/Real' })).toMatchObject({
      copies: [there[0]],
      target: { worktree: 'C:/L/real' },
    });
    expect(machineRepoView({ onMachine: true, answer: there, repo: 'octo/new' })).toMatchObject({ copies: [], target: 'new' });
  });

  it('keeps "could not ask" apart from "none there": said, and a new clone still possible', () => {
    expect(machineRepoView({ onMachine: true, answer: 'failed', repo: 'octo/real' })).toEqual({
      listReady: true,
      onMachine: [],
      copies: [],
      target: 'new',
      failed: true,
    });
  });
});
