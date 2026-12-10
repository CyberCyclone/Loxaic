/**
 * Where an agent conversation's files live — parsed once at creation, then
 * read by the prompt builder and the sandbox manager.
 *
 * A workspace is immutable after creation and there is no PATCH path for it,
 * on purpose. The system prompt is derived from it, and a prompt that changes
 * partway through a conversation invalidates the backend's cached prefix from
 * the first token onward (see this directory's AGENTS.md). Changing your
 * mind means a new conversation. The one exception is its custom image
 * (#253): the owner can move a conversation to another one, between runs,
 * through `replaceConversationSandbox` and nothing else — the trade being one
 * full re-read of the prompt on the next request.
 */
import { randomInt } from "node:crypto";
import { db, eq } from "@loxaic/db";
import { conversations } from "@loxaic/db/schema";
import type { LocalGithub, Workspace, WorkspaceImage } from "@loxaic/types";
import type { SandboxMode } from "../sandbox/provider.ts";
import { getConnection } from "../github/connection.ts";
import { getOwnerToken, GithubTokenUnreadableError } from "../github/connection.ts";
import { getBranch, getRepo, GithubApiError } from "../github/client.ts";
import { describeGithubPermissionFailure } from "../github/permissions.ts";
import { getExecutor, type ExecutorInfo } from "../executor/registry.ts";
import { isDrivePath, toWirePath } from "../executor/paths.ts";
import { NO_SHELL_MESSAGE } from "../executor/shell.ts";
import { listLocalRepos } from "../executor/local-repos.ts";
import { sameRepo } from "../executor/origin.ts";

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

const SCRATCH: Workspace = { kind: "scratch" };

/**
 * `owner/name` — the only shape GitHub itself accepts. `.` and `..` are
 * excluded as whole segments explicitly: `[\w.-]+` admits them, and
 * `repos/../user` normalises to `/user` in the API URL — a 200 whose body is
 * the viewer, not a repository, which then persisted a workspace with an
 * undefined repo and clone URL.
 */
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
function isRepoSlug(value: string): boolean {
  if (!REPO_RE.test(value)) return false;
  return value.split("/").every((segment) => segment !== "." && segment !== "..");
}

/**
 * A branch name git would accept. The subset of `git check-ref-format` that
 * matters for a name we are about to hand to `checkout -b`: no path-traversal
 * lookalikes, nothing that reads as an option, none of the characters git
 * reserves for refspecs and reflogs.
 */
export function isValidBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("@{") || name === "@") return false;
  // Control characters, space, and git's reserved set.
  // eslint-disable-next-line no-control-regex -- the point is to reject them.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return true;
}

function randomBranchSuffix(): string {
  return Math.random().toString(16).slice(2, 10);
}

/**
 * Narrows a client's workspace request into one the server has verified.
 *
 * For `github`, everything that matters comes from GitHub, not the client:
 * the repo is looked up with the owner's own token (so a repo they cannot see
 * is a 404 here, not a clone failure later), `cloneUrl` is what GitHub reports
 * for it, and `baseBranch` defaults to the repo's default branch. The client
 * chooses only the repo and, optionally, which branches.
 */
/**
 * A new folder's name: the day it was made and eight random letters from the
 * system's CSPRNG (36^8 a day), so two never share one in practice. The
 * executor's makeDir accepts an existing folder, because a sandbox recreated
 * after a reap must find its folder again; this name is what keeps a new
 * conversation out of another's.
 */
