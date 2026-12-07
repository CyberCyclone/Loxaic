import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startExecutor, WINDOWS_ENV_NAMES, windowsEnv } from "../executor.js";
import { addRoot, defaultFolderSeeder, ensureDefaultFolder, loadDefaultFolder, loadNewAgentsHere, loadOrCreateExecutorId, loadRoots, removeRoot, rootsPath, setNewAgentsHere } from "../executor-store.js";

/**
 * A stand-in for dist/executor.js that reports what it was given, so the
 * test can assert *where* the token travelled: only on stdin. It speaks the
 * same stdout handshake the real one does.
 */
const FAKE_EXECUTOR = `
const { createInterface } = require("node:readline");
const rl = createInterface({ input: process.stdin });
let first = true;
rl.on("line", (line) => {
  if (first) {
    first = false;
    const leaked = Object.entries(process.env).filter(([, v]) => v && v.includes(line)).map(([k]) => k);
    const inArgv = process.argv.some((a) => a.includes(line));
    process.stdout.write("REPORT " + JSON.stringify({
      token: line,
      leakedEnv: leaked,
      inArgv,
      api: process.env.LOXAIC_API_URL,
      id: process.env.LOXAIC_EXECUTOR_ID,
      name: process.env.LOXAIC_EXECUTOR_NAME,
      roots: process.env.LOXAIC_EXECUTOR_ROOTS_FILE,
      envKeys: Object.keys(process.env).sort(),
    }) + "\\n");
    process.stdout.write("LOXAIC_EXECUTOR_CONNECTED\\n");
    return;
  }
  process.stdout.write("CONTROL " + line + "\\n");
  if (line.includes("unauthorized-please")) {
    process.stdout.write("LOXAIC_EXECUTOR_UNAUTHORIZED\\n");
    process.exit(0);
  }
  // Stands in for the owner flipping the switch from another device: told
  // where it is, the "server" asks for the other position.
  if (line.includes('"type":"node","available":true')) {
    process.stdout.write(line.includes('"enabled":false') ? "LOXAIC_EXECUTOR_RUN_MODELS on\\n" : "LOXAIC_EXECUTOR_RUN_MODELS off\\n");
  }
});
rl.on("close", () => process.exit(0));
`;

let dir;
let running = [];

