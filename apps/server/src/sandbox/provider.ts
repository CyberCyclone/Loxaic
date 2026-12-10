/**
 * Sandbox execution is behind this interface so the rest of the codebase
 * (agent executor, routes, WS terminal) never touches a container engine
 * type directly — that's what makes SANDBOX_MODE=host a same-shaped
 * alternative instead of a parallel code path.
 */

import { getSandboxSettings } from "../settings.ts";

/**
 * Which provider owns a sandbox. `container` and `host` are the two the
 * server itself can run; `executor` is a directory on a *user's own machine*,
 * driven over `/ws/executor` by the desktop app there (sandbox/executor-
 * provider.ts). It is deliberately absent from `SandboxMode`: it is chosen by
 * a conversation's `local` workspace, never by the deployment's SANDBOX_MODE
 * or an admin setting, and nothing may let a caller pick it per request —
 * `POST /v1/sandboxes` derives its kind from the mode and so can never mint
 * one (sandbox/__tests__/executor-provider.test.ts).
 */
export type SandboxKind = "container" | "host" | "executor";
export type SandboxMode = "container" | "host" | "off";

export interface ExecOptions {
  workdir?: string;
  timeoutMs?: number;
  /**
   * Cancels the command — the run's abort signal, so Stop reaches work that
   * is already executing rather than only what is queued behind it (#119).
   *
   * Implemented by killing the command's **process group**, not its pid:
   * `bash -lc "npm install"` has grandchildren and they are what hold the
   * CPU. A provider that cannot cancel ignores this, and the caller is bounded
   * by `timeoutMs` as before.
   *
   * Not serialisable — the executor provider strips it before putting options
   * on the wire.
   */
  signal?: AbortSignal;
  /**
   * Extra environment for this one command, merged over the sandbox's own.
   * Exists so a credential can reach exactly one process and nothing else —
   * see sandbox/git.ts. **Never logged.**
   */
  env?: Record<string, string>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** True when either stream hit MAX_OUTPUT_BYTES. */
  truncated: boolean;
  /** True when the exec exceeded its timeout and was abandoned. */
  timedOut: boolean;
  /** The sandbox's process limit, when the command could not start because
   * the sandbox is at it. `stderr` then opens with a sentence saying so. */
  processLimit?: number;
}

export interface FileNode {
  name: string;
  type: "file" | "dir";
  path: string;
}

/**
 * A live interactive shell session, for the `/ws/sandbox/:id` terminal.
 *
 * `tty` is the one thing a client cannot work out for itself and must not
 * guess. A container session gets a real PTY (Docker allocates it *inside*
 * the container, so it costs no dependency here) and behaves like a terminal:
 * a prompt, echoed keystrokes, colours, job control, and a size worth
 * resizing. A host or executor session is bash over plain pipes — no prompt,
 * no echo, line-buffered — because a PTY on *this* side would mean a native
 * module (node-pty), and the packaged desktop runs this code under Electron's
 * own Node with `npmRebuild: false`, where a native binding built for system
 * Node does not load. The client renders the two differently rather than
 * showing a dead-looking window (see components/agent/TerminalPanel).
 */
