/**
 * The sandbox provider for `local` workspaces: a directory on the user's own
 * machine, reached through that machine's connected executor
 * (executor/registry.ts). Same `SandboxHandle` shape as the other two, so
 * the tool loop, the manager, and the routes never know the difference —
 * every method is one `callExecutor` round trip.
 *
 * Never selected by SANDBOX_MODE or an admin setting, only by a
 * conversation's workspace (agent/sandbox-manager.ts). It ignores the
 * server's own sandbox posture entirely — `allowNetwork`, host mode,
 * `hostingBlockedReason()` — because nothing here executes on the server.
 *
 * A persisted ref is `<executorId>:<ref>`: the id names the socket, and the
 * rest is what that machine calls the sandbox — the directory's real path for
 * a direct workspace, or `container:<id>` for a container-isolated one. Split
 * on the first colon, which ws/executor.ts forbids in an id and a Windows
 * drive letter puts second.
 */
import {
  callExecutor,
  ExecutorOfflineError,
  executorName,
  getExecutor,
  openExecutorTerminal,
} from "../executor/registry.ts";
import {
  CREATE_TIMEOUT_MS,
  DEFAULT_EXEC_TIMEOUT_MS,
  EXEC_TIMEOUT_MARGIN_MS,
  LOCAL_CONTAINER_PREFIX,
  type CreateResult,
  type ExecCallResult,
  type FileTreeResult,
  type ReadLinesResult,
  type SearchResult,
} from "../executor/protocol.ts";
import { isDrivePath, toWirePath } from "../executor/paths.ts";
import { CONTAINER_ROOT, CONTAINER_WORKDIR } from "./container-engine.ts";
import { GIT_NO_PROMPT, gitSafeArgs } from "./git.ts";
import type { CreateSandboxConfig, SandboxFiles, SandboxHandle, SandboxProvider, TerminalSession } from "./provider.ts";

export function encodeExecutorRef(executorId: string, ref: string): string {
  return `${executorId}:${ref}`;
}

export function decodeExecutorRef(persisted: string): { executorId: string; ref: string } {
  const i = persisted.indexOf(":");
  if (i <= 0 || i === persisted.length - 1) throw new Error(`malformed executor sandbox ref: ${persisted}`);
  return { executorId: persisted.slice(0, i), ref: persisted.slice(i + 1) };
}

function isOnline(executorId: string): boolean {
  return getExecutor(executorId) !== null;
}

/**
 * Where the sandbox's files sit, from the ref alone. A direct workspace *is*
 * the folder; a container-isolated one has the image's layout with that
 * folder mounted at the workdir. Derived here rather than asked for, so an
 * attach stays a local operation — the executor would otherwise have to be
 * round-tripped before the handle could say anything about itself.
 */
function layoutOf(ref: string): { root: string; workdir: string } {
  if (isContainerRef(ref)) return { root: CONTAINER_ROOT, workdir: CONTAINER_WORKDIR };
  // A Windows machine's folder on the wire form (`C:/…`), whatever an older
  // executor stored it as: resolvePath roots its checks on this.
  const dir = isDrivePath(ref) ? toWirePath(ref, "win32") : ref;
  return { root: dir, workdir: dir };
}

/** Whether a shell on this ref will be a real terminal. Derived rather than
 * asked, for the same reason the layout is: `openTerminal` returns before the
 * far side has answered anything, and the client is told at that moment. A
 * container's terminal is a PTY (Docker allocates one inside it); a
 * directory's is bash over pipes. */
function isContainerRef(ref: string): boolean {
  return ref.startsWith(LOCAL_CONTAINER_PREFIX);
}

