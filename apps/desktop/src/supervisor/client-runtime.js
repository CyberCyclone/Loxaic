import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { defaultHostName, loadConfig, saveConfig } from "./config.js";
import { startExecutor as defaultStartExecutor } from "./executor.js";
import { ensureDefaultFolder, rootsPath } from "./executor-store.js";
import { nodeWanted, remoteRunModelsAllowed, reportedNodeState, startNode as defaultStartNode, withRunModels } from "./node.js";
import { checkSession as defaultCheckSession, clearClientSession, readClientSession } from "./client-session.js";

/** How often the session is shown to the host. It renews the session
 * (better-auth renews once a day of use and expires after seven idle ones),
 * and it is how a sign-out on the host reaches this machine: the host does
 * not close the executor's or node's sockets when it revokes a session, so
 * without a check they stay connected until they next reconnect. */
export const SESSION_CHECK_MS = 60 * 60 * 1000;

/** `LOXAIC_CLIENT_SESSION_CHECK_MS`: how often a headless client checks its
 * session with the host (default hourly). For the e2e lane, which signs a
 * client out and cannot wait an hour to see it noticed; at least a second. */
export function sessionCheckOverride(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 1000 ? { sessionCheckMs: ms } : {};
}

/** Exit code for "nothing to do until someone runs --join": a service unit
 * names it in RestartPreventExitStatus so systemd does not spin on it. */
export const EXIT_NOT_SIGNED_IN = 2;

/** Backoff for a device node that fails to start (its Postgres, say). */
export const NODE_RETRY_BASE_MS = 5_000;
export const NODE_RETRY_MAX_MS = 5 * 60_000;

/**
 * The headless client's decisions, as a pure function of its state and one
 * event: what main.js's syncExecutor/syncNode/setRunModels decide for the
 * desktop, minus the window. Everything with an effect is an action for
 * `runClient` to carry out, so every branch is testable without a process.
 *
 * state: { config, token, suspended }
 * events:
 *   { type: "start" }
 *   { type: "runModels", enabled }          the owner, relayed by the executor
 *   { type: "sessionCheck", result }        "ok" | "signed-out" | "unreachable"
 *   { type: "childUnauthorized", who }      the executor or node was refused
 *   { type: "retry" }                       try a failed node start again
 *   { type: "shutdown" }
 * actions:
 *   { type: "sync" }                        bring executor and node in line
 *   { type: "saveConfig", config }
 *   { type: "reportNode", force }           tell the host where the switch is
 *   { type: "log", line }
 *   { type: "signOut" }                     forget the token, stop everything
 *   { type: "exit", code }
 */
export function clientRuntimeStep(state, event) {
  switch (event.type) {
    case "start": {
      if (state.config?.mode !== "client" || !state.config.client?.hostUrl) {
        return { state, actions: [{ type: "log", line: "This install is not set up as a client. Run --join <host URL>." }, { type: "exit", code: EXIT_NOT_SIGNED_IN }] };
      }
      if (state.config.client.via === "tsnet") {
        return {
          state,
          actions: [
            { type: "log", line: "Headless clients reach their host by URL; joining over the embedded Tailscale is not supported. Run --join with the host's https or LAN address." },
            { type: "exit", code: EXIT_NOT_SIGNED_IN },
          ],
        };
      }
      if (!state.token) {
        return { state, actions: [{ type: "log", line: `Not signed in to ${state.config.client.hostUrl}. Run --join ${state.config.client.hostUrl} once from a terminal.` }, { type: "exit", code: EXIT_NOT_SIGNED_IN }] };
      }
      return { state, actions: [{ type: "log", line: `Connecting to ${state.config.client.hostUrl}` }, { type: "sync" }] };
    }
    case "runModels": {
      const view = viewOf(state);
      const allowed = remoteRunModelsAllowed({ suspended: state.suspended, ...view });
      const next = allowed ? withRunModels(state.config, event.enabled === true) : null;
      if (!next) return { state, actions: [{ type: "reportNode", force: true }] };
      const wasOn = state.config.client?.runModels === true;
      const nextState = { ...state, config: next };
      const actions = [{ type: "saveConfig", config: next }, { type: "reportNode", force: true }];
      if (event.enabled === true && !wasOn) {
        actions.push({ type: "log", line: "Run models on this device was turned on from another of your devices." });
      } else if (event.enabled !== true && wasOn) {
        actions.push({ type: "log", line: "Run models on this device was turned off from another of your devices." });
      }
      actions.push({ type: "sync" });
      return { state: nextState, actions };
    }
    case "sessionCheck": {
      if (event.result === "signed-out") return signedOut(state, "the host no longer accepts this session");
      if (event.result === "unreachable") return { state, actions: [{ type: "log", line: "Could not check the session with the host; trying again later." }] };
      return { state, actions: [] };
    }
    case "childUnauthorized":
      return signedOut(state, `the host rejected this session (${String(event.who)})`);
    case "retry":
      return { state, actions: state.suspended ? [] : [{ type: "sync" }] };
    case "shutdown":
      return { state: { ...state, suspended: true }, actions: [{ type: "exit", code: 0 }] };
    default:
      return { state, actions: [] };
  }
}