afterEach(async () => {
  for (const r of running.splice(0)) await r.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function fakeEntry() {
  dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-executor-sup-"));
  const entry = path.join(dir, "executor.js");
  writeFileSync(entry, FAKE_EXECUTOR);
  return entry;
}

function start(entry, overrides = {}) {
  const lines = [];
  const states = [];
  const controller = startExecutor({
    entry,
    cwd: dir,
    apiBaseUrl: "http://127.0.0.1:1",
    executorId: "machine-1",
    name: "Test Machine",
    rootsFile: path.join(dir, "roots.json"),
    token: "sekrit-token-value",
    log: (line) => lines.push(line),
    onState: (s) => states.push(s),
    ...overrides,
  });
  running.push(controller);
  return { controller, lines, states };
}

async function waitFor(fn, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("startExecutor", () => {
  it("hands the token over on stdin only — never in the environment or argv — and builds the env from scratch", async () => {
    // A value that is in *this* process's environment and must not be in
    // the child's: proof the env is built up, not filtered down.
    process.env.LOXAIC_TEST_SENTINEL = "must-not-leak";
    try {
      const { controller, lines } = start(fakeEntry());
      const report = await waitFor(() => lines.find((l) => l.includes("REPORT ")));
      const parsed = JSON.parse(report.slice(report.indexOf("REPORT ") + 7));
      expect(parsed.token).toBe("sekrit-token-value");
      expect(parsed.leakedEnv).toEqual([]);
      expect(parsed.inArgv).toBe(false);
      expect(parsed.api).toBe("http://127.0.0.1:1");
      expect(parsed.id).toBe("machine-1");
      expect(parsed.name).toBe("Test Machine");
      expect(parsed.roots).toBe(path.join(dir, "roots.json"));
      expect(parsed.envKeys).not.toContain("LOXAIC_TEST_SENTINEL");
      for (const key of ["ELECTRON_RUN_AS_NODE", "HOME", "PATH", "NODE_ENV"]) expect(parsed.envKeys).toContain(key);
      // Only what we set, plus whatever the OS itself stamps on every
      // process (macOS adds __CF_USER_TEXT_ENCODING, for one).
      const ours = new Set(["ELECTRON_RUN_AS_NODE", "HOME", "LOXAIC_API_URL", "LOXAIC_EXECUTOR_ID", "LOXAIC_EXECUTOR_NAME", "LOXAIC_EXECUTOR_ROOTS_FILE", "NODE_ENV", "PATH"]);
      // On Windows, also the fixed set a command there needs (windowsEnv).
      // Windows also stamps a couple of its own on every process, as macOS
      // stamps __CF_USER_TEXT_ENCODING.
      const windows =
        process.platform === "win32"
          ? new Set([...WINDOWS_ENV_NAMES, "LOGONSERVER", "USERDOMAIN"].map((n) => n.toLowerCase()))
          : new Set();
      expect(parsed.envKeys.filter((k) => !ours.has(k) && !windows.has(k.toLowerCase()) && !k.startsWith("__"))).toEqual([]);
      await waitFor(() => controller.state.state === "online");
    } finally {
      delete process.env.LOXAIC_TEST_SENTINEL;
    }
  });

  it("tells the executor to re-read its roots over stdin", async () => {
    const { controller, lines } = start(fakeEntry());
    await waitFor(() => controller.state.state === "online");
    controller.reloadRoots();
    const control = await waitFor(() => lines.find((l) => l.includes("CONTROL ")));
    expect(control).toContain('{"type":"roots"}');
  });

  it("passes the owner's remote switch to the desktop as a bare on or off (#371)", async () => {
    const asked = [];
    const { controller, lines } = start(fakeEntry(), { onRunModels: (enabled) => asked.push(enabled) });
    await waitFor(() => controller.state.state === "online");
    controller.setNodeState({ available: true, enabled: false });
    await waitFor(() => asked.length === 1);
    controller.setNodeState({ available: true, enabled: true });
    await waitFor(() => asked.length === 2);
    expect(asked).toEqual([true, false]);
    // Neither line is logged as executor chatter.
    expect(lines.some((l) => l.includes("RUN_MODELS"))).toBe(false);
  });

  it("tells the executor where the node switch is, once per change", async () => {
    const { controller, lines } = start(fakeEntry());
    await waitFor(() => controller.state.state === "online");
    controller.setNodeState({ available: false, enabled: false });
    controller.setNodeState({ available: false, enabled: false });
    controller.setNodeState({ available: false, enabled: "yes" });
    await new Promise((r) => setTimeout(r, 200));
    expect(lines.filter((l) => l.includes("CONTROL "))).toEqual([
      '[executor] CONTROL {"type":"node","available":false,"enabled":false}',
    ]);
  });

  it("sends an unchanged node switch when forced: the answer to a remote request the desktop refused", async () => {
    const { controller, lines } = start(fakeEntry());
    await waitFor(() => controller.state.state === "online");
    controller.setNodeState({ available: true, enabled: false });
    controller.setNodeState({ available: true, enabled: false }, { force: true });
    await waitFor(() => lines.filter((l) => l.includes("CONTROL ")).length === 2);
    expect(new Set(lines.filter((l) => l.includes("CONTROL ")))).toEqual(
      new Set(['[executor] CONTROL {"type":"node","available":true,"enabled":false}']),
    );
  });

  it("tells a restarted executor where the node switch is, right after the token", async () => {
    const entry = fakeEntry();
    writeFileSync(entry, `${FAKE_EXECUTOR}\nsetTimeout(() => process.exit(3), 300);`);
    const { controller, lines } = start(entry);
    await waitFor(() => controller.state.state === "online");
    controller.setNodeState({ available: false, enabled: false });
    // Once to the first process, then again to the one that replaced it.
    await waitFor(() => lines.filter((l) => l.includes('CONTROL {"type":"node"')).length >= 2);
    const reports = lines.filter((l) => l.includes("REPORT "));
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(reports[1].slice(reports[1].indexOf("REPORT ") + 7)).token).toBe("sekrit-token-value");
    await controller.stop();
  });

  it("does not restart an executor the server rejected", async () => {
    const entry = fakeEntry();
    // A child that reports its session as rejected right after connecting.
    writeFileSync(
      entry,
      `${FAKE_EXECUTOR}\nsetTimeout(() => { process.stdout.write("LOXAIC_EXECUTOR_UNAUTHORIZED\\n"); process.exit(0); }, 50);`,
    );
    const { controller, states } = start(entry);
    await waitFor(() => controller.state.state === "unauthorized");
    // Long enough for a restart to have been scheduled and fired if it were
    // going to be — the base backoff is one second.
    await new Promise((r) => setTimeout(r, 1_300));
    expect(controller.state.state).toBe("unauthorized");
    expect(states.filter((s) => s.state === "starting")).toHaveLength(1);
    expect(states.some((s) => s.state === "connecting")).toBe(false);
  });

  it("reports offline after stop and never restarts", async () => {
    const { controller, states } = start(fakeEntry());
    await waitFor(() => controller.state.state === "online");
    await controller.stop();
    expect(controller.state.state).toBe("offline");
    await new Promise((r) => setTimeout(r, 100));
    expect(states.filter((s) => s.state === "starting")).toHaveLength(1);
  });

  it("restarts with backoff when the process dies on its own", async () => {
    const entry = fakeEntry();
    // A child that exits immediately after the handshake.
    writeFileSync(entry, `${FAKE_EXECUTOR}\nsetTimeout(() => process.exit(3), 50);`);
    const { controller, states } = start(entry);
    await waitFor(() => states.some((s) => s.reason && s.reason.includes("exited with code 3")));
    expect(controller.state.state).toBe("connecting");
    await controller.stop();
  });
});

describe("executor store", () => {
  it("adds roots once, refuses relative paths, removes only what is there, and keeps the file private", () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "loxaic-executor-store-"));
    try {
      expect(loadRoots(store)).toEqual([]);
      expect(addRoot(store, "/tmp/a")).toEqual(["/tmp/a"]);
      expect(addRoot(store, "/tmp/a")).toEqual(["/tmp/a"]);
      expect(addRoot(store, "/tmp/b")).toEqual(["/tmp/a", "/tmp/b"]);
      expect(() => addRoot(store, "relative/dir")).toThrow(/absolute/);
      expect(() => addRoot(store, 42)).toThrow(/absolute/);
      expect(removeRoot(store, "/tmp/nope")).toEqual(["/tmp/a", "/tmp/b"]);
      expect(removeRoot(store, "/tmp/a")).toEqual(["/tmp/b"]);
      expect(JSON.parse(readFileSync(rootsPath(store), "utf8"))).toEqual({ roots: ["/tmp/b"] });
      expect(statSync(rootsPath(store)).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("mints a fallback executor id once and keeps it", () => {
    const store = mkdtempSync(path.join(os.tmpdir(), "loxaic-executor-id-"));
    try {
      const first = loadOrCreateExecutorId(store);
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(loadOrCreateExecutorId(store)).toBe(first);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
});

describe("the environment a Windows executor gets", () => {
  const env = {
    Path: String.raw`C:\Windows`,
    SystemRoot: String.raw`C:\Windows`,
    COMSPEC: String.raw`C:\Windows\system32\cmd.exe`,
    USERPROFILE: String.raw`C:\Users\me`,
    "ProgramFiles(x86)": String.raw`C:\Program Files (x86)`,
    AWS_SECRET_ACCESS_KEY: "must-not-leak",
    LOXAIC_SESSION: "must-not-leak",
  };

  it("is the fixed set of names, whatever their case, and nothing else", () => {
    const out = windowsEnv(env, "win32");
    expect(out).toEqual({
      SystemRoot: String.raw`C:\Windows`,
      ComSpec: String.raw`C:\Windows\system32\cmd.exe`,
      USERPROFILE: String.raw`C:\Users\me`,
      "ProgramFiles(x86)": String.raw`C:\Program Files (x86)`,
    });
  });

  it("is nothing on any other OS", () => {
    expect(windowsEnv(env, "darwin")).toEqual({});
    expect(windowsEnv(env, "linux")).toEqual({});
  });

  it("never names a token or credential", () => {
    expect(WINDOWS_ENV_NAMES.some((n) => /token|secret|key|session|password/i.test(n))).toBe(false);
  });
});

describe("making the desktop's own Loxaic folder", () => {
  it("tries again after a failure, and stops once it has worked", () => {
    let calls = 0;
    const warned = [];
    const seed = defaultFolderSeeder(
      () => {
        calls += 1;
        if (calls === 1) throw new Error("home not mounted");
      },
      (err) => warned.push(err.message),
    );
    seed();
    seed();
    seed();
    expect(calls).toBe(2);
    expect(warned).toEqual(["home not mounted"]);
  });
});

describe("the desktop's own Loxaic folder", () => {
  let dir;
  let home;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (home) rmSync(home, { recursive: true, force: true });
  });

  function fresh() {
    dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-store-"));
    home = mkdtempSync(path.join(os.tmpdir(), "loxaic-home-"));
  }

  it("is made and approved once, named after the app", () => {
    fresh();
    const folder = ensureDefaultFolder(dir, { home, productName: "Loxaic Beta" });
    expect(folder).toBe(path.join(home, "Loxaic Beta"));
    expect(statSync(folder).isDirectory()).toBe(true);
    expect(loadRoots(dir)).toEqual([folder]);
    expect(loadDefaultFolder(dir)).toBe(folder);
    ensureDefaultFolder(dir, { home, productName: "Loxaic Beta" });
    expect(loadRoots(dir)).toEqual([folder]);
  });

  it("stays removed once the person removes it", () => {
    fresh();
    const folder = ensureDefaultFolder(dir, { home, productName: "Loxaic" });
    removeRoot(dir, folder);
    expect(loadDefaultFolder(dir)).toBeNull();
    expect(ensureDefaultFolder(dir, { home, productName: "Loxaic" })).toBeNull();
    expect(loadRoots(dir)).toEqual([]);
  });

  it("survives other folders being added and removed", () => {
    fresh();
    const folder = ensureDefaultFolder(dir, { home, productName: "Loxaic" });
    addRoot(dir, home);
    removeRoot(dir, home);
    expect(loadDefaultFolder(dir)).toBe(folder);
  });

  it("refuses a home that is not absolute", () => {
    fresh();
    expect(() => ensureDefaultFolder(dir, { home: "relative", productName: "Loxaic" })).toThrow();
    expect(loadRoots(dir)).toEqual([]);
  });

  it("starts new agents here by default, until switched off", () => {
    fresh();
    expect(loadNewAgentsHere(dir)).toBe(true);
    setNewAgentsHere(dir, false);
    expect(loadNewAgentsHere(dir)).toBe(false);
    addRoot(dir, home);
    expect(loadNewAgentsHere(dir)).toBe(false);
    setNewAgentsHere(dir, "yes");
    expect(loadNewAgentsHere(dir)).toBe(false);
  });
});
