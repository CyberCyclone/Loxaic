import { describe, expect, it } from 'vitest';
import type { DeviceRepo } from '@loxaic/api-client';
import { copiesOf, deviceRepoWorkspace, initialTarget } from './deviceRepo';

const copy = (path: string, repo: string | null): DeviceRepo => ({ path, repo, origin: null, branch: 'main', changes: 0 });
const executor = { id: 'pc', name: "Casey's PC", defaultRoot: 'C:/Users/casey/Loxaic' };

describe('copiesOf', () => {
  it('offers only clones of that repository, whatever its case', () => {
    const list = [copy('C:/L/a', 'Octo/Real'), copy('C:/L/b', 'octo/other'), copy('C:/L/c', null)];
    expect(copiesOf(list, 'octo/real').map((c) => c.path)).toEqual(['C:/L/a']);
  });
});

describe('initialTarget', () => {
  it('clones without asking when there is no copy, and asks when there is', () => {
    expect(initialTarget([])).toBe('new');
    expect(initialTarget([copy('C:/L/a', 'octo/real')])).toBeNull();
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

  it('cannot clone without a Loxaic folder, a base branch or a branch name', () => {
    const args = { executor, isolation: 'direct' as const, repo: 'octo/real', target: 'new' as const, baseBranch: 'main', branch: 'loxaic/x' };
    expect(deviceRepoWorkspace({ ...args, executor: { ...executor, defaultRoot: null } })).toBeNull();
    expect(deviceRepoWorkspace({ ...args, baseBranch: '' })).toBeNull();
    expect(deviceRepoWorkspace({ ...args, branch: '  ' })).toBeNull();
  });
});
