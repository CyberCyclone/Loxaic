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

/** What the chooser knows of the clones in a machine's Loxaic folder. The
 * last answer is kept while the machine is asked again (on each repository
 * picked, on "Try again", when the server is back), so the list never
 * vanishes under a finger; it is for one machine only. */
export interface MachineRepos {
  executor: string | null;
  /** The last answer, null until the first. */
  last: DeviceRepo[] | null;
  asking: boolean;
  /** The last ask failed. */
  failed: boolean;
}

export const MACHINE_UNASKED: MachineRepos = { executor: null, last: null, asking: false, failed: false };

/** Asking `executor` (again): another machine's answer is never kept. */
export function askMachine(s: MachineRepos, executor: string): MachineRepos {
  return s.executor === executor ? { ...s, asking: true } : { executor, last: null, asking: true, failed: false };
}

export function machineAnswered(list: DeviceRepo[]): Pick<MachineRepos, 'last' | 'asking' | 'failed'> {
  return { last: list, asking: false, failed: false };
}

/** How long the repository list waits for the machine's first answer before
 * it is shown anyway; the server gives the machine up to 30 s. */
export const MACHINE_WAIT_MS = 3_000;

/** One empty list, so a memo keyed on it holds. */
const NONE: DeviceRepo[] = [];

export interface MachineRepoView {
  /** The repository list can be shown: the machine has answered or failed
   * once, or it has been waited for long enough (`waitedOut`). Until then a
   * row could move under a finger about to tap it, when the clones there
   * are pinned first. */
  listReady: boolean;
  /** The clones there, from the last answer. */
  onMachine: DeviceRepo[];
  /** The chosen repository's copies there; null until the machine has
   * answered since it was chosen. */
  copies: DeviceRepo[] | null;
  /** What is preselected for the chosen repository; null until known. */
  target: RepoTarget | null;
  /** The machine could not be asked. Said so, with a way to ask again:
   * never taken as "none there", though a new clone stays possible. */
  failed: boolean;
  /** Its first answer is still awaited: said beside the list. */
  checking: boolean;
}

/** What the chooser makes of the machine's answer, for a repository on one
 * of the person's machines (`onMachine`) or on the server. */
export function machineRepoView(args: { onMachine: boolean; state: MachineRepos; repo: string | null; waitedOut: boolean }): MachineRepoView {
  const { onMachine, state, repo } = args;
  if (!onMachine) return { listReady: true, onMachine: NONE, copies: null, target: null, failed: false, checking: false };
  const failed = state.failed && !state.asking;
  const listReady = state.last !== null || failed || args.waitedOut;
  const checking = state.last === null && !failed;
  const known = repo !== null && !state.asking && (failed || state.last !== null);
  const copies = known ? (failed ? [] : copiesOf(state.last ?? NONE, repo)) : null;
  return { listReady, onMachine: state.last ?? NONE, copies, target: copies ? initialTarget(copies) : null, failed, checking };
}

/** The clones the open repository list puts first. A list already showing
 * keeps the order it was shown in until it is closed (`shownWith`, null
 * when it has not been shown since it opened); a later answer reorders it
 * at the next opening, never under a finger. */
export function listPins(args: { open: boolean; shownWith: DeviceRepo[] | null; answer: DeviceRepo[] }): DeviceRepo[] {
  return args.open && args.shownWith !== null ? args.shownWith : args.answer;
}

/** Whether a failed ask is made again: when the server has just come back. */
export function asksAgainOnReconnect(was: boolean, now: boolean, failed: boolean): boolean {
  return failed && now && !was;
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
 * say so, and those in `pins` come first; the rest in GitHub's order (most
 * recently pushed). */
export function repoPickerItems(repos: GithubRepo[], onMachine: DeviceRepo[], pins: DeviceRepo[] = onMachine): PickerItem[] {
  const names = (list: DeviceRepo[]) => new Set(list.flatMap((c) => (c.repo ? [c.repo.toLowerCase()] : [])));
  const here = names(onMachine);
  const first = names(pins);
  return repos.map((r) => {
    const name = r.full_name.toLowerCase();
    return {
      key: String(r.id),
      title: r.full_name,
      detail: `${here.has(name) ? 'On this machine · ' : ''}${r.private ? 'private' : 'public'} · default ${r.default_branch}`,
      testID: `agent.workspace.repo.${String(r.id)}`,
      pinned: first.has(name),
    };
  });
}

/** The base-branch picker's rows: the repository's default first, and there
 * even when GitHub's list stopped before it (the server reads ten pages). */
export function branchPickerItems(branches: string[], defaultBranch: string | null): PickerItem[] {
  const names = defaultBranch !== null && !branches.includes(defaultBranch) ? [defaultBranch, ...branches] : branches;
  return names.map((b) => ({ key: b, title: b, testID: `agent.workspace.base.${b}`, pinned: b === defaultBranch }));
}
