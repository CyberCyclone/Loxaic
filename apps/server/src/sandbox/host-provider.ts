import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { existsSync } from "node:fs";
import { SandboxGoneError } from "./errors.ts";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { CappedSink } from "./exec-common.ts";
import { cloneInto } from "./git.ts";
import { mergeEnv, NO_SHELL_MESSAGE, type Shell } from "../executor/shell.ts";
import type {
  CreateSandboxConfig,
  ExecOptions,
  ExecResult,
  FileNode,
  SandboxHandle,
  SandboxProvider,
  TerminalSession,
} from "./provider.ts";

const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const FILE_TREE_MAX_DEPTH = 3;

/** Where host-mode sandboxes live. Read at call time — see provider.ts. */
function hostRoot(): string {
  return process.env.SANDBOX_HOST_ROOT
    ?? path.join(process.env.LOXAIC_DATA_DIR ?? process.cwd(), "sandboxes");
}

const WINDOWS = process.platform === "win32";

/** taskkill's exit status when the process is already gone. */
const TASKKILL_NOT_FOUND = 128;

/** Ends a process and everything it started. Windows has no process groups:
 * `taskkill /T` walks the tree instead. Synchronous, so the exit handler
 * below can use it. Throws when the tree may still be running (with code
 * ESRCH when it is already gone): spawnSync never throws by itself, so a
 * taskkill that could not be run, or was refused, would otherwise pass for a
 * kill. */
