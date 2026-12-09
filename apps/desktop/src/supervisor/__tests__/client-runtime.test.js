import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { clientRuntimeStep, desiredChildren, EXIT_NOT_SIGNED_IN, nodeReport, runClient, SESSION_CHECK_MS, sessionCheckOverride } from "../client-runtime.js";
import { readSecrets, updateSecrets } from "../secrets.js";

const HOST = "https://loxaic-nuke.example.ts.net";
const client = (extra = {}) => ({ version: 1, mode: "client", instanceId: "inst-1", client: { hostUrl: HOST, ...extra } });
const types = (actions) => actions.map((a) => a.type);

describe("clientRuntimeStep: start", () => {
  it("exits 2 with no client config", () => {
    const { actions } = clientRuntimeStep({ config: null, token: null, suspended: false }, { type: "start" });
    expect(actions.at(-1)).toEqual({ type: "exit", code: EXIT_NOT_SIGNED_IN });
    expect(EXIT_NOT_SIGNED_IN).toBe(2);
  });

  it("exits 2 for a host config", () => {
    const config = { version: 1, mode: "host", instanceId: "x", host: { name: "h", port: 4100 } };
    const { actions } = clientRuntimeStep({ config, token: "t", suspended: false }, { type: "start" });
    expect(actions.at(-1)).toEqual({ type: "exit", code: 2 });
  });

  it("exits 2 when not signed in, and says how to sign in", () => {
    const { actions } = clientRuntimeStep({ config: client(), token: null, suspended: false }, { type: "start" });
    expect(types(actions)).toEqual(["log", "exit"]);
    expect(actions[0].line).toContain(`--join ${HOST}`);
    expect(actions[1].code).toBe(2);
  });

  it("refuses a tsnet client config", () => {
    const { actions } = clientRuntimeStep({ config: client({ via: "tsnet" }), token: "t", suspended: false }, { type: "start" });
    expect(actions.at(-1)).toEqual({ type: "exit", code: 2 });
    expect(actions[0].line).toMatch(/Tailscale/);
  });

  it("syncs when signed in", () => {
    const { actions } = clientRuntimeStep({ config: client(), token: "t", suspended: false }, { type: "start" });
    expect(types(actions)).toEqual(["log", "sync"]);
  });
});

describe("desiredChildren", () => {
  it("runs the executor only, with run models off", () => {
    const want = desiredChildren({ config: client(), token: "t", suspended: false });
    expect(want.executor).toBe(true);
    expect(want.node.wanted).toBe(false);
  });

  it("runs both with run models on", () => {
    const want = desiredChildren({ config: client({ runModels: true }), token: "t", suspended: false });
    expect(want).toEqual({ executor: true, node: { wanted: true, reason: null } });
  });

  it("runs neither without a token or while suspended", () => {
    expect(desiredChildren({ config: client({ runModels: true }), token: null, suspended: false }).executor).toBe(false);
    expect(desiredChildren({ config: client({ runModels: true }), token: null, suspended: false }).node.wanted).toBe(false);
    const suspended = desiredChildren({ config: client({ runModels: true }), token: "t", suspended: true });
    expect(suspended.executor).toBe(false);
    expect(suspended.node.wanted).toBe(false);
  });
});

describe("clientRuntimeStep: the owner's remote switch", () => {
  it("turns it on: saves, answers with force, says so, syncs", () => {
    const { state, actions } = clientRuntimeStep({ config: client(), token: "t", suspended: false }, { type: "runModels", enabled: true });
    expect(state.config.client.runModels).toBe(true);
    expect(types(actions)).toEqual(["saveConfig", "reportNode", "log", "sync"]);
    expect(actions[1].force).toBe(true);
    expect(actions[2].line).toMatch(/turned on from another of your devices/);
  });

  it("turns it off", () => {
    const { state, actions } = clientRuntimeStep({ config: client({ runModels: true }), token: "t", suspended: false }, { type: "runModels", enabled: false });
    expect(state.config.client.runModels).toBeUndefined();
    expect(types(actions)).toEqual(["saveConfig", "reportNode", "log", "sync"]);
    expect(actions[2].line).toMatch(/turned off/);
  });

  it("an unchanged switch is still saved and answered, with no announcement", () => {
    const { actions } = clientRuntimeStep({ config: client({ runModels: true }), token: "t", suspended: false }, { type: "runModels", enabled: true });
    expect(types(actions)).toEqual(["saveConfig", "reportNode", "sync"]);
  });

  it("while suspended: refused, and still answered with force", () => {
    const before = { config: client(), token: "t", suspended: true };
    const { state, actions } = clientRuntimeStep(before, { type: "runModels", enabled: true });
    expect(state).toBe(before);
    expect(actions).toEqual([{ type: "reportNode", force: true }]);
  });
});

