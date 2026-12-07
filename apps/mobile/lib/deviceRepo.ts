import type { DeviceRepo } from '@loxaic/api-client';
import type { WorkspaceChoice } from './types';

/** Where a GitHub repository on one of the person's machines goes: a new
 * clone in a new folder, or the folder of a clone already there. */
export type RepoTarget = 'new' | { existing: string };

/** The clones in that machine's Loxaic folder that are this repository
 * (GitHub ignores case). Clones of anything else are never offered. */
export function copiesOf(list: DeviceRepo[], repo: string): DeviceRepo[] {
  const want = repo.toLowerCase();
  return list.filter((c) => c.repo?.toLowerCase() === want);
}

/** What to ask once the machine has answered: nothing when there is no copy
 * (a new clone, without asking), or the choice between the copies and a new one. */
export function initialTarget(copies: DeviceRepo[]): RepoTarget | null {
  return copies.length === 0 ? 'new' : null;
}

/** The workspace for that choice. A new clone names only the Loxaic folder:
 * the server names the new folder inside it, and checks the repository and
 * branches. An existing copy is used as it is, on whatever branch it is on. */
export function deviceRepoWorkspace(args: {
  executor: { id: string; name: string; defaultRoot: string | null };
  isolation: 'direct' | 'container';
  repo: string;
  target: RepoTarget;
  baseBranch: string;
  branch: string;
}): Extract<WorkspaceChoice, { kind: 'local' }> | null {
  const { executor, isolation, repo, target } = args;
  const base = { kind: 'local' as const, executorId: executor.id, executorName: executor.name, isolation };
  if (target === 'new') {
    const branch = args.branch.trim();
    if (!executor.defaultRoot || args.baseBranch === '' || branch === '') return null;
    return { ...base, path: executor.defaultRoot, newFolder: true, github: { repo, baseBranch: args.baseBranch, branch } };
  }
  return { ...base, path: target.existing, github: { repo, reused: true } };
}
