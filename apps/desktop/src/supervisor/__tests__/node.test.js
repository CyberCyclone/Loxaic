import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { nodeAvailable, nodeWanted, reapRecordedNode, remoteRunModelsAllowed, reportedNodeState, startNode, withRunModels } from "../node.js";

/**
 * A stand-in for dist/node.js that reports what it was given, so the test can
 * assert where the token travelled — only on stdin — and that speaks the real
 * node's stdout handshake. `NODE_SCRIPT` picks what it says after the report.
 */
const FAKE_NODE = `
const { createInterface } = require("node:readline");
const rl = createInterface({ input: process.stdin });
rl.once("line", (line) => {
  const leaked = Object.entries(process.env).filter(([, v]) => v && v.includes(line)).map(([k]) => k);
  const inArgv = process.argv.some((a) => a.includes(line));
  process.stdout.write("LOXAIC_LISTENING 1234\\n");
  process.stdout.write("REPORT " + JSON.stringify({
    token: line,
    leakedEnv: leaked,
    inArgv,
    env: {
      api: process.env.LOXAIC_API_URL,
      id: process.env.LOXAIC_INSTANCE_ID,
      name: process.env.LOXAIC_NODE_NAME,
      db: process.env.DATABASE_URL,
      llama: process.env.LLAMA_DIR,
    },
    envKeys: Object.keys(process.env).sort(),
  }) + "\\n");
  const script = require("node:fs").readFileSync(process.env.LOXAIC_DATA_DIR + "/script", "utf8").trim();
  if (script === "unauthorized") {
    process.stdout.write("LOXAIC_NODE_UNAUTHORIZED\\n");
    process.exit(0);
  }
  if (script === "refused") {
    process.stdout.write("LOXAIC_NODE_REFUSED Update Loxaic on this device to share its models.\\n");
    process.exit(0);
  }
  process.stdout.write("LOXAIC_NODE_CONNECTED\\n");
  process.stdout.write("LOXAIC_NODE_DISABLED on\\n");
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

let dir;
let running = [];

afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function start(script = "connect") {
  dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-node-sup-"));
  const entry = path.join(dir, "node.js");
  writeFileSync(entry, FAKE_NODE);
  writeFileSync(path.join(dir, "script"), script);
  const lines = [];
  const states = [];
  const db = { stopped: false };
  const controller = await startNode({
    dataDir: dir,
    entry,
    cwd: dir,
    migrationsDir: path.join(dir, "drizzle"),
    apiBaseUrl: "http://127.0.0.1:1",
    instanceId: "machine-1",
    name: "Test Laptop",
    token: "sekrit-node-token",
    log: (line) => lines.push(line),
    onState: (s) => states.push(s),
    openDatabase: async () => ({
      url: "postgresql://postgres:pw@127.0.0.1:5999/loxaic",
      embedded: true,
      stop: async () => { db.stopped = true; },
    }),
  });
  running.push(controller);
  return { controller, lines, states, db };
}

async function waitFor(fn, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function report(lines) {
  const line = lines.find((l) => l.includes("REPORT "));
  return line ? JSON.parse(line.slice(line.indexOf("REPORT ") + 7)) : null;
}

describe("startNode", () => {
  it("hands the token over on stdin only, and builds the env from scratch", async () => {
    const { lines } = await start();
    const r = await waitFor(() => report(lines));
    expect(r.token).toBe("sekrit-node-token");
    expect(r.leakedEnv).toEqual([]);
    expect(r.inArgv).toBe(false);
    expect(r.env).toEqual({
      api: "http://127.0.0.1:1",
      id: "machine-1",
      name: "Test Laptop",
      db: "postgresql://postgres:pw@127.0.0.1:5999/loxaic",
      llama: path.join(dir, "llama"),
    });
    // Nothing from this process's own environment beyond what it was given.
    expect(r.envKeys).not.toContain("VITEST");
  });

  it("follows the handshake: online, and an admin's switch as the node heard it", async () => {
    const { states } = await start();
    await waitFor(() => states.some((s) => s.state === "online"));
    await waitFor(() => states.at(-1)?.disabled === true);
    expect(states[0]).toMatchObject({ state: "starting", disabled: false });
  });

  it("does not restart a node the server refused, and says why", async () => {
    const unauthorized = await start("unauthorized");
    await waitFor(() => unauthorized.states.some((s) => s.state === "unauthorized"));
    await new Promise((r) => setTimeout(r, 1_300));
    expect(unauthorized.states.at(-1)?.state).toBe("unauthorized");
    await unauthorized.controller.stop();
    running = [];
    rmSync(dir, { recursive: true, force: true });

    const refused = await start("refused");
    await waitFor(() => refused.states.some((s) => s.state === "refused"));
    expect(refused.states.find((s) => s.state === "refused")?.reason).toBe("Update Loxaic on this device to share its models.");
  });

  it("stops the node, then its database, and forgets the pid", async () => {
    const { controller, states, db } = await start();
    await waitFor(() => states.some((s) => s.state === "online"));
    expect(existsSync(path.join(dir, "node.pid"))).toBe(true);
    await controller.stop();
    expect(db.stopped).toBe(true);
    expect(existsSync(path.join(dir, "node.pid"))).toBe(false);
    expect(states.at(-1)?.state).toBe("offline");
  });
});

describe("reaping a node a previous run left behind", () => {
  const children = [];
  afterEach(() => {
    for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
  });

  /** A long-lived process whose command line names `marker`, and whether it
   * was asked to stop (it exits 0 on SIGTERM) or killed. */
  async function orphan(marker) {
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);", marker]);
    children.push(child);
    const exited = new Promise((resolve) => { child.once("exit", (code, signal) => { resolve({ code, signal }); }); });
    await new Promise((r) => setTimeout(r, 150));
    return { pid: child.pid, exited, child };
  }

  it("stops a recorded process that is still the node, asking it to stop first", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-node-reap-"));
    const entry = path.join(dir, "dist", "node.js");
    const o = await orphan(entry);
    const pidFile = path.join(dir, "node.pid");
    writeFileSync(pidFile, `${String(o.pid)}\n${entry}\n`);
    await reapRecordedNode(pidFile, () => undefined);
    // SIGTERM, which it handled: a clean exit, not a kill.
    expect(await o.exited).toEqual({ code: 0, signal: null });
    expect(existsSync(pidFile)).toBe(false);
  });

  it("leaves alone a process that now has the recorded pid but is something else", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-node-reap-"));
    const o = await orphan("someone-elses-program");
    const pidFile = path.join(dir, "node.pid");
    writeFileSync(pidFile, `${String(o.pid)}\n${path.join(dir, "dist", "node.js")}\n`);
    await reapRecordedNode(pidFile, () => undefined);
    await new Promise((r) => setTimeout(r, 200));
    expect(o.child.exitCode).toBeNull();
    expect(o.child.signalCode).toBeNull();
    expect(existsSync(pidFile)).toBe(false);
  });

  it("kills a node that will not stop when asked", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-node-reap-"));
    const entry = path.join(dir, "dist", "node.js");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);", entry]);
    children.push(child);
    const exited = new Promise((resolve) => { child.once("exit", (code, signal) => { resolve({ code, signal }); }); });
    await new Promise((r) => setTimeout(r, 150));
    const pidFile = path.join(dir, "node.pid");
    writeFileSync(pidFile, `${String(child.pid)}\n${entry}\n`);
    await reapRecordedNode(pidFile, () => undefined, { graceMs: 300 });
    expect(await exited).toEqual({ code: null, signal: "SIGKILL" });
  });
});

describe("whether the node should run", () => {
  const config = { mode: "client", client: { hostUrl: "http://box.local:4100", runModels: true } };
  const base = { suspended: false, instanceMode: "client", config, apiBaseUrl: "http://box.local:4100", apiClient: null, sessionToken: "t" };

  it("runs for a signed-in client of the host it is set up for, with the switch on", () => {
    expect(nodeWanted(base)).toEqual({ wanted: true, reason: null });
    expect(nodeWanted({ ...base, apiBaseUrl: "http://box.local:4100/" }).wanted).toBe(true);
  });

  it("never runs while a mode switch, detach or quit is under way", () => {
    expect(nodeWanted({ ...base, suspended: true })).toEqual({ wanted: false, reason: "off" });
  });

  it("does not follow a launch pointed at another server, and is not offered there", () => {
    const elsewhere = { ...base, apiBaseUrl: "http://127.0.0.1:4055" };
    expect(nodeWanted(elsewhere).wanted).toBe(false);
    expect(nodeAvailable(elsewhere)).toBe(false);
    // No stored client config at all (a launch override on a fresh install).
    expect(nodeAvailable({ ...base, config: null })).toBe(false);
  });

  it("over a tailnet, follows the stored config the launch was started from", () => {
    const tsnet = { mode: "client", client: { hostUrl: "box", via: "tsnet", runModels: true } };
    expect(nodeWanted({ ...base, config: tsnet, apiBaseUrl: "http://127.0.0.1:61234", apiClient: tsnet.client }).wanted).toBe(true);
    expect(nodeWanted({ ...base, config: tsnet, apiBaseUrl: "http://127.0.0.1:61234", apiClient: null }).wanted).toBe(false);
  });

  it("says why it is not running", () => {
    expect(nodeWanted({ ...base, config: { ...config, client: { hostUrl: config.client.hostUrl } } }).reason).toBe("off");
    expect(nodeWanted({ ...base, sessionToken: null }).reason).toBe("not signed in");
  });
});

describe("turning the switch on or off (#371)", () => {
  const client = { version: 1, mode: "client", instanceId: "i-1", client: { hostUrl: "box", via: "tsnet" } };

  it("sets and clears runModels on a client's config, leaving the rest and the original alone", () => {
    const on = withRunModels(client, true);
    expect(on).toEqual({ ...client, client: { ...client.client, runModels: true } });
    expect(client.client).not.toHaveProperty("runModels");
    const off = withRunModels(on, false);
    expect(off).toEqual(client);
    expect(off.client).not.toHaveProperty("runModels");
  });

  it("takes only a real true as on", () => {
    expect(withRunModels(client, "true").client).not.toHaveProperty("runModels");
    expect(withRunModels(client, 1).client).not.toHaveProperty("runModels");
  });

  it("has no switch to change outside client mode", () => {
    expect(withRunModels({ version: 1, mode: "solo" }, true)).toBeNull();
    expect(withRunModels(null, true)).toBeNull();
  });
});

describe("whether to act on the owner's remote switch (#371)", () => {
  const config = { mode: "client", client: { hostUrl: "http://box.local:4100" } };
  const base = { suspended: false, instanceMode: "client", config, apiBaseUrl: "http://box.local:4100", apiClient: null };

  it("acts for a client of the host it is set up for, whether or not it is on now", () => {
    expect(remoteRunModelsAllowed(base)).toBe(true);
  });

  it("does not act for a launch pointed at another server, or in another mode", () => {
    expect(remoteRunModelsAllowed({ ...base, apiBaseUrl: "http://127.0.0.1:4055" })).toBe(false);
    expect(remoteRunModelsAllowed({ ...base, instanceMode: "solo" })).toBe(false);
  });

  it("does not act while a mode switch, detach or quit is under way", () => {
    expect(remoteRunModelsAllowed({ ...base, suspended: true })).toBe(false);
  });

  it("tells the server the switch is unavailable while suspended, so a request then is answered at once", () => {
    expect(reportedNodeState({ available: true, enabled: true }, { suspended: false })).toEqual({ available: true, enabled: true });
    expect(reportedNodeState({ available: true, enabled: true }, { suspended: true })).toEqual({ available: false, enabled: true });
    expect(reportedNodeState({ available: false, enabled: false }, { suspended: false })).toEqual({ available: false, enabled: false });
  });
});