export function newFolderName(now = new Date(), random: (max: number) => number = randomInt): string {
  const day = now.toISOString().slice(0, 10);
  const suffix = Array.from({ length: 8 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[random(36)]).join("");
  return `${day}-${suffix}`;
}

/**
 * Which folder on the user's machine a local workspace uses.
 *
 * Work started from the machine itself (the request comes from the very
 * session its desktop signed in with) may use any folder the person picked
 * there. Started from anywhere else (their phone, the web, another desktop)
 * it starts inside that machine's own Loxaic folder (`defaultRoot`), so the
 * file tools work there and nowhere the person chose only on the machine.
 * It is not a boundary: with `direct` isolation the agent's commands run as
 * the user and reach whatever the user can (executor/AGENTS.md).
 * Applies to a desktop new enough to have that folder (`makeDir`); an older
 * one keeps the rule it was released with.
 *
 * `newFolder` makes a fresh folder inside the Loxaic folder, named here: a
 * client never names it, so it can never be a path of its choosing.
 */
function localFolder(
  executor: ExecutorInfo,
  path: string,
  newFolder: boolean,
  sessionId: string | undefined,
): { path: string; newFolder: boolean } {
  const defaultRoot = executor.defaultRoot ?? null;
  if (newFolder) {
    if (executor.capabilities.makeDir !== true) {
      throw new WorkspaceError("That machine's Loxaic app is too old to make a new folder — update it, or choose a folder.");
    }
    if (!defaultRoot || !samePath(path, defaultRoot)) {
      throw new WorkspaceError("A new folder can only be made in that machine's Loxaic folder");
    }
    return { path: `${defaultRoot.replace(/[\\/]+$/, "")}/${newFolderName()}`, newFolder: true };
  }
  const here = sessionId !== undefined && executor.sessionId === sessionId;
  if (executor.capabilities.makeDir === true && !here && !(defaultRoot && isUnderAnnouncedRoot(path, [defaultRoot]))) {
    throw new WorkspaceError(
      defaultRoot
        ? "From another device, work on that machine starts in its Loxaic folder"
        : "That machine has no Loxaic folder for work started from another device",
    );
  }
  return { path, newFolder: false };
}

/** Where a worktree of the clone at `clone` goes: inside it, in a folder the
 * server names (`newFolderName`), never the client. */
export function worktreePath(clone: string, name = newFolderName()): string {
  return `${clone.replace(/[\\/]+$/, "")}/.loxaic/worktrees/${name}`;
}

/**
 * A GitHub repository in a local workspace's folder.
 *
 * - In a new folder: cloned there when the sandbox is created. Checked here
 *   exactly as a server-side GitHub workspace is (the repository, its base
 *   branch, the token's read access), so a mistake is a 400 now rather than a
 *   failed first tool call.
 * - A worktree (`worktree`) of a clone already there: the clone is checked as
 *   for `reused`, the branches as for a new clone. The worktree is made, on
 *   its own new branch, when the sandbox is created, so every conversation on
 *   that repository gets its own checkout of the one clone.
 * - In a folder that is already there (`reused`): only if the machine itself
 *   says that folder is a clone of that repository, asked now; a client
 *   claiming so is not enough. Used as it is: no checkout, no reset.
 */
async function localGithub(
  raw: unknown,
  folder: { path: string; newFolder: boolean },
  executor: ExecutorInfo,
  ctx: { userId: string; sessionId?: string },
): Promise<LocalGithub> {
  const input = (raw ?? {}) as Record<string, unknown>;
  if (typeof input.repo !== "string" || !isRepoSlug(input.repo)) throw new WorkspaceError("workspace.github.repo must be owner/name");
  if (folder.newFolder) {
    const gh = await checkedBranches(input.repo, input, ctx);
    return { repo: gh.repo, cloneUrl: gh.cloneUrl, baseBranch: gh.baseBranch, branch: gh.branch };
  }
  const repo = await cloneOnMachineAt(folder.path, input.repo, executor);
  if (input.worktree === true) {
    const gh = await checkedBranches(input.repo, input, ctx);
    return { repo, cloneUrl: `https://github.com/${repo}.git`, baseBranch: gh.baseBranch, branch: gh.branch, worktreeOf: folder.path };
  }
  // The canonical address, not the clone's own origin: that is stored and
  // broadcast with the conversation, and an origin can carry a token.
  return { repo, cloneUrl: `https://github.com/${repo}.git`, reused: true };
}

/** The repository and branches, checked with GitHub as a server-side
 * GitHub workspace's are. */
async function checkedBranches(repo: string, input: Record<string, unknown>, ctx: { userId: string; sessionId?: string }) {
  const gh = await parseWorkspaceInput({ kind: "github", repo, baseBranch: input.baseBranch, branch: input.branch }, ctx);
  if (gh.kind !== "github") throw new WorkspaceError("workspace.github could not be checked");
  return gh;
}

/** The repository the clone at `path` is, as the machine itself says, asked
 * now: a client claiming the folder is a clone is not enough. */
async function cloneOnMachineAt(path: string, repo: string, executor: ExecutorInfo): Promise<string> {
  let repos;
  try {
    repos = await listLocalRepos(executor.executorId);
  } catch {
    // Asked and not answered: not the same as "no such clone".
    throw new WorkspaceError(`Couldn't ask ${executor.name} which clones are in its Loxaic folder — try again.`);
  }
  const match = repos?.find((r) => samePath(r.path, path) && r.repo !== null && sameRepo(r.repo, repo));
  if (!match?.repo) {
    throw new WorkspaceError(`That folder is not a clone of ${repo} in that machine's Loxaic folder`);
  }
  return match.repo;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (isDrivePath(p) ? toWirePath(p, "win32").toLowerCase() : p).replace(/[\\/]+$/, "");
  return norm(a) === norm(b);
}

export async function parseWorkspaceInput(raw: unknown, ctx: { userId: string; sessionId?: string }): Promise<Workspace> {
  if (raw === undefined || raw === null) return SCRATCH;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkspaceError("workspace must be an object");
  }
  const input = raw as Record<string, unknown>;

  if (input.kind !== "local" && input.image !== undefined && input.image !== null) {
    // Checked before anything else, GitHub's lookups included: a refused image
    // should not cost them.
    const image = await parseImageChoice(input.image, ctx.userId, input.kind === "github");
    const parsed = await parseWorkspaceInput({ ...input, image: undefined }, ctx);
    return parsed.kind === "local" ? parsed : { ...parsed, image };
  }
  if (input.kind === "local" && input.image !== undefined && input.image !== null) {
    throw new WorkspaceError("A folder on your own machine runs in Loxaic's own image; choosing another is not supported yet.");
  }

  if (input.kind === "scratch") return SCRATCH;

  if (input.kind === "github") {
    if (typeof input.repo !== "string" || !isRepoSlug(input.repo)) {
      throw new WorkspaceError("workspace.repo must be owner/name");
    }
    // The new branch's name depends on nothing GitHub knows, so it is checked
    // before any request goes out — a bad name should not cost a round trip.
    const branch = input.branch === undefined ? `loxaic/${randomBranchSuffix()}` : input.branch;
    if (typeof branch !== "string" || !isValidBranchName(branch)) {
      throw new WorkspaceError("workspace.branch is not a valid branch name");
    }
    const connection = await getConnection(ctx.userId);
    let token: string | null;
    try {
      token = await getOwnerToken(ctx.userId);
    } catch (err) {
      if (err instanceof GithubTokenUnreadableError) throw new WorkspaceError(err.message);
      throw err;
    }
    if (!connection || !token) {
      throw new WorkspaceError("GitHub is not connected — connect it in Settings first");
    }
    const [owner, name] = input.repo.split("/");
    let repo;
    try {
      repo = await getRepo(token, owner, name);
    } catch (err) {
      throw new WorkspaceError(`GitHub could not find ${input.repo}: ${(err as Error).message}`);
    }
    // The answer has to *be* a repository. Anything a lookup surprise hands
    // back — the viewer object, an error body with a 200 — is refused here,
    // as a 400 at creation, rather than persisted as a workspace whose system
    // prompt says "a clone of undefined" over an empty directory.
    if (typeof repo.full_name !== "string" || typeof repo.clone_url !== "string" || typeof repo.default_branch !== "string") {
      throw new WorkspaceError(`GitHub did not describe ${input.repo} as a repository`);
    }

    const baseBranch = input.baseBranch === undefined ? repo.default_branch : input.baseBranch;
    if (typeof baseBranch !== "string" || !isValidBranchName(baseBranch)) {
      throw new WorkspaceError("workspace.baseBranch is not a valid branch name");
    }
    if (branch === baseBranch) {
      throw new WorkspaceError("workspace.branch must differ from baseBranch — the agent works on its own branch");
    }

    // The lookup above only proves `Metadata: read`. Cloning needs
    // `Contents: read`, and until this check nothing between here and a
    // container ever asked for it — so a fine-grained token holding Metadata
    // alone got a green "Connected", a repository listed in the picker, a
    // workspace created, and a `git clone` that failed minutes later inside a
    // sandbox, reported only as GitHub's own misleading "Write access to
    // repository not granted". One request settles both remaining questions:
    // 403 is the missing permission, 404 is a base branch that is not there,
    // 200 is both fine.
    try {
      await getBranch(token, owner, name, baseBranch);
    } catch (err) {
      const status = err instanceof GithubApiError ? err.status : undefined;
      const permission = describeGithubPermissionFailure({
        status,
        message: (err as Error).message,
        repo: repo.full_name,
        need: "contents-read",
      });
      if (permission) throw new WorkspaceError(permission);
      if (status === 404) {
        throw new WorkspaceError(`GitHub has no branch named ${baseBranch} in ${repo.full_name}.`);
      }
      throw new WorkspaceError(`GitHub could not check ${repo.full_name}: ${(err as Error).message}`);
    }
    // `pr` is deliberately not read from the input: it is written by the
    // server when a pull request is opened, and a client claiming one exists
    // would make the Inspector link to a PR that was never created.
    return { kind: "github", repo: repo.full_name, baseBranch, branch, cloneUrl: repo.clone_url };
  }

  if (input.kind === "local") {
    if (typeof input.executorId !== "string" || input.executorId.length === 0) {
      throw new WorkspaceError("workspace.executorId must name one of your connected machines");
    }
    // The machine must be connected *now* and be this user's: a workspace
    // can only be created against a live executor, so "which folders are
    // allowed" is answered by that machine rather than taken on trust.
    const executor = getExecutor(input.executorId);
    if (executor?.userId !== ctx.userId) {
      throw new WorkspaceError("That machine is not connected — open the Loxaic desktop app on it and sign in there");
    }
    if (typeof input.path !== "string" || !isUnderAnnouncedRoot(input.path, executor.roots)) {
      throw new WorkspaceError("workspace.path must be a folder you have chosen on that machine");
    }
    // A Windows machine's folder is stored on the wire form (`C:/…`), which
    // every later check and the system prompt read.
    const path = isDrivePath(input.path) ? toWirePath(input.path, "win32") : input.path;
    const isolation = input.isolation === undefined ? "direct" : input.isolation;
    if (isolation !== "direct" && isolation !== "container") {
      throw new WorkspaceError("workspace.isolation must be direct or container");
    }
    // A Windows machine with no Git Bash cannot run a command directly; in a
    // container it can. Absent (an older executor) is a machine that could.
    if (isolation === "direct" && executor.capabilities.shell === false) {
      throw new WorkspaceError(`That machine cannot run commands directly yet. ${NO_SHELL_MESSAGE}`);
    }
    // Asked of the machine, not assumed: it reports whether a container engine
    // is actually running there, and a workspace that cannot be created is
    // better refused now than on the first tool call.
    if (isolation === "container" && !executor.capabilities.container) {
      throw new WorkspaceError(
        "That machine has no container engine running — start Docker or Podman there, or choose Direct.",
      );
    }
    const folder = localFolder(executor, path, input.newFolder === true, ctx.sessionId);
    const wantsGithub = input.github !== undefined && input.github !== null;
    // The clone and every git command after it use the machine's own GitHub
    // login, which a container on it does not have.
    if (wantsGithub && isolation === "container") {
      throw new WorkspaceError("A GitHub repository on a machine runs directly there, with its own GitHub login — choose Direct.");
    }
    const github = wantsGithub ? await localGithub(input.github, folder, executor, ctx) : undefined;
    // `executorName` comes from the live executor, never the client: it
    // goes into the system prompt, and a client naming the machine could
    // put anything there.
    return {
      kind: "local",
      executorId: input.executorId,
      executorName: executor.name,
      path: github?.worktreeOf ? worktreePath(github.worktreeOf) : folder.path,
      isolation,
      ...(folder.newFolder ? { newFolder: true as const } : {}),
      ...(github ? { github } : {}),
    };
  }

  throw new WorkspaceError("workspace.kind must be one of scratch, github, local");
}