function makeHandle(executorId: string, ref: string): SandboxHandle {
  const layout = layoutOf(ref);
  const call = <T>(method: Parameters<typeof callExecutor>[1], params: object, timeoutMs?: number) =>
    callExecutor<T>(executorId, method, { ref, ...params }, timeoutMs === undefined ? {} : { timeoutMs });

  // Asked on each use, not fixed at attach: the machine may reconnect as a
  // newer executor. Never for a container, whose files are inside it.
  const files: SandboxFiles = {
    readLines: (filePath, offset, limit) => call<ReadLinesResult>("readLines", { path: filePath, offset, limit }),
    grep: (pattern, searchPath) => call<SearchResult>("grep", { pattern, ...(searchPath === undefined ? {} : { path: searchPath }) }, 35_000),
    glob: (pattern, searchPath) => call<SearchResult>("glob", { pattern, ...(searchPath === undefined ? {} : { path: searchPath }) }, 35_000),
  };

  return {
    provider: "executor",
    ref: encodeExecutorRef(executorId, ref),
    get files() {
      return !isContainerRef(ref) && getExecutor(executorId)?.capabilities.files === true ? files : undefined;
    },
    root: layout.root,
    workdir: layout.workdir,

    exec: (command, options) => {
      // The signal never goes *on* the wire — an AbortSignal serialises to
      // `{}` — it rides beside the call, and aborting sends `exec.cancel`
      // naming this call's id. The executor then kills the command's process
      // group on its own machine and answers the original call normally, so
      // partial output survives (#119).
      const { signal, ...wireOptions } = options ?? {};
      // Nothing is sent for a signal that is already aborted — after a Stop
      // every remaining call in a batch arrives so — matching the container
      // and host providers, which do not start the command either.
      if (signal?.aborted) {
        return Promise.resolve({ stdout: "", stderr: "… [stopped by the user]", exitCode: 130, truncated: false, timedOut: false });
      }
      return callExecutor<ExecCallResult>(
        executorId,
        "exec",
        { ref, command, ...(Object.keys(wireOptions).length > 0 ? { options: wireOptions } : {}) },
        {
          timeoutMs: (options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS) + EXEC_TIMEOUT_MARGIN_MS,
          ...(signal ? { signal } : {}),
        },
      );
    },

    readFile: (filePath) => call<string>("readFile", { path: filePath }),

    async writeFile(filePath, content) {
      await call("writeFile", { path: filePath, content });
    },

    async writeFileBinary(filePath, data) {
      await call("writeFileBinary", { path: filePath, dataBase64: data.toString("base64") });
    },

    fileTree: (treePath) => call<FileTreeResult>("fileTree", treePath === undefined ? {} : { path: treePath }),

    // Streamed over the executor's own socket rather than wrapped in a
    // request/response call — a shell is a conversation, not a question.
    // eslint-disable-next-line @typescript-eslint/require-await -- interface is async; opening is a send, with nothing to await.
    async openTerminal(): Promise<TerminalSession> {
      const dataListeners: ((data: string) => void)[] = [];
      const closeListeners: (() => void)[] = [];
      const terminal = openExecutorTerminal(executorId, ref, {
        onData: (data) => { for (const l of dataListeners) l(data); },
        onExit: (error) => {
          // A refusal from the far side (an un-approved directory, a machine
          // that went away mid-session) is the only explanation the user will
          // get, so it goes into the stream they are looking at rather than
          // into a log they are not.
          if (error) for (const l of dataListeners) l(`\r\n[${error}]\r\n`);
          for (const l of closeListeners) l();
        },
      });
      return {
        // A container on that machine gives a real PTY; a plain directory is
        // bash over pipes, like the host provider it runs.
        tty: isContainerRef(ref),
        write: (data) => { terminal.write(data); },
        resize: (cols, rows) => { terminal.resize(cols, rows); },
        onData: (listener) => { dataListeners.push(listener); },
        onClose: (listener) => { closeListeners.push(listener); },
        close: () => { terminal.close(); },
      };
    },

    async isRunning() {
      if (!isOnline(executorId)) return false;
      return call<boolean>("isRunning", {});
    },

    // Throws when offline rather than answering false: "cannot ask" must
    // never be recorded as "destroyed" (see markDeadRowsDestroyed), and the
    // directory is almost certainly still there on a machine that is merely
    // not connected right now.
    async exists() {
      if (!isOnline(executorId)) throw new ExecutorOfflineError(executorName(executorId));
      return call<boolean>("exists", {});
    },

    async start() {
      // Offline throws ExecutorOfflineError through callExecutor, which is
      // what makes resume() report "not resumable" and the manager fall
      // through to a clear tool error rather than creating a second row.
      await call("start", {});
    },

    // Neither ever touches the user's *folder* — it is theirs and predates
    // us. For a direct workspace there is nothing else to act on, so
    // forgetting the row is the whole operation; a container-isolated one has
    // a container to pause and, for destroy, to remove. Either way an offline
    // machine has nothing reachable, and skipping is right: the container is
    // still there when it comes back.
    async stop() {
      if (!isOnline(executorId)) return;
      await call("stop", {}).catch(() => undefined);
    },

    async destroy() {
      if (!isOnline(executorId)) return;
      await call("destroy", {}).catch(() => undefined);
    },
  };
}

/** How long a clone on the user's machine may take: a big repository over a
 * home connection. */
const CLONE_TIMEOUT_MS = 10 * 60_000;

