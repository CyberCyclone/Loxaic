import { execFileSync, spawn } from "node:child_process";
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
  await reapRecordedNode(pidFile, log);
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
    // The entry too: a reaper must only ever stop a process that is this.
    if (spawned.pid) writeFileSync(pidFile, `${String(spawned.pid)}\n${entry}\n`);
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

/** The command line of `pid`, or null when it cannot be read (gone, or a
 * platform without `ps`, where nothing is reaped rather than guessed at). */
export function processCommand(pid) {
  if (process.platform === "win32") return null;
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

const REAP_GRACE_MS = 5_000;

/**
 * A node a previous run left behind (the app crashed, or the machine lost
 * power). The pid file outlives both, and after a reboot its pid may well be
 * someone else's process now — so it is stopped only if its command line
 * still names the node entry it was written with. SIGTERM first, so the node
 * stops its own llama.cpp router; SIGKILL only if it will not go.
 */
export async function reapRecordedNode(pidFile, log, { commandOf = processCommand, graceMs = REAP_GRACE_MS } = {}) {
  let pid;
  let entry;
  try {
    [pid, entry] = readFileSync(pidFile, "utf8").split("\n");
    pid = Number(pid);
  } catch {
    return;
  }
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0 || !entry) return;
  const command = commandOf(pid);
  if (!command?.includes(entry)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return; // Already gone.
  }
  log(`[node] stopping an orphaned node from a previous run (pid ${String(pid)})`);
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return; // Exited.
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

const trimSlash = (url) => (typeof url === "string" ? url.replace(/\/+$/, "") : url);

/**
 * Whether this launch talks to the host config.json names. A launch can be
 * pointed elsewhere (`--remote`, `LOXAIC_REMOTE_URL`, `EXPO_PUBLIC_API_URL`,
 * the dev server), and the node must not register with a server the owner
 * never chose to run models for. `apiClient` is the stored client config a
 * tsnet launch was started from, or null.
 */
export function launchFollowsConfig({ config, apiBaseUrl, apiClient }) {
  if (config?.mode !== "client" || !config.client?.hostUrl) return false;
  if (config.client.via === "tsnet") return apiClient?.hostUrl === config.client.hostUrl;
  return Boolean(apiBaseUrl) && trimSlash(apiBaseUrl) === trimSlash(config.client.hostUrl);
}

/** Whether "Run models on this device" can be offered at all: a client whose
 * launch follows its stored config. */
export function nodeAvailable({ instanceMode, config, apiBaseUrl, apiClient }) {
  return instanceMode === "client" && launchFollowsConfig({ config, apiBaseUrl, apiClient });
}

/**
 * Whether the node should be running, and if not, why — the one decision
 * main.js `syncNode` acts on. `suspended` is a mode switch, a detach or a
 * quit in progress: nothing may start a node on the database they are about
 * to hand to something else.
 */
export function nodeWanted({ suspended, instanceMode, config, apiBaseUrl, apiClient, sessionToken }) {
  if (suspended || config?.client?.runModels !== true) return { wanted: false, reason: "off" };
  if (!nodeAvailable({ instanceMode, config, apiBaseUrl, apiClient })) {
    return { wanted: false, reason: "this app is connected to a different server than the one it is set up for" };
  }
  if (!sessionToken) return { wanted: false, reason: "not signed in" };
  return { wanted: true, reason: null };
}

/**
 * The stored config with "Run models on this device" turned on or off, or
 * null when there is no such switch here (not a client). The one place both
 * the local switch and the owner's remote one change it.
 */
export function withRunModels(config, enabled) {
  if (config?.mode !== "client") return null;
  const next = { ...config, client: { ...config.client } };
  if (enabled === true) next.client.runModels = true;
  else delete next.client.runModels;
  return next;
}

/**
 * Whether to act on the owner's request, relayed by the executor, to turn the
 * switch on or off. Only where the local switch is offered (a client of the
 * host it is set up for, which is the server that relayed it), and never
 * while a mode switch, detach or quit has the node suspended.
 */
export function remoteRunModelsAllowed({ suspended, instanceMode, config, apiBaseUrl, apiClient }) {
  return !suspended && nodeAvailable({ instanceMode, config, apiBaseUrl, apiClient });
}

/**
 * What the server is told about the switch (`executor.setNodeState`): not
 * available while suspended, since a remote request then is refused, and a
 * server that knows it answers the owner at once instead of waiting.
 */
export function reportedNodeState({ available, enabled }, { suspended }) {
  return { available: available === true && !suspended, enabled: enabled === true };
}