describe("clientRuntimeStep: the session", () => {
  const signedIn = { config: client({ runModels: true }), token: "t", suspended: false };

  it("ok: nothing", () => {
    expect(clientRuntimeStep(signedIn, { type: "sessionCheck", result: "ok" }).actions).toEqual([]);
  });

  it("unreachable: keeps running (a host that is down never signs this machine out)", () => {
    const { state, actions } = clientRuntimeStep(signedIn, { type: "sessionCheck", result: "unreachable" });
    expect(state.token).toBe("t");
    expect(types(actions)).toEqual(["log"]);
  });

  it("signed out by the host: forget the token, stop, exit 2", () => {
    const { state, actions } = clientRuntimeStep(signedIn, { type: "sessionCheck", result: "signed-out" });
    expect(state.token).toBeNull();
    expect(types(actions)).toEqual(["log", "signOut", "exit"]);
    expect(actions[0].line).toContain(`--join ${HOST}`);
    expect(actions[2].code).toBe(2);
  });

  it("a child refused the session: the same as signed out", () => {
    for (const who of ["executor", "node"]) {
      const { actions } = clientRuntimeStep(signedIn, { type: "childUnauthorized", who });
      expect(types(actions)).toEqual(["log", "signOut", "exit"]);
    }
  });

  it("shutdown exits 0", () => {
    const { state, actions } = clientRuntimeStep(signedIn, { type: "shutdown" });
    expect(state.suspended).toBe(true);
    expect(actions).toEqual([{ type: "exit", code: 0 }]);
  });
});

describe("nodeReport", () => {
  it("reports the switch, and unavailable while suspended", () => {
    expect(nodeReport({ config: client({ runModels: true }), suspended: false })).toEqual({ available: true, enabled: true });
    expect(nodeReport({ config: client(), suspended: false })).toEqual({ available: true, enabled: false });
    expect(nodeReport({ config: client({ runModels: true }), suspended: true })).toEqual({ available: false, enabled: true });
  });
});

// ── runClient, with the executor, node and host stood in for ──

let dir;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function setUp(config, token) {
  dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-client-rt-"));
  const dataDir = path.join(dir, "data");
  const serverDir = path.join(dir, "server");
  mkdirSync(path.join(serverDir, "dist"), { recursive: true });
  writeFileSync(path.join(serverDir, "dist/executor.js"), "");
  writeFileSync(path.join(serverDir, "dist/node.js"), "");
  mkdirSync(dataDir, { recursive: true });
  if (config) writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(config));
  if (token) updateSecrets(dataDir, { clientSession: { hostUrl: HOST, token } });
  return { dataDir, serverDir };
}

