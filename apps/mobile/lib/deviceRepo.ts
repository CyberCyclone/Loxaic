import type { DeviceRepo, GithubRepo } from '@loxaic/api-client';
import type { PickerItem } from './pickList';
import type { WorkspaceChoice } from './types';

/** Where a GitHub repository on one of the person's machines goes: a new
 * clone in a new folder, a new git worktree of a clone already there, or the
 * folder of a clone already there, used as it is. */
export type RepoTarget = 'new' | { worktree: string } | { existing: string };

/** The clones in that machine's Loxaic folder that are this repository
 * (GitHub ignores case). Clones of anything else are never offered. */
export function copiesOf(list: DeviceRepo[], repo: string): DeviceRepo[] {
  const want = repo.toLowerCase();
  return list.filter((c) => c.repo?.toLowerCase() === want);
}

/** Preselected once the machine has answered: a new clone when there is no
 * copy, otherwise a new worktree of the first, so every conversation on that
 * repository gets its own branch and folder without being asked. */
export function initialTarget(copies: DeviceRepo[]): RepoTarget {
  const first = copies.at(0);
  return first ? { worktree: first.path } : 'new';
}

/** The machine's answer to "which clones are in your Loxaic folder?". */
export type MachineAnswer = 'asking' | 'failed' | DeviceRepo[];

export interface MachineRepoView {
  /** The repository list can be shown. On a machine, not until it has
   * answered: the clones there are listed first, and rows that moved when the
   * answer came would move under a finger about to tap one. */
  listReady: boolean;
  /** The clones to list first. */
  onMachine: DeviceRepo[];
  /** The chosen repository's copies there; null until that is known. */
  copies: DeviceRepo[] | null;
  /** What is preselected for the chosen repository; null until known. */
  target: RepoTarget | null;
  /** The machine could not be asked. Said so, with a way to ask again:
   * never taken as "none there", though a new clone stays possible. */
  failed: boolean;
}

/** What the chooser makes of the machine's answer, for a repository on one
 * of the person's machines (`onMachine`) or on the server. */
export function machineRepoView(args: { onMachine: boolean; answer: MachineAnswer; repo: string | null }): MachineRepoView {
  const { onMachine, answer, repo } = args;
  if (!onMachine) return { listReady: true, onMachine: [], copies: null, target: null, failed: false };
  if (answer === 'asking') return { listReady: false, onMachine: [], copies: null, target: null, failed: false };
  if (answer === 'failed') return { listReady: true, onMachine: [], copies: repo ? [] : null, target: repo ? 'new' : null, failed: true };
  const copies = repo ? copiesOf(answer, repo) : null;
  return { listReady: true, onMachine: answer, copies, target: copies ? initialTarget(copies) : null, failed: false };
}

/** Whether the target takes the base branch and the new branch's name. */
export function makesBranch(target: RepoTarget | null): boolean {
  return target === 'new' || (target !== null && 'worktree' in target);
}

/** The workspace for that choice. A new clone names only the Loxaic folder:
 * the server names the new folder inside it, and checks the repository and
 * branches. A worktree names the clone it is made from: the server names its
 * folder inside that clone. An existing copy is used as it is, on whatever
 * branch it is on. */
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
  if (target !== 'new' && 'existing' in target) {
    return { ...base, path: target.existing, github: { repo, reused: true } };
  }
  const branch = args.branch.trim();
  if (args.baseBranch === '' || branch === '') return null;
  if (target === 'new') {
    if (!executor.defaultRoot) return null;
    return { ...base, path: executor.defaultRoot, newFolder: true, github: { repo, baseBranch: args.baseBranch, branch } };
  }
  return { ...base, path: target.worktree, github: { repo, baseBranch: args.baseBranch, branch, worktree: true } };
}

/** What "Use this workspace" waits on, as the chooser knows it. */
export interface ChooserState {
  where: 'remote' | 'local';
  /** Remote: what the workspace starts as, and whether the image list allows confirming. */
  source: 'scratch' | 'github';
  imagesReady: boolean;
  /** Local: the machine chosen, if any. */
  machine: { name: string; defaultRoot: string | null } | null;
  /** That machine can't run commands directly (Windows without Git Bash) and Direct is chosen. */
  noShellDirect: boolean;
  /** Local: a GitHub repository rather than a folder. */
  deviceRepo: boolean;
  folderChosen: boolean;
  /** The repository chosen, if any (`owner/name`). */
  repo: string | null;
  /** Local repository: null while the machine is still being asked. */
  target: RepoTarget | null;
  baseBranch: string;
  branch: string;
}

/**
 * Why "Use this workspace" cannot be pressed yet, in a sentence for under it;
 * null when it can. The button is enabled exactly when this is null, so it is
 * never disabled without something on screen saying why.
 */
export function confirmBlockedReason(s: ChooserState): string | null {
  if (s.where === 'remote') {
    if (!s.imagesReady) return 'Checking which images you can use…';
    if (s.source === 'scratch') return null;
    if (s.repo === null) return 'Choose a repository.';
    return branchReason(s);
  }
  if (s.machine === null) return 'Choose a machine.';
  if (s.noShellDirect) return `${s.machine.name} can't run commands directly yet: install Git for Windows there, or choose Container.`;
  if (!s.deviceRepo) return s.folderChosen ? null : 'Choose a folder.';
  if (s.repo === null) return 'Choose a repository.';
  if (s.target === null) return `Checking whether ${s.repo} is already on ${s.machine.name}…`;
  if (!makesBranch(s.target)) return null;
  if (s.target === 'new' && !s.machine.defaultRoot) return `${s.machine.name} has no Loxaic folder to clone into.`;
  return branchReason(s);
}

function branchReason(s: ChooserState): string | null {
  if (s.baseBranch === '') return 'Choose a branch to start from.';
  if (s.branch.trim() === '') return 'Name the new branch to work on.';
  return null;
}

/** The repository picker's rows: those with a clone on the chosen machine
 * first and saying so, the rest in GitHub's order (most recently pushed). */
export function repoPickerItems(repos: GithubRepo[], onMachine: DeviceRepo[]): PickerItem[] {
  const here = new Set(onMachine.flatMap((c) => (c.repo ? [c.repo.toLowerCase()] : [])));
  return repos.map((r) => {
    const pinned = here.has(r.full_name.toLowerCase());
    return {
      key: String(r.id),
      title: r.full_name,
      detail: `${pinned ? 'On this machine · ' : ''}${r.private ? 'private' : 'public'} · default ${r.default_branch}`,
      testID: `agent.workspace.repo.${String(r.id)}`,
      pinned,
    };
  });
}

/** The base-branch picker's rows: the repository's default first, and there
 * even when GitHub's list stopped before it (the server reads ten pages). */
export function branchPickerItems(branches: string[], defaultBranch: string | null): PickerItem[] {
  const names = defaultBranch !== null && !branches.includes(defaultBranch) ? [defaultBranch, ...branches] : branches;
  return names.map((b) => ({ key: b, title: b, testID: `agent.workspace.base.${b}`, pinned: b === defaultBranch }));
}
