import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const STOP_GRACE_MS = 5_000;
const RESTART_BASE_MS = 1_000;
const RESTART_MAX_MS = 30_000;

/**
 * Runs the local executor (apps/server's dist/executor.js) as a Node child
 * of this process — the same ELECTRON_RUN_AS_NODE arrangement server.js uses
 * for the bundled server — and follows its stdout handshake lines into a
 * state the renderer can show.
 *
 * The session token goes down **stdin**, first line, and nowhere else: not
 * env (readable through `ps -E` / procfs on most systems), not argv (same,
 * and it would land in shell history for a hand launch). The child env is
 * built from scratch here, like the server's — the executor's own
 * configuration is four plain variables.
 *
 * The executor reconnects to the server by itself; this only restarts the
 * *process* if it dies unexpectedly, with backoff. Two exits are deliberate
 * and are not restarted: our own `stop()`, and the executor leaving because
 * the server rejected its session (`LOXAIC_EXECUTOR_UNAUTHORIZED`) — a token
 * that was refused will be refused again, and the desktop starts a fresh
 * executor when it has a fresh token.
 *
 * `onState` is called with `{ state, reason }` on every transition:
 *   starting → online ⇄ connecting → offline | unauthorized
 *
 * The executor also relays this desktop's "Run models on this device" (#371)
 * both ways: `setNodeState` tells the server where the switch is, and
 * `onRunModels(enabled)` is the owner asking, from another of their devices,
 * to move it. Only a bare boolean crosses; the caller decides whether to act.
 */