export interface TerminalSession {
  /** True only when the far side is a real PTY — see above. */
  readonly tty: boolean;
  write(data: string): void;
  /** Absent when there is nothing to resize (a pipe has no window size). */
  resize?(cols: number, rows: number): void;
  onData(listener: (data: string) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

/** A single sandbox's execution surface — one container, or one host directory. */
export interface SandboxFiles {
  readLines(path: string, offset: number, limit: number): Promise<{ text: string; total: number }>;
  /** `path:line:text` per match. */
  grep(pattern: string, path?: string): Promise<string[]>;
  glob(pattern: string, path?: string): Promise<string[]>;
}

export interface SandboxHandle {
  readonly provider: SandboxKind;
  /** Opaque provider-specific reference (container id, or host directory path). Persisted as sandboxes.container_id. */
  readonly ref: string;
  /** Root directory everything must resolve under. */
  readonly root: string;
  /**
   * Default working directory (the repo checkout, if any) — and, since #62,
   * genuinely the default: `exec` and `openTerminal` land here when the
   * caller names no directory, in **every** provider. It used to be the
   * documented default that the container provider never used (its execs
   * landed in the root instead), so the same REST call or terminal opened in
   * a different place depending on the deployment's sandbox mode. The
   * container image now creates this directory itself, so it exists from the
   * moment the container starts and an exec can always be given it.
   */
  readonly workdir: string;
  exec(command: string[], options?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  /** Binary counterpart of {@link writeFile}, for bytes that aren't text —
   * an uploaded PDF on its way to an in-sandbox extractor. Separate rather
   * than an overload because the transports genuinely differ: the container
   * provider cannot pass megabytes as an exec argument. */
  writeFileBinary(path: string, data: Buffer): Promise<void>;
  fileTree(path?: string): Promise<FileNode[]>;
  /**
   * Line-numbered reads and file searches done by the machine itself, for
   * `fs_read`, `grep` and `glob`. Present only where it answers them (a
   * user's machine whose executor says `files`); everywhere else those tools
   * run awk and rg in the sandbox. Paths are absolute, as `resolvePath` gives.
   */
  readonly files?: SandboxFiles;
  /** Absent when the provider has no interactive-terminal support. `env` is
   * added to the shell's environment (egress/env.ts's proxy settings). */
  openTerminal?(options?: { env?: Record<string, string> }): Promise<TerminalSession>;
  /** Changes the sandbox's process limit in place, running or stopped. Absent
   * where a sandbox has no limit of its own (a host directory, an executor). */
  setProcessLimit?(pids: number): Promise<void>;
  isRunning(): Promise<boolean>;
  /**
   * Whether the sandbox still exists at all — **true for a stopped one**.
   *
   * The distinction `isRunning()` cannot make, and the one that matters once
   * stopping is a pause rather than a teardown: "paused, resume it" and "gone,
   * build a new one" are different answers to the same false. Deliberately
   * observational, so a caller that only wants to know can ask without
   * starting anything.
   */
  exists(): Promise<boolean>;
  /**
   * Resume a stopped sandbox, so `exec` works again and its files are as they
   * were left. Throws when there is nothing left to resume; a no-op when it is
   * already running.
   */
  start(): Promise<void>;
  /**
   * Stop execution **without discarding anything**. The sandbox's filesystem
   * survives and {@link start} brings it back.
   *
   * This is the pause an idle conversation gets, and it is deliberately not a
   * teardown: a sandbox holds a coding session's actual work — edits, a repo
   * checkout, installed dependencies — and someone returning after lunch must
   * find it intact. Reclaiming space is {@link destroy}'s job, and only two
   * things ask for it: deleting the conversation, and the abandoned-sandbox
   * reaper.
   */
  stop(): Promise<void>;
  /**
   * Permanently remove the sandbox and everything in it. Irreversible, and
   * therefore never called by an idle timer.
   */
  destroy(): Promise<void>;
}

export interface CreateSandboxConfig {
  /**
   * A custom image (#253), container provider only. `ref` is the image row's
   * pinned `repo@sha256:…`, `uid`/`gid` whom it runs as (from its check), and
   * `ensure` makes sure it is on the engine — pulling it again, with the
   * row's own login, if it was pruned. Absent: Loxaic's own image.
   */
  image?: {
    ref: string;
    uid: number;
    gid: number;
    ensure: () => Promise<void>;
    /** Pass the host's /dev/kvm through (#320): a shared image an admin
     * allowed it for. */
    kvm?: boolean;
  };
  limits?: {
    memory?: number; // bytes
    cpu?: number;    // nano CPUs (container provider only)
    pids?: number;
  };
  /** Clone this into the workdir. Needs network, which containers lack unless
   * an admin enabled it — the clone failure is surfaced, never an empty repo. */
  repoUrl?: string;
  /** Branch to clone (`--branch`). The remote's default when absent. */
  branch?: string;
  /** Create and check out this branch from `branch` after cloning — the branch
   * an agent works on, so its commits never land on the base directly. */
  newBranch?: string;
  /** Who the clone is for, and the identity it commits as. No token: the
   * clone goes through the egress proxy (egress/env.ts), which adds the
   * owner's, so no GitHub credential ever enters the sandbox. */
  git?: {
    egress?: { conversationId: string; ownerId: string };
    identity?: { name: string; email: string };
  };
  /**
   * A `local` workspace: the directory `path` on the machine whose desktop
   * app registered as `executorId`. Only the executor provider reads this;
   * the path is re-validated against that machine's own approved roots on
   * every call, so a value here is a request, not an authorization.
   */
  local?: {
    executorId: string;
    path: string;
    isolation: "direct" | "container";
    /** Make `path` (one new folder) before using it. */
    makeDir?: boolean;
    /** Then clone this into it, unless it already holds a clone. With
     * `worktreeOf`, `path` is instead made as a git worktree of the clone in
     * that folder, unless it already is one. */
    clone?: { repo: string; url: string; baseBranch: string; branch: string; worktreeOf?: string };
    /** The conversation owner — the machine must be registered by them,
     * whoever's tool call is creating the sandbox. */
    ownerId: string;
  };
}

export interface SandboxProvider {
  readonly kind: SandboxKind;
  /** Whether this provider can actually be used right now, and why not if not. */
  available(): Promise<{ ok: boolean; reason?: string }>;
  create(userId: string, config: CreateSandboxConfig): Promise<SandboxHandle>;
  /** Reattach to a sandbox by its persisted ref (does not verify it's running). */
  attach(ref: string): Promise<SandboxHandle>;
}

/** Resolved at call time (never cached at module load) so a supervisor can
 * set SANDBOX_MODE in the child's env before the server's first sandbox use
 * without an import-order dependency, and so an admin's GUI change takes
 * effect on the next tool call rather than needing a restart. Precedence is
 * env > persisted > default — see ../settings.ts. */
export function getSandboxMode(): SandboxMode {
  return getSandboxSettings().mode;
}

let hostModeWarned = false;

/** Fetches a provider by its own kind, independent of the *current*
 * SANDBOX_MODE — used to operate on a sandbox that was created under a mode
 * different from whatever is configured now (e.g. reaping/reattaching after
 * a mode switch), where the provider that must own the operation is fixed by
 * the sandbox's own history, not today's env. */
export async function getProviderByKind(kind: SandboxKind): Promise<SandboxProvider> {
  if (kind === "executor") {
    const { getExecutorProvider } = await import("./executor-provider.ts");
    return getExecutorProvider();
  }
  if (kind === "host") {
    if (!hostModeWarned) {
      hostModeWarned = true;
      console.warn(
        "[sandbox] SANDBOX_MODE=host: agent commands run directly on this machine, with NO isolation. " +
          "Only use this if you trust everything the agent might be asked to run.",
      );
    }
    const { getHostProvider } = await import("./host-provider.ts");
    return getHostProvider();
  }
  const { getContainerProvider } = await import("./container-provider.ts");
  return getContainerProvider();
}

/**
 * Returns the currently-configured provider, or null when sandboxes are
 * disabled (SANDBOX_MODE=off).
 */
export async function getSandboxProvider(): Promise<SandboxProvider | null> {
  const mode = getSandboxMode();
  if (mode === "off") return null;
  return getProviderByKind(mode);
}