/**
 * A custom image (#253) the creating owner may use, as the workspace records
 * it. The row is looked up by id and the rest filled in from it: the client
 * names only which one. Sandbox creation checks all of this again, since the
 * row, the policy and the sandbox mode can all change after this.
 */
export async function parseImageChoice(raw: unknown, ownerId: string, github: boolean): Promise<WorkspaceImage> {
  const id = (raw as { id?: unknown } | null)?.id;
  if (typeof id !== "string") throw new WorkspaceError("workspace.image must be { id }");
  const { getSandboxSettings } = await import("../settings.ts");
  const settings = getSandboxSettings();
  if (settings.mode !== "container") throw new WorkspaceError("Custom images need the container sandbox.");
  const { findImage } = await import("../images/store.ts");
  const { scopeOf, useRefusal } = await import("../images/access.ts");
  const row = await findImage(id);
  const refusal = useRefusal(row, settings.customImages, ownerId, { github });
  if (refusal || !row) throw new WorkspaceError(refusal ?? "That image no longer exists.");
  return { id: row.id, scope: scopeOf(row), reference: row.reference, label: row.label };
}

/**
 * Lexically under one of the roots the executor announced. Advisory: the
 * executor's own realpath check (executor/service.ts) is what actually
 * decides, on every call, and it does not trust this server's answer. What
 * this buys is a 400 at creation instead of a failed first tool call — and a
 * refusal to even *store* a path the machine has not agreed to. Separator
 * follows the root, since the executor may not run on this OS; a drive path
 * (a Windows machine's) is compared in either spelling and any case, as
 * Windows itself does.
 */