export function killTree(pid: number, opts: { windows?: boolean; run?: typeof spawnSync } = {}): void {
  if (opts.windows ?? WINDOWS) {
    const res = (opts.run ?? spawnSync)("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    if (res.error) throw res.error;
    if (res.status === TASKKILL_NOT_FOUND) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    if (res.status !== 0) throw new Error(`taskkill exited ${String(res.status)}`);
    return;
  }
  process.kill(-pid, "SIGKILL");
}

/** SIGKILL a command's group, falling back to the child alone where the
 * group kill is not available or failed, and ignoring the race where it has
 * already exited. */
export function killGroup(child: { pid?: number | undefined; kill: (signal: NodeJS.Signals) => boolean }, tree: (pid: number) => void = killTree): void {
  if (child.pid === undefined) return;
  try {
    tree(child.pid);
  } catch (e) {
    // ESRCH: already gone between the check and the signal — nothing to
    // do. Anything else (EINVAL/ENOSYS where there are no process groups, or
    // a taskkill that failed) means the tree kill did not happen, and
    // killing what we can beats killing nothing — which is what swallowing
    // every error used to do, while reporting exit 130 for a command still
    // running.
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

/**
 * Process groups this process has spawned and not yet seen exit. `detached:
 * true` is what lets a cancel or timeout take a command's whole tree, but it
 * also detaches those trees from *this* process's own death: a Ctrl-C on a
 * dev server or a desktop quit no longer reaches them, and the only thing
 * that would have killed them — the timeout timer — dies with the parent.
 * So they are killed on the way out here. `exit` handlers must be
 * synchronous, which process.kill is.
 */
const liveGroups = new Set<number>();
process.once("exit", () => {
  for (const pid of liveGroups) {
    try {
      killTree(pid);
    } catch {
      // Already gone.
    }
  }
});

/**
 * The command as this machine runs it: a `bash` or `sh` goes to `shell` when
 * there is one (Git Bash on Windows), and is refused, saying what to install,
 * when there is none to be had (`null`). Undefined: run it as given.
 */
function withShell(command: string[], shell: Shell | null | undefined): { argv: string[]; env?: Record<string, string> } {
  const isShell = command[0] === "bash" || command[0] === "sh";
  if (!isShell || shell === undefined) return { argv: command };
  if (shell === null) throw new Error(NO_SHELL_MESSAGE);
  return { argv: [shell.path, ...command.slice(1)], env: shell.env };
}

/** How long a finished command's output is waited for when something it left
 * running still holds its stdout or stderr. */
const DRAIN_AFTER_EXIT_MS = 500;

async function execHost(cwd: string, command: string[], options?: ExecOptions, shell?: Shell | null): Promise<ExecResult> {
  if (command.length === 0) throw new Error("exec requires a non-empty command");
  const { argv, env: shellEnv } = withShell(command, shell);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

  // A signal that is already aborted means nothing should start. After a
  // Stop every remaining call in a batch arrives here in that state (the
  // loop re-checks per call), and spawning anyway — then returning before
  // the `error` listener below was attached — meant an async spawn failure
  // (ENOENT for a command not on PATH, EAGAIN under fork pressure) was an
  // unhandled `error` event: the server under SANDBOX_MODE=host, or the
  // user's desktop executor, exiting.
  if (options?.signal?.aborted) {
    return { stdout: "", stderr: "… [stopped by the user]", exitCode: 130, truncated: false, timedOut: false };
  }

  const child = spawn(argv[0], argv.slice(1), {
    cwd: options?.workdir ?? cwd,
    stdio: ["ignore", "pipe", "pipe"],
    // Its own process group, so cancelling or timing out can take the whole
    // tree. `bash -lc "npm install"` spawns grandchildren, and signalling
    // only the direct child leaves those running — which is what the old
    // timeout did (#119). Not on Windows, where it opens a console window
    // per command instead; killTree walks the tree there.
    detached: !WINDOWS,
    windowsHide: true,
    // The host's own environment plus the shell's and whatever this one
    // command was given — a git credential, most likely (sandbox/git.ts).
    // Only set when asked, so the default stays what spawn would do alone.
    ...(options?.env || shellEnv ? { env: mergeEnv(process.env, [shellEnv, options?.env]) } : {}),
  });

  if (child.pid !== undefined) liveGroups.add(child.pid);

  const out = new CappedSink();
  const err = new CappedSink();
  child.stdout.pipe(out);
  child.stderr.pipe(err);

  const { exitCode, timedOut, cancelled } = await new Promise<{
    exitCode: number;
    timedOut: boolean;
    cancelled: boolean;
  }>((resolve, reject) => {
    const signal = options?.signal;
    const timer = setTimeout(() => {
      // No graceful-then-force here (unlike the supervisor's own child
      // shutdown): an agent-issued command that's overrun its budget gets no
      // benefit from a SIGTERM grace period.
      killGroup(child);
      resolve({ exitCode: 124, timedOut: true, cancelled: false });
    }, timeoutMs);
    const onAbort = () => {
      killGroup(child);
      // Resolved here rather than waiting for `exit`: the point of cancelling
      // is that the caller stops waiting *now*. The kill above is what stops
      // the work; this is what stops the run hanging on it.
      settle({ exitCode: 130, timedOut: false, cancelled: true });
    };
    const settle = (v: { exitCode: number; timedOut: boolean; cancelled: boolean }) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    };
    // The emitter is attended before anything can settle the promise: an
    // `error` with no listener is a thrown exception, whatever else happened.
    child.on("error", (e) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child.pid !== undefined) liveGroups.delete(child.pid);
      reject(e);
    });
    child.on("exit", (code, sig) => {
      if (child.pid !== undefined) liveGroups.delete(child.pid);
      // The command is over: neither its budget nor a Stop applies to the
      // wait for its output below.
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const done = () => {
        clearTimeout(drain);
        settle({ exitCode: code ?? (sig ? 128 : -1), timedOut: false, cancelled: false });
      };
      // `exit` can come before the output has been read: on Linux one child's
      // SIGCHLD reaps every child that has finished, so of two commands run
      // together one could return exit 0 with nothing on stdout. `close` is
      // when both pipes are drained. Capped, because a process the command
      // left in the background (`npm run dev &`) holds them open.
      const drain = setTimeout(done, DRAIN_AFTER_EXIT_MS);
      child.once("close", done);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  return {
    stdout: out.text(),
    stderr:
      err.text()
      + (timedOut ? `\n… [timed out after ${String(timeoutMs)}ms]` : "")
      + (cancelled ? "\n… [stopped by the user]" : ""),
    exitCode,
    truncated: out.truncated || err.truncated,
    timedOut,
  };
}

async function walk(dir: string, base: string, depth: number, out: FileNode[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // Unreadable/vanished — skip rather than fail the whole tree.
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    out.push({ name: entry.name, type: entry.isDirectory() ? "dir" : "file", path: abs });
    if (entry.isDirectory() && depth < FILE_TREE_MAX_DEPTH) {
      await walk(abs, base, depth + 1, out);
    }
  }
}

/**
 * Bash over plain pipes — no PTY, so no prompt, no echo, no colours and no
 * job control, and `tty: false` says so rather than leaving the client to
 * infer it from a window that looks dead. A PTY here would mean node-pty, a
 * native module: the packaged desktop runs this code under Electron's own
 * Node with `npmRebuild: false`, so a binding built for system Node would not
 * load, and the executor (same code, the user's machine) has the same
 * constraint. The container provider gets a real PTY for free because Docker
 * allocates it inside the container.
 *
 * Exported for the executor, which runs exactly this on the user's own
 * machine — a shell there is the same authority `exec` already has (direct
 * mode is explicitly not isolation), so it is the approved directory that
 * gates opening one, not the shell's own reach afterwards.
 */
export function openPipeTerminal(cwd: string, env?: Record<string, string>, shell?: Shell | null): TerminalSession {
  const { argv, env: shellEnv } = withShell(["bash"], shell);
  const child = spawn(argv[0], [], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(env || shellEnv ? { env: mergeEnv(process.env, [shellEnv, env]) } : {}),
  });
  const dataListeners: ((data: string) => void)[] = [];
  const closeListeners: (() => void)[] = [];
  // Pipe reads land wherever the kernel split them, so a multi-byte character
  // can arrive as 1 + 2 bytes; `chunk.toString()` turned each half into a
  // replacement character. The decoder holds the partial sequence.
  const out = new StringDecoder("utf8");
  const err = new StringDecoder("utf8");
  const emit = (text: string) => { if (text) for (const l of dataListeners) l(text); };
  child.stdout.on("data", (chunk: Buffer) => { emit(out.write(chunk)); });
  child.stderr.on("data", (chunk: Buffer) => { emit(err.write(chunk)); });
  child.on("close", () => { for (const l of closeListeners) l(); });
  // spawn() reports failure asynchronously as `error`, and an `error` with no
  // listener is an uncaught exception: a machine with no `bash` on PATH took
  // down the executor on the user's laptop — or, in host mode, the server.
  // Routed to the close listeners so the panel gets its terminal.exit rather
  // than a socket that goes quiet. stdin can EPIPE the same way after the
  // shell exits.
  child.on("error", (e) => {
    emit(`\r\n[${e.message}]\r\n`);
    for (const l of closeListeners) l();
  });
  child.stdin.on("error", () => undefined);
  return {
    tty: false,
    write: (data) => { child.stdin.write(data); },
    onData: (listener) => { dataListeners.push(listener); },
    onClose: (listener) => { closeListeners.push(listener); },
    close: () => { child.kill(); },
  };
}

/**
 * A handle over a directory the *user* owns, for the local executor
 * (executor/service.ts): root and workdir are the directory itself, and
 * `stop()`/`destroy()` only ever forget — nothing here may delete a folder
 * this process did not create. Contrast `makeHandle`, whose directory is a
 * throwaway the provider made and whose `destroy()` removes it.
 */
export function attachDirectory(dir: string, opts: { shell?: Shell | null } = {}): SandboxHandle {
  return makeHandle(dir, { workdir: dir, destroy: () => Promise.resolve(), shell: opts.shell });
}

function makeHandle(
  sandboxDir: string,
  opts: { workdir?: string; destroy?: () => Promise<void>; shell?: Shell | null } = {},
): SandboxHandle {
  const workdir = opts.workdir ?? path.join(sandboxDir, "repo");
  const destroy = opts.destroy ?? (async () => {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
  });
  return {
    provider: "host",
    ref: sandboxDir,
    root: sandboxDir,
    workdir,

    exec: (command, options) => execHost(workdir, command, options, opts.shell),

    async readFile(filePath) {
      return readFile(filePath, "utf8");
    },

    async writeFile(filePath, content) {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content, "utf8");
    },

    async writeFileBinary(filePath, data) {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, data);
    },

    async fileTree(treePath = sandboxDir) {
      const out: FileNode[] = [];
      await walk(treePath, treePath, 1, out);
      return out;
    },

    openTerminal: (options?: { env?: Record<string, string> }) => Promise.resolve(openPipeTerminal(workdir, options?.env, opts.shell)),

    async isRunning() {
      try {
        return (await stat(sandboxDir)).isDirectory();
      } catch {
        return false;
      }
    },

    // A host sandbox has no process, so existing and running are the same
    // question — unlike a container, which can be present but stopped.
    async exists() {
      try {
        return (await stat(sandboxDir)).isDirectory();
      } catch {
        return false;
      }
    },

    // eslint-disable-next-line @typescript-eslint/require-await -- interface is async; a host sandbox has no process to start.
    async start() {
      // A host sandbox has nothing to restart — commands are spawned per
      // exec — so "resumable" here means the directory is still there. Throwing
      // when it isn't keeps this provider's start() answering the same
      // question the container one does: paused, or gone?
      if (!existsSync(sandboxDir)) {
        throw new SandboxGoneError(`host sandbox directory is gone: ${sandboxDir}`);
      }
    },

    async stop() {
      // Nothing to do, and that is the point: a host sandbox holds the
      // conversation's files, so pausing it must not touch them. It used to
      // `rm -rf` here, which meant an idle reap (or a settings change) silently
      // deleted work someone was coming back to. Reclaiming is destroy()'s job.
    },

    destroy,
  };
}

let provider: SandboxProvider | null = null;

export function getHostProvider(): SandboxProvider {
  provider ??= {
    kind: "host",

    // eslint-disable-next-line @typescript-eslint/require-await -- interface is async so callers don't special-case providers that never need it.
    async available() {
      return { ok: true };
    },

    // Unlike the container provider, host mode has no per-user isolation to label.
    async create(_userId: string, config: CreateSandboxConfig) {
      const sandboxDir = path.join(hostRoot(), randomUUID());
      const workdir = path.join(sandboxDir, "repo");
      await mkdir(workdir, { recursive: true });
      const handle = makeHandle(sandboxDir);

      if (config.repoUrl) {
        try {
          await cloneInto(handle, config, workdir);
        } catch (err) {
          // destroy, not stop: create() is throwing, so nothing will ever
          // claim this directory.
          await handle.destroy();
          throw err;
        }
      }
      return handle;
    },

    // eslint-disable-next-line @typescript-eslint/require-await -- interface is async; this provider's ref *is* the handle's identity, nothing to await.
    async attach(ref: string) {
      return makeHandle(ref);
    },
  };
  return provider;
}