function signedOut(state, why) {
  return {
    state: { ...state, token: null, suspended: true },
    actions: [
      { type: "log", line: `Signed out: ${why}. Run --join ${String(state.config?.client?.hostUrl ?? "<host URL>")} again to sign back in.` },
      { type: "signOut" },
      { type: "exit", code: EXIT_NOT_SIGNED_IN },
    ],
  };
}

/** The launch always follows the stored config here: there is no --remote or
 * dev-server override in a headless client. */
function viewOf(state) {
  const hostUrl = state.config?.client?.hostUrl ?? null;
  return { instanceMode: "client", config: state.config, apiBaseUrl: hostUrl, apiClient: state.config?.client ?? null };
}

/** What the executor and node should be, for `state` — `nodeWanted` is the
 * desktop's own rule. */
export function desiredChildren(state) {
  const view = viewOf(state);
  return {
    executor: Boolean(state.token) && !state.suspended,
    node: nodeWanted({ suspended: state.suspended, ...view, sessionToken: state.token }),
  };
}

/** The switch as the host should hear it. */
export function nodeReport(state) {
  const config = state.config;
  return reportedNodeState(
    { available: config?.mode === "client" && !state.suspended, enabled: config?.mode === "client" && config.client?.runModels === true },
    { suspended: state.suspended },
  );
}

/**
 * Runs a headless client until it is signed out (resolves 2) or shut down
 * (resolves 0). The token travels to the executor and node on stdin, as it
 * does from the desktop app.
 */