export function isUnderAnnouncedRoot(candidate: string, roots: string[]): boolean {
  if (candidate.length === 0 || candidate.includes("\0")) return false;
  const segments = candidate.split(/[\\/]/);
  if (segments.includes("..")) return false;
  if (isDrivePath(candidate)) {
    const c = toWirePath(candidate, "win32").toLowerCase().replace(/\/+$/, "");
    return roots.some((root) => {
      if (!isDrivePath(root)) return false;
      const r = toWirePath(root, "win32").toLowerCase().replace(/\/+$/, "");
      return c === r || c.startsWith(`${r}/`);
    });
  }
  for (const root of roots) {
    const sep = root.startsWith("/") ? "/" : "\\";
    const base = root.endsWith(sep) ? root.slice(0, -1) : root;
    if (candidate === base || candidate === root || candidate.startsWith(base + sep)) return true;
  }
  return false;
}

/** A stored row's workspace, with the pre-workspace null read as scratch. */
export function effectiveWorkspace(raw: unknown): Workspace {
  if (!raw || typeof raw !== "object") return SCRATCH;
  const ws = raw as Partial<Workspace>;
  if (ws.kind === "github" || ws.kind === "local") return ws as Workspace;
  // A scratch workspace is stored only when it carries an image (#253);
  // every other scratch row is the pre-workspace null.
  if (ws.kind === "scratch" && ws.image) return { kind: "scratch", image: ws.image };
  return SCRATCH;
}