function fakes() {
  const calls = { executors: [], nodes: [], checks: [], logs: [] };
  const startExecutor = (opts) => {
    const handle = { opts, stopped: false, nodeStates: [], setNodeState: (s, o) => { handle.nodeStates.push({ ...s, force: o?.force ?? false }); }, stop: async () => { handle.stopped = true; } };
    calls.executors.push(handle);
    return handle;
  };
  const startNode = async (opts) => {
    const handle = { opts, stopped: false, stop: async () => { handle.stopped = true; } };
    calls.nodes.push(handle);
    return handle;
  };
  return { calls, startExecutor, startNode };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("runClient", () => {
  it("not signed in: starts nothing and resolves 2", async () => {
    const { dataDir, serverDir } = setUp(client({ runModels: true }), null);
    const { calls, startExecutor, startNode } = fakes();
    const code = await runClient({ dataDir, serverDir, migrationsDir: "m", productName: "Loxaic Beta", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: (l) => calls.logs.push(l), signals: new EventEmitter() });
    expect(code).toBe(2);
    expect(calls.executors).toHaveLength(0);
    expect(calls.nodes).toHaveLength(0);
  });

  it("a token stored for another host counts as not signed in", async () => {
    const { dataDir, serverDir } = setUp(client(), null);
    updateSecrets(dataDir, { clientSession: { hostUrl: "https://elsewhere.example", token: "t" } });
    const { startExecutor, startNode } = fakes();
    const code = await runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: () => {}, signals: new EventEmitter() });
    expect(code).toBe(2);
  });

  it("signed in: runs the executor and node with the token, then shuts down cleanly", async () => {
    const { dataDir, serverDir } = setUp(client({ runModels: true }), "tok-1");
    const { calls, startExecutor, startNode } = fakes();
    const signals = new EventEmitter();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "Loxaic Beta", home: dir, name: "Pheonix", startExecutor, startNode, checkSession: async () => "ok", log: (l) => calls.logs.push(l), signals });
    await until(() => calls.nodes.length === 1);
    const [executor] = calls.executors;
    expect(executor.opts.token).toBe("tok-1");
    expect(executor.opts.apiBaseUrl).toBe(HOST);
    expect(executor.opts.executorId).toBe("inst-1");
    expect(executor.opts.name).toBe("Pheonix");
    expect(calls.nodes[0].opts.token).toBe("tok-1");
    expect(calls.nodes[0].opts.instanceId).toBe("inst-1");
    expect(calls.nodes[0].opts.migrationsDir).toBe("m");
    // The default folder is seeded before the executor starts.
    expect(JSON.parse(readFileSync(path.join(dataDir, "executor-roots.json"), "utf8")).defaultFolder).toBe(path.join(dir, "Loxaic Beta"));
    expect(executor.nodeStates.at(-1)).toMatchObject({ available: true, enabled: true });
    signals.emit("SIGTERM");
    expect(await running).toBe(0);
    expect(executor.stopped).toBe(true);
    expect(calls.nodes[0].stopped).toBe(true);
    // A shutdown is not a sign-out.
    expect(readSecrets(dataDir).clientSession.token).toBe("tok-1");
  });

  it("run models off: the executor alone", async () => {
    const { dataDir, serverDir } = setUp(client(), "t");
    const { calls, startExecutor, startNode } = fakes();
    const signals = new EventEmitter();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: () => {}, signals });
    await until(() => calls.executors.length === 1);
    await tick();
    expect(calls.nodes).toHaveLength(0);
    signals.emit("SIGINT");
    expect(await running).toBe(0);
  });

  it("the owner turns the node on and off from afar: config follows, node starts and stops, every request answered with force", async () => {
    const { dataDir, serverDir } = setUp(client(), "t");
    const { calls, startExecutor, startNode } = fakes();
    const signals = new EventEmitter();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: (l) => calls.logs.push(l), signals });
    await until(() => calls.executors.length === 1);
    const [executor] = calls.executors;

    executor.opts.onRunModels(true);
    await until(() => calls.nodes.length === 1);
    expect(JSON.parse(readFileSync(path.join(dataDir, "config.json"), "utf8")).client.runModels).toBe(true);
    expect(executor.nodeStates.some((s) => s.force && s.enabled)).toBe(true);
    expect(calls.logs.some((l) => /turned on from another of your devices/.test(l))).toBe(true);

    executor.opts.onRunModels(false);
    await until(() => calls.nodes[0].stopped);
    expect(JSON.parse(readFileSync(path.join(dataDir, "config.json"), "utf8")).client.runModels).toBeUndefined();
    expect(executor.nodeStates.at(-1)).toMatchObject({ enabled: false });
    expect(executor.stopped).toBe(false);

    signals.emit("SIGTERM");
    expect(await running).toBe(0);
  });

  it("signed out by the host at a check: stops both, forgets the token, resolves 2", async () => {
    const { dataDir, serverDir } = setUp(client({ runModels: true }), "t");
    const { calls, startExecutor, startNode } = fakes();
    let answer = "ok";
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => answer, sessionCheckMs: 20, log: () => {}, signals: new EventEmitter() });
    await until(() => calls.nodes.length === 1);
    answer = "signed-out";
    expect(await running).toBe(2);
    expect(calls.executors[0].stopped).toBe(true);
    expect(calls.nodes[0].stopped).toBe(true);
    expect(readSecrets(dataDir).clientSession).toBeUndefined();
  });

  it("an unreachable host at every check keeps it running and signed in", async () => {
    const { dataDir, serverDir } = setUp(client(), "t");
    const { calls, startExecutor, startNode } = fakes();
    let checks = 0;
    const signals = new EventEmitter();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => { checks++; return "unreachable"; }, sessionCheckMs: 10, log: () => {}, signals });
    await until(() => checks >= 4);
    expect(calls.executors[0].stopped).toBe(false);
    expect(readSecrets(dataDir).clientSession.token).toBe("t");
    signals.emit("SIGTERM");
    expect(await running).toBe(0);
  });

  it("checks the session with the stored token, on the host it belongs to", async () => {
    const { dataDir, serverDir } = setUp(client(), "tok-9");
    const { startExecutor, startNode } = fakes();
    const seen = [];
    const signals = new EventEmitter();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async (h, t) => { seen.push([h, t]); return "ok"; }, log: () => {}, signals });
    await until(() => seen.length >= 1);
    expect(seen[0]).toEqual([HOST, "tok-9"]);
    signals.emit("SIGTERM");
    await running;
  });

  it("the executor refused: signed out, resolves 2", async () => {
    const { dataDir, serverDir } = setUp(client(), "t");
    const { calls, startExecutor, startNode } = fakes();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: () => {}, signals: new EventEmitter() });
    await until(() => calls.executors.length === 1);
    calls.executors[0].opts.onState({ state: "unauthorized", reason: "x" });
    expect(await running).toBe(2);
    expect(readSecrets(dataDir).clientSession).toBeUndefined();
  });

  it("the node refused: signed out, resolves 2", async () => {
    const { dataDir, serverDir } = setUp(client({ runModels: true }), "t");
    const { calls, startExecutor, startNode } = fakes();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: () => {}, signals: new EventEmitter() });
    await until(() => calls.nodes.length === 1);
    calls.nodes[0].opts.onState({ state: "unauthorized", reason: "x" });
    expect(await running).toBe(2);
    expect(calls.executors[0].stopped).toBe(true);
  });
});