/**
 * Clones a GitHub repository into a new folder on the user's machine, through
 * that machine's own git login (Git Credential Manager, `gh auth`): the Loxaic
 * GitHub token stays on the server, as everywhere a local workspace is
 * concerned. Skipped when the folder already holds a clone (a sandbox
 * recreated after a reap), so it is never cloned twice over itself.
 */
async function cloneOnMachine(
  handle: SandboxHandle,
  clone: { repo: string; url: string; baseBranch: string; branch: string },
  machine: string,
): Promise<void> {
  const git = (args: string[]) => handle.exec(["git", ...args], { workdir: handle.workdir, timeoutMs: 15_000 });
  // The folder's own clone, not one it merely sits inside: an empty prefix is
  // the top of a work tree, and a Loxaic folder kept in git is not this repo.
  const already = await git(["rev-parse", "--show-prefix"]);
  if (already.exitCode === 0 && already.stdout.trim() === "") {
    // A clone that was stopped part-way (the timeout kills it) leaves a .git
    // with no commit: not a clone to work in, and not one to clone over.
    if ((await git(["rev-parse", "--verify", "-q", "HEAD"])).exitCode !== 0) {
      throw new Error(
        `The clone of ${clone.repo} on ${machine} did not finish. Delete its folder there (${handle.workdir}) and start a new conversation.`,
      );
    }
    // Cloned, but its branch never started (that step failed last time):
    // start it now. Present is done; whatever branch it is on stays.
    if ((await git(["rev-parse", "--verify", "-q", `refs/heads/${clone.branch}`])).exitCode !== 0) {
      await startBranch(handle, clone, machine);
    }
    return;
  }
  const cloned = await handle.exec(["git", "clone", "--branch", clone.baseBranch, "--", clone.url, "."], {
    workdir: handle.workdir,
    timeoutMs: CLONE_TIMEOUT_MS,
    // Never wait on a username prompt: there is no terminal, and the person
    // may be on another device. Not signed in fails now, with what to do.
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
  if (cloned.exitCode !== 0) {
    const why = (cloned.stderr || cloned.stdout).trim().split("\n").slice(-3).join(" ");
    const signIn = `Sign in to GitHub on ${machine} (\`gh auth login\`, or Git Credential Manager), then try again.`;
    throw new Error(`Could not clone ${clone.repo} on ${machine}${why ? `: ${why}` : ""}. ${signIn}`);
  }
  await startBranch(handle, clone, machine);
}

async function startBranch(handle: SandboxHandle, clone: { repo: string; branch: string }, machine: string): Promise<void> {
  const branched = await handle.exec(["git", "checkout", "-b", clone.branch], { workdir: handle.workdir, timeoutMs: 30_000 });
  if (branched.exitCode !== 0) {
    throw new Error(`Cloned ${clone.repo} on ${machine}, but could not start branch ${clone.branch}: ${branched.stderr.trim()}`);
  }
}

/**
 * Makes `worktree` a git worktree of the clone `cloneHandle` is on, on a new
 * branch from the remote's base branch, through that machine's own git login.
 * Skipped when it already is one (a sandbox recreated after a reap). Every git
 * command here runs with hooks and fsmonitor off: `worktree add` would run the
 * clone's own `post-checkout`.
 */
async function worktreeOnMachine(
  cloneHandle: SandboxHandle,
  clone: { repo: string; baseBranch: string; branch: string },
  worktree: string,
  machine: string,
): Promise<void> {
  const git = (args: string[], timeoutMs = 30_000) =>
    cloneHandle.exec(["git", ...gitSafeArgs(), ...args], { workdir: cloneHandle.workdir, timeoutMs, env: GIT_NO_PROMPT });
  // Its own work tree's top (an empty prefix) with a commit: already made.
  const already = await git(["-C", worktree, "rev-parse", "--show-prefix"]);
  if (already.exitCode === 0 && already.stdout.trim() === "" && (await git(["-C", worktree, "rev-parse", "--verify", "-q", "HEAD"])).exitCode === 0) {
    return;
  }
  // A worktree folder the person deleted is still registered, and blocks
  // making one at that path again.
  await git(["worktree", "prune"]);
  const base = `refs/remotes/origin/${clone.baseBranch}`;
  // An explicit refspec: a clone made with --single-branch of another branch
  // would not otherwise update this one.
  const fetched = await git(["fetch", "origin", `+refs/heads/${clone.baseBranch}:${base}`], CLONE_TIMEOUT_MS);
  // Not fetched (offline, signed out): the copy of the base branch already
  // there will do, as long as there is one.
  if (fetched.exitCode !== 0 && (await git(["rev-parse", "--verify", "-q", base])).exitCode !== 0) {
    const why = lastLines(fetched);
    throw new Error(
      `Could not fetch ${clone.baseBranch} of ${clone.repo} on ${machine}${why ? `: ${why}` : ""}. ` +
        `Sign in to GitHub on ${machine} (\`gh auth login\`, or Git Credential Manager), then try again.`,
    );
  }
  // The branch is already there when its worktree's folder was deleted: the
  // agent's commits on it are kept, and it is checked out again. Otherwise a
  // new one, with --no-track: a bare `git push` must never land on the base.
  const hasBranch = (await git(["rev-parse", "--verify", "-q", `refs/heads/${clone.branch}`])).exitCode === 0;
  const added = await git(
    hasBranch ? ["worktree", "add", worktree, clone.branch] : ["worktree", "add", "--no-track", "-b", clone.branch, worktree, base],
  );
  if (added.exitCode !== 0) {
    const why = lastLines(added);
    throw new Error(`Could not make a worktree of ${clone.repo} on ${machine}${why ? `: ${why}` : ""}`);
  }
  // Keeps the worktrees out of the clone's own `git status`; theirs if they
  // already wrote one.
  const ignore = ".loxaic/.gitignore";
  const present = await cloneHandle.readFile(ignore).then(() => true, () => false);
  if (!present) await cloneHandle.writeFile(ignore, "*\n");
}

function lastLines(r: { stdout: string; stderr: string }): string {
  return (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
}

let provider: SandboxProvider | null = null;

export function getExecutorProvider(): SandboxProvider {
  provider ??= {
    kind: "executor",

    // The provider is always "available" in the sense the status endpoint
    // asks about — it is a per-machine question, answered per call.
    // eslint-disable-next-line @typescript-eslint/require-await -- interface is async.
    async available() {
      return { ok: true };
    },

    async create(_userId: string, config: CreateSandboxConfig) {
      const local = config.local;
      if (!local) throw new Error("an executor sandbox needs a local workspace to say which machine and directory");
      const executor = getExecutor(local.executorId);
      if (!executor) throw new ExecutorOfflineError(executorName(local.executorId));
      // The machine must be the conversation owner's. A shared editor may
      // trigger the first tool call, and by sharing the owner agreed to
      // that — but nobody's workspace may name a machine registered by
      // someone else.
      if (executor.userId !== local.ownerId) {
        throw new Error("This workspace's machine is registered to a different user");
      }
      // A worktree: made from a handle on its clone, then used through one
      // of its own. The executor judges both folders by its own roots.
      if (local.clone?.worktreeOf) {
        if (local.isolation !== "direct") throw new Error("A worktree on a machine runs directly there, with its own GitHub login");
        const cloneRef = await callExecutor<CreateResult>(local.executorId, "create", { path: local.clone.worktreeOf, isolation: "direct" });
        await worktreeOnMachine(makeHandle(local.executorId, cloneRef.ref), local.clone, local.path, executor.name);
        const { ref } = await callExecutor<CreateResult>(local.executorId, "create", { path: local.path, isolation: "direct" });
        return makeHandle(local.executorId, ref);
      }
      const { ref } = await callExecutor<CreateResult>(
        local.executorId,
        "create",
        { path: local.path, isolation: local.isolation, ...(local.makeDir ? { makeDir: true } : {}) },
        // The first container-isolated workspace on a machine builds the
        // sandbox image, which is minutes rather than seconds. A direct one
        // is a realpath and a stat, and gets the ordinary deadline: the run
        // holds its inference slot through this call, so a connected-but-
        // wedged laptop must not be able to stall the queue for ten minutes
        // over a check that takes milliseconds.
        local.isolation === "container" ? { timeoutMs: CREATE_TIMEOUT_MS } : {},
      );
      const handle = makeHandle(local.executorId, ref);
      if (local.clone) await cloneOnMachine(handle, local.clone, executor.name);
      return handle;
    },

    // Does not verify — the interface says so — but does refuse an offline
    // machine outright, so the manager's "existing row" path fails with the
    // offline message instead of recording the directory as destroyed.
    // eslint-disable-next-line @typescript-eslint/require-await -- interface is async.
    async attach(persisted: string) {
      const { executorId, ref } = decodeExecutorRef(persisted);
      if (!isOnline(executorId)) throw new ExecutorOfflineError(executorName(executorId));
      return makeHandle(executorId, ref);
    },
  };
  return provider;
}