export async function loadWorkspace(
  conversationId: string,
): Promise<{ ownerId: string; workspace: Workspace } | null> {
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
    columns: { ownerId: true, workspace: true },
  });
  if (!row) return null;
  return { ownerId: row.ownerId, workspace: effectiveWorkspace(row.workspace) };
}

/**
 * Records that a pull request was opened for this conversation's workspace.
 * The only way `workspace.pr` is ever written — never from a client, and
 * never anywhere but here, so "has a PR been opened" always means "did the
 * server's own createPull call succeed".
 *
 * Not a system-prompt input (see describeWorkspace's doc comment): this is
 * live state, and the prompt may only depend on what was true at creation.
 */
export async function setWorkspacePr(
  conversationId: string,
  pr: { number: number; url: string },
): Promise<void> {
  const row = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
    columns: { workspace: true },
  });
  const workspace = effectiveWorkspace(row?.workspace);
  if (workspace.kind !== "github") return;
  await db
    .update(conversations)
    .set({ workspace: { ...workspace, pr }, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
}

/**
 * The system-prompt sentence describing where the agent is working.
 *
 * Depends only on the immutable workspace and on which provider kind the
 * deployment runs — never on live state (whether a PR has been opened, whether
 * the sandbox is paused). Anything live would change the prompt between turns
 * and throw away the cached prefix. The container path is quoted literally
 * because it is fixed; the host path is not known until the sandbox exists,
 * so it is described rather than named.
 */
export function describeWorkspace(workspace: Workspace, mode: SandboxMode): string {
  const container = mode !== "host";
  const where = container
    ? "inside an isolated Linux sandbox container"
    : "directly on the host machine";
  const dir = container ? "/home/loxaic/repo (your working directory; relative paths resolve there)" : "your working directory";
  // Fixed for the conversation, like everything else here. Said so the model
  // does not assume Loxaic's own image's tools are all there.
  const image =
    workspace.kind !== "local" && workspace.image && container
      ? ` The sandbox runs the image ${workspace.image.label} (${workspace.image.reference}), ` +
        "not Loxaic's default, so the tools installed may differ from a typical setup; check before relying on one."
      : "";

  switch (workspace.kind) {
    case "scratch":
      // Never claim a checkout here: the prompt once told every conversation
      // a repository was checked out at /home/loxaic/repo when none was.
      return (
        `${where}. ${capitalize(dir)} is an empty scratch workspace, not a checked-out project. ` +
        "It belongs to this conversation and is kept between messages." +
        image
      );
    case "github":
      return (
        `${where}. ${capitalize(dir)} is a clone of the GitHub repository ${workspace.repo}, ` +
        `checked out on branch ${workspace.branch}, which was created from ${workspace.baseBranch}. ` +
        "Change files in place with fs_edit rather than rewriting them whole, and commit with clear " +
        "messages as you go. `git` and `gh` reach GitHub through Loxaic, which holds the user's " +
        "credentials, so neither needs logging in: read issues and pull requests with `gh issue view`, " +
        `\`gh pr view\` or \`gh api\`, push with \`git push origin ${workspace.branch}\`, and open the ` +
        `pull request with \`gh pr create --base ${workspace.baseBranch}\`. Only ${workspace.branch} can be ` +
        "pushed, the user is asked before anything is pushed or written to GitHub, and merging, closing " +
        "or deleting anything is theirs to do." +
        image
      );
    case "local": {
      const where =
        workspace.isolation === "container"
          ? `on the user's own machine (${workspace.executorName}), inside an isolated container ` +
            `with their directory ${workspace.path} mounted at /home/loxaic/repo (your working ` +
            "directory; relative paths resolve there). Changes to that directory are real and " +
            "immediate; nothing else on their machine is visible to you."
          : `directly on the user's own machine (${workspace.executorName}), in their directory ` +
            `${workspace.path}, with no sandbox. Every change you make is immediate and real.`;
      if (!workspace.github) return where;
      const { repo, reused, branch, baseBranch, worktreeOf } = workspace.github;
      if (reused) {
        return (
          `${where} It is the user's own existing clone of ${repo}, on whatever branch they left it, possibly with ` +
          "uncommitted changes of theirs: leave those alone unless asked. git uses that machine's own GitHub login."
        );
      }
      if (worktreeOf) {
        return (
          `${where} It is a git worktree of the user's own clone of ${repo} at ${worktreeOf}, on a new branch ${branch ?? ""} ` +
          `made from origin/${baseBranch ?? "its default branch"}. That clone and its other worktrees are theirs: leave them ` +
          "alone unless asked. git uses that machine's own GitHub login."
        );
      }
      return (
        `${where} It is a fresh clone of ${repo}, on a new branch ${branch ?? ""} made from ${baseBranch ?? "its default branch"}. ` +
        "git uses that machine's own GitHub login."
      );
    }
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