export async function runClient({
  dataDir,
  serverDir,
  migrationsDir,
  productName,
  log = console.log,
  startExecutor = defaultStartExecutor,
  startNode = defaultStartNode,
  checkSession = defaultCheckSession,
  sessionCheckMs = SESSION_CHECK_MS,
  nodeRetryBaseMs = NODE_RETRY_BASE_MS,
  home = os.homedir(),
  name = defaultHostName(),
  signals = process,
}) {
  const config = loadConfig(dataDir);
  let state = {
    config,
    // `?.`: a config that says client but names no host is the start step's
    // to refuse (exit 2), not a TypeError here (exit 1, restarted forever).
    token: config?.mode === "client" && config.client?.hostUrl ? readClientSession(dataDir, config.client.hostUrl) : null,
    suspended: false,
  };
  let executor = null;
  let node = null;
  let chain = Promise.resolve();
  let timer = null;
  // A node that failed to start is tried again, backing off: main.js reports
  // the failure on screen, and here nobody would otherwise notice it.
  let nodeRetryTimer = null;
  let nodeFailures = 0;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  let finished = false;

  const executorEntry = path.join(serverDir, "dist/executor.js");
  const nodeEntry = path.join(serverDir, "dist/node.js");

  const report = (force = false) => {
    executor?.setNodeState(nodeReport(state), { force });
  };

  const sync = async () => {
    const want = desiredChildren(state);
    if (!want.node.wanted && node) {
      const previous = node;
      node = null;
      await previous.stop().catch(() => undefined);
    }
    if (!want.executor && executor) {
      const previous = executor;
      executor = null;
      await previous.stop().catch(() => undefined);
    }
    if (want.executor && !executor) {
      if (!existsSync(executorEntry)) {
        log(`[client] no executor payload at ${executorEntry}`);
      } else {
        try {
          ensureDefaultFolder(dataDir, { home, productName });
        } catch (err) {
          log(`[client] could not make the default folder: ${err instanceof Error ? err.message : String(err)}`);
        }
        executor = startExecutor({
          entry: executorEntry,
          cwd: path.dirname(executorEntry),
          apiBaseUrl: state.config.client.hostUrl,
          executorId: state.config.instanceId,
          name,
          rootsFile: rootsPath(dataDir),
          buildContext: path.join(serverDir, "sandbox"),
          token: state.token,
          log,
          onState: (s) => {
            log(`[client] executor ${s.state}${s.reason ? `: ${s.reason}` : ""}`);
            if (s.state === "unauthorized") dispatch({ type: "childUnauthorized", who: "executor" });
          },
          onRunModels: (enabled) => { dispatch({ type: "runModels", enabled }); },
        });
      }
    }
    if (want.node.wanted && !node) {
      if (!existsSync(nodeEntry)) {
        log(`[client] no node payload at ${nodeEntry}`);
      } else {
        try {
          node = await startNode({
            dataDir,
            entry: nodeEntry,
            cwd: serverDir,
            migrationsDir,
            apiBaseUrl: state.config.client.hostUrl,
            instanceId: state.config.instanceId,
            name,
            token: state.token,
            log,
            onState: (s) => {
              log(`[client] models ${s.state}${s.reason ? `: ${s.reason}` : ""}`);
              if (s.state === "unauthorized") dispatch({ type: "childUnauthorized", who: "node" });
            },
          });
          nodeFailures = 0;
        } catch (err) {
          const delay = Math.min(nodeRetryBaseMs * 2 ** nodeFailures, NODE_RETRY_MAX_MS);
          nodeFailures++;
          log(`[client] could not start this device's models: ${err instanceof Error ? err.message : String(err)}; trying again in ${String(Math.round(delay / 1000))}s`);
          if (!nodeRetryTimer) {
            nodeRetryTimer = setTimeout(() => {
              nodeRetryTimer = null;
              void dispatch({ type: "retry" });
            }, delay);
          }
        }
      }
    } else if (!want.node.wanted) {
      log(`[client] models on this device: off (${want.node.reason})`);
    }
    report();
  };

  const stopAll = async () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (nodeRetryTimer) {
      clearTimeout(nodeRetryTimer);
      nodeRetryTimer = null;
    }
    const n = node;
    const e = executor;
    node = null;
    executor = null;
    // The node first: it drains against its own Postgres, which it stops.
    if (n) await n.stop().catch(() => undefined);
    if (e) await e.stop().catch(() => undefined);
  };

  function run(action) {
    switch (action.type) {
      case "log":
        log(`[client] ${action.line}`);
        return undefined;
      case "saveConfig":
        saveConfig(dataDir, action.config);
        return undefined;
      case "reportNode":
        report(action.force);
        return undefined;
      case "sync":
        return sync();
      case "signOut":
        clearClientSession(dataDir);
        return stopAll();
      case "exit":
        return stopAll().then(() => {
          if (!finished) {
            finished = true;
            resolveDone(action.code);
          }
        });
      default:
        return undefined;
    }
  }

  /** Serialised, like main.js's syncs: no two steps' effects interleave. */
  function dispatch(event) {
    chain = chain.then(async () => {
      if (finished) return;
      const step = clientRuntimeStep(state, event);
      state = step.state;
      for (const action of step.actions) {
        await run(action);
        if (finished) return;
      }
    }).catch((err) => {
      log(`[client] ${err instanceof Error ? err.message : String(err)}`);
    });
    return chain;
  }

  const checkNow = async () => {
    if (finished || !state.token) return;
    const result = await checkSession(state.config.client.hostUrl, state.token);
    await dispatch({ type: "sessionCheck", result });
  };

  const onSignal = () => { void dispatch({ type: "shutdown" }); };
  signals.once?.("SIGINT", onSignal);
  signals.once?.("SIGTERM", onSignal);

  await dispatch({ type: "start" });
  if (!finished) {
    await checkNow();
    if (!finished) timer = setInterval(() => { void checkNow(); }, sessionCheckMs);
  }
  const code = await done;
  signals.off?.("SIGINT", onSignal);
  signals.off?.("SIGTERM", onSignal);
  return code;
}