describe("the session check interval", () => {
  it("is hourly unless overridden with at least a second", () => {
    expect(SESSION_CHECK_MS).toBe(60 * 60 * 1000);
    expect(sessionCheckOverride(undefined)).toEqual({});
    expect(sessionCheckOverride("")).toEqual({});
    expect(sessionCheckOverride("abc")).toEqual({});
    expect(sessionCheckOverride("999")).toEqual({});
    expect(sessionCheckOverride("2000")).toEqual({ sessionCheckMs: 2000 });
  });
});

describe("a device node that fails to start", () => {
  it("retry: syncs again, unless suspended", () => {
    expect(clientRuntimeStep({ config: client(), token: "t", suspended: false }, { type: "retry" }).actions).toEqual([{ type: "sync" }]);
    expect(clientRuntimeStep({ config: client(), token: "t", suspended: true }, { type: "retry" }).actions).toEqual([]);
  });

  it("is reported, retried with backoff, and the executor keeps running meanwhile", async () => {
    const { dataDir, serverDir } = setUp(client({ runModels: true }), "t");
    const { calls, startExecutor } = fakes();
    let attempts = 0;
    const startNode = async (opts) => {
      attempts++;
      if (attempts < 3) throw new Error("postgres did not start");
      const handle = { opts, stopped: false, stop: async () => { handle.stopped = true; } };
      calls.nodes.push(handle);
      return handle;
    };
    const signals = new EventEmitter();
    const logs = [];
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: (l) => logs.push(l), signals, nodeRetryBaseMs: 10 });
    await until(() => calls.nodes.length === 1);
    expect(attempts).toBe(3);
    expect(logs.filter((l) => l.includes("could not start this device's models: postgres did not start"))).toHaveLength(2);
    expect(calls.executors).toHaveLength(1);
    expect(calls.executors[0].stopped).toBe(false);
    // The host still hears where the switch is, after each failure too.
    expect(calls.executors[0].nodeStates.length).toBeGreaterThanOrEqual(3);
    signals.emit("SIGTERM");
    expect(await running).toBe(0);
  });

  it("a shutdown during the backoff starts nothing more", async () => {
    const { dataDir, serverDir } = setUp(client({ runModels: true }), "t");
    const { startExecutor } = fakes();
    let attempts = 0;
    const startNode = async () => { attempts++; throw new Error("no"); };
    const signals = new EventEmitter();
    const running = runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: () => {}, signals, nodeRetryBaseMs: 50 });
    await until(() => attempts === 1);
    signals.emit("SIGTERM");
    expect(await running).toBe(0);
    await new Promise((r) => setTimeout(r, 150));
    expect(attempts).toBe(1);
  });
});

describe("a broken client config", () => {
  it("mode client with no client section exits 2 rather than throwing", async () => {
    const { dataDir, serverDir } = setUp({ version: 1, mode: "client", instanceId: "i" }, null);
    const { startExecutor, startNode } = fakes();
    const code = await runClient({ dataDir, serverDir, migrationsDir: "m", productName: "P", home: dir, startExecutor, startNode, checkSession: async () => "ok", log: () => {}, signals: new EventEmitter() });
    expect(code).toBe(2);
  });
});
