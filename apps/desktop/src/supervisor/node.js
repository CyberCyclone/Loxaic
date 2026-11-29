import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { openDatabase as defaultOpenDatabase, PASSTHROUGH_ENV } from "./index.js";
import { loadOrCreateSecrets } from "./secrets.js";

const STOP_GRACE_MS = 10_000;
const RESTART_BASE_MS = 1_000;
const RESTART_MAX_MS = 30_000;

/**
 * Runs a device node (#371): apps/server's dist/node.js, this machine's own
 * llama.cpp router and models offered to the host it is a client of. Started
 * only in client mode, when the owner turned on "Run models on this device",
 * and only while they are signed in.
 *
 * It is the install's own embedded Postgres (the same data directory Solo
 * uses, so a machine keeps one model library across modes) and the same
 * `LLAMA_DIR`. That is why it must be stopped before a Solo or Host stack
 * starts: only one Postgres may own the data directory (main.js applyConfig).
 *
 * The session token goes down **stdin**, first line, and nowhere else — the
 * executor's rule (executor.js). The child env is built from scratch.
 *
 * `onState` is called with `{ state, reason, disabled }` on every transition:
 *   starting → online ⇄ connecting → offline | unauthorized | refused
 * `disabled` is an admin's switch on the host, as the node last heard it.
 */
export async function startNode({
  dataDir,
  entry,
  cwd,
  migrationsDir,
  apiBaseUrl,
  instanceId,
  name,
  token,
  log = console.log,
  onState = () => {},
  openDatabase = defaultOpenDatabase,
}) {
  let state = { state: "starting", reason: null, disabled: false };
  const setState = (next, reason = null) => {
    state = { ...state, state: next, reason };
    onState(state);
  };
  onState(state);

  const pidFile = path.join(dataDir, "node.pid");
  reapRecorded(pidFile, log);
  const database = await openDatabase({ dataDir, log });
  const secrets = loadOrCreateSecrets(dataDir);

  const env = {
    // Deliberately not `...process.env`.
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "production",
    ELECTRON_RUN_AS_NODE: "1",
    DATABASE_URL: database.url,
    MIGRATIONS_DIR: migrationsDir,
    MIGRATIONS_STRICT: "1",
    // The same secret Solo's server has: what it encrypted in this database
    // (a HuggingFace token, say) stays readable.
    BETTER_AUTH_SECRET: secrets.betterAuthSecret,
    LLAMA_DIR: path.join(dataDir, "llama"),
    LOXAIC_DATA_DIR: dataDir,
    LOXAIC_INSTANCE_ID: instanceId,
    LOXAIC_NODE_NAME: name,
    LOXAIC_API_URL: apiBaseUrl,
  };
  for (const key of PASSTHROUGH_ENV) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }

  let child = null;
  let stopped = false;
  let restartTimer = null;
  let restarts = 0;

  const spawnChild = () => {
    const spawned = spawn(process.execPath, [entry], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    child = spawned;
    if (spawned.pid) writeFileSync(pidFile, String(spawned.pid));
    let final = false;

    // See executor.js: a child that died before this write must not take the
    // desktop down with an unhandled `error` on stdin.
    spawned.stdin.on("error", () => undefined);
    spawned.stdin.write(`${token}\n`);

    createInterface({ input: spawned.stdout }).on("line", (raw) => {
      const line = raw.trim();
      if (line === "LOXAIC_NODE_CONNECTED") {
        restarts = 0;
        setState("online");
      } else if (line === "LOXAIC_NODE_DISCONNECTED") {
        if (!stopped && !final) setState("connecting", "reconnecting to the server");
      } else if (line === "LOXAIC_NODE_UNAUTHORIZED") {
        final = true;
        setState("unauthorized", "the server rejected this session");
      } else if (line.startsWith("LOXAIC_NODE_REFUSED")) {
        final = true;
        setState("refused", line.slice("LOXAIC_NODE_REFUSED".length).trim() || "the server refused this device");
      } else if (line.startsWith("LOXAIC_NODE_DISABLED ")) {
        state = { ...state, disabled: line.endsWith(" on") };
        onState(state);
      } else if (!line.startsWith("LOXAIC_LISTENING")) {
        log(`[node] ${raw}`);
      }
    });
    createInterface({ input: spawned.stderr }).on("line", (line) => { log(`[node] ${line}`); });

    spawned.on("error", (err) => {
      log(`[node] failed to start: ${err.message}`);
      setState("offline", err.message);
    });
    spawned.on("exit", (code, signal) => {
      if (child === spawned) child = null;
      if (stopped || final) {
        if (!final) setState("offline", null);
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

  return {
    get state() {
      return state;
    },
    async stop() {
      stopped = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      const current = child;
      if (current && current.exitCode === null) {
        await new Promise((resolve) => {
          const killTimer = setTimeout(() => { current.kill("SIGKILL"); }, STOP_GRACE_MS);
          current.once("exit", () => {
            clearTimeout(killTimer);
            resolve();
          });
          // SIGTERM: the node stops its router and downloads, then exits.
          current.kill("SIGTERM");
        });
      }
      rmSync(pidFile, { force: true });
      // After the node: it drains against a live database.
      await database.stop().catch(() => undefined);
      setState("offline", null);
    },
  };
}

/** A node a previous run left behind (the app crashed): only a pid we wrote. */
function reapRecorded(pidFile, log) {
  let pid;
  try {
    pid = Number(readFileSync(pidFile, "utf8").trim());
  } catch {
    return;
  }
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
    log(`[node] reaped an orphaned node from a previous run (pid ${String(pid)})`);
  } catch {
    // Already gone.
  }
}
