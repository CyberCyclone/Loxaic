import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startNode } from "../node.js";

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