export function startExecutor({
  entry,
  cwd,
  apiBaseUrl,
  executorId,
  name,
  rootsFile,
  buildContext,
  token,
  log = console.log,
  onState = () => {},
  onRunModels = () => {},
}) {
  let child = null;
  let stopped = false;
  let restartTimer = null;
  let restarts = 0;
  /** The node switch as last sent, re-sent to a restarted process. */
  let nodeLine = null;
  let state = { state: "starting", reason: null };

  const setState = (next, reason = null) => {
    state = { state: next, reason };
    onState(state);
  };

  const spawnChild = () => {
    child = spawn(process.execPath, [entry], {
      cwd,
      env: {
        // Deliberately not `...process.env`: nothing this process happens to
        // hold in its environment belongs in a child that talks to a server.
        // On Windows, the fixed set its commands need to work at all.
        ...windowsEnv(process.env, process.platform),
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
        NODE_ENV: "production",
        ELECTRON_RUN_AS_NODE: "1",
        LOXAIC_API_URL: apiBaseUrl,
        LOXAIC_EXECUTOR_ID: executorId,
        LOXAIC_EXECUTOR_NAME: name,
        LOXAIC_EXECUTOR_ROOTS_FILE: rootsFile,
        // Container isolation for a local workspace builds the same sandbox
        // image the server does, and a packaged install has no repo to build
        // it from — build-server.mjs stages a copy beside the server payload.
        ...(buildContext ? { SANDBOX_BUILD_CONTEXT: buildContext } : {}),
        // A machine whose engine is not on a well-known socket. Passed
        // through rather than re-derived, so it means the same here as for
        // the server child.
        ...(process.env.CONTAINER_SOCKET ? { CONTAINER_SOCKET: process.env.CONTAINER_SOCKET } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const spawned = child;
    let unauthorized = false;

    // First line: the token. The executor connects as soon as it has it.
    // A child that died between spawn and this write (a missing payload, a
    // bad Node binary) makes the write emit `error` on stdin, and an `error`
    // with no listener is an uncaught exception in the main process — the
    // whole desktop app, for a child it otherwise treats as disposable. The
    // exit handler below already deals with the death itself.
    spawned.stdin.on("error", () => undefined);
    spawned.stdin.write(`${token}\n`);
    // A new process knows nothing of the switch until told.
    if (nodeLine) spawned.stdin.write(nodeLine);

    createInterface({ input: spawned.stdout }).on("line", (line) => {
      switch (line.trim()) {
        case "LOXAIC_EXECUTOR_RUN_MODELS on":
          onRunModels(true);
          break;
        case "LOXAIC_EXECUTOR_RUN_MODELS off":
          onRunModels(false);
          break;
        case "LOXAIC_EXECUTOR_CONNECTED":
          restarts = 0;
          setState("online");
          break;
        case "LOXAIC_EXECUTOR_DISCONNECTED":
          if (!stopped && !unauthorized) setState("connecting", "reconnecting to the server");
          break;
        case "LOXAIC_EXECUTOR_UNAUTHORIZED":
          unauthorized = true;
          setState("unauthorized", "the server rejected this session");
          break;
        default:
          log(`[executor] ${line}`);
      }
    });
    createInterface({ input: spawned.stderr }).on("line", (line) => { log(`[executor] ${line}`); });

    spawned.on("error", (err) => {
      log(`[executor] failed to start: ${err.message}`);
      setState("offline", err.message);
    });
    spawned.on("exit", (code, signal) => {
      if (child === spawned) child = null;
      if (stopped || unauthorized) {
        if (!unauthorized) setState("offline", null);
        return;
      }
      const why = signal ? `killed by ${signal}` : `exited with code ${String(code)}`;
      const delay = Math.min(RESTART_BASE_MS * 2 ** restarts, RESTART_MAX_MS);
      restarts++;
      setState("connecting", `${why}; restarting in ${String(Math.round(delay / 1000))}s`);
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!stopped) spawnChild();
      }, delay);
    });
  };

  spawnChild();
  onState(state);

  return {
    get state() {
      return state;
    },
    /** Tell the executor the roots file changed. */
    reloadRoots() {
      child?.stdin.write(`${JSON.stringify({ type: "roots" })}\n`);
    },
    /** Tell the server, through the executor, where this desktop's node
     * switch is. Sent only when it changed, unless `force`: the answer to a
     * remote request must go out even when the switch did not move, or the
     * server waits on it until it times out. */
    setNodeState({ available, enabled }, { force = false } = {}) {
      const line = `${JSON.stringify({ type: "node", available: available === true, enabled: enabled === true })}\n`;
      if (line === nodeLine && !force) return;
      nodeLine = line;
      child?.stdin.write(line);
    },
    stop() {
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      return new Promise((resolve) => {
        const current = child;
        if (!current || current.exitCode !== null) {
          setState("offline", null);
          resolve();
          return;
        }
        const killTimer = setTimeout(() => { current.kill("SIGKILL"); }, STOP_GRACE_MS);
        current.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        // Closing stdin is the executor's own cue to leave (it exits on
        // stdin close); SIGTERM covers a child that is not reading it.
        current.stdin.end();
        current.kill("SIGTERM");
      });
    },
  };
}

/**
 * What a Windows executor's commands need from this process's environment, by
 * name and nothing else: where Windows and the user's folders are, a temp
 * directory, how to find a program (`PATHEXT`), and where Git for Windows may
 * be installed, which the executor looks for at start (executor/shell.ts).
 * Never the session token, which goes on stdin. Empty elsewhere.
 */
export const WINDOWS_ENV_NAMES = [
  "SystemRoot",
  "windir",
  "SystemDrive",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "ProgramData",
  "TEMP",
  "TMP",
  "PATHEXT",
  "ComSpec",
  "USERNAME",
  "COMPUTERNAME",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "LOXAIC_BASH",
];

export function windowsEnv(env, platform) {
  if (platform !== "win32") return {};
  const out = {};
  for (const name of WINDOWS_ENV_NAMES) {
    // Windows names are case-insensitive, and Node's copy may spell them
    // either way (`ComSpec`, `COMSPEC`).
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    if (key !== undefined && env[key] !== undefined) out[name] = env[key];
  }
  return out;
}
