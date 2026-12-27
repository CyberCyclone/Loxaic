/**
 * A device node for a spec (#371): the real `apps/server/src/node/main.ts`,
 * run as a process of its own with a database of its own, dialling this run's
 * server as a user would from their desktop. Only the desktop around it is
 * missing (the supervisor that starts it; the Electron lane covers that).
 *
 * Its models are seeded as downloaded and enabled, and it answers through the
 * mock backend (MOCK_INFERENCE, no router), so a completion runs the node's
 * own request checks and `streamCompletion` end to end.
 *
 * `freeze()` stops the process (SIGSTOP) without closing its socket — a laptop
 * whose lid closed — `kill()` ends it at once, and `restart()` ends it and
 * starts it again as the same machine: its desktop app quit and came back.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BASE_URL, mockHf } from '../../scripts/standup.ts';
import { startSlowRelay, type SlowRelay } from '../../../server/src/node/__tests__/slow-relay.ts';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../server');
const TSX = path.join(SERVER_DIR, 'node_modules/.bin/tsx');
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/loxaic';

export interface DeviceNode {
  instanceId: string;
  name: string;
  /** Seed more downloaded, enabled models; the node offers them within a second. */
  addModels(ids: string[]): void;
  /** Times it dialled the host, when it dials through a slow relay. */
  dials(): number;
  freeze(): void;
  thaw(): void;
  kill(): void;
  /** Ends the process and starts it again as the same machine, resolving once
   * the host has welcomed it back. Works where SIGSTOP does not (Windows). */
  restart(): Promise<void>;
  /** Stop it and drop its database. Safe to call twice. */
  stop(): Promise<void>;
}

function nodeDb(args: string[]): void {
  // On Windows `.bin/tsx` is a shell script, which execFile cannot start: Node
  // with tsx's loader instead, as standup.ts's tsxCommand does.
  const [cmd, pre] = process.platform === 'win32' ? [process.execPath, ['--import', 'tsx']] : [TSX, []];
  execFileSync(cmd, [...pre, 'test-fixtures/node-db.ts', ...args], { cwd: SERVER_DIR, env: { ...process.env, DATABASE_URL }, stdio: 'pipe' });
}

/**
 * Start a node signed in with `token`, offering `models` (bare ids). Resolves
 * once the host has welcomed it.
 *
 * `managed` runs the node's own llama.cpp as the host lane does: the fake
 * router on a fake 24 GB GPU, with this run's mock HuggingFace — so models can
 * be downloaded onto it through the host (device-model-admin.spec.ts).
 */
export async function startDeviceNode(opts: {
  token: string;
  name: string;
  /** Bare ids, or `{ id, parallel }` for a model whose preset sets `parallel`
   * (its slot count, with no llama.cpp to report one). */
  models: (string | { id: string; parallel: number })[];
  managed?: boolean;
  /** Dial the host through a slow relay that hands the node this many bytes
   * every `tickMs` (a desktop behind Tailscale's DERP relay). */
  throttle?: { bytesPerTick: number; tickMs: number };
}): Promise<DeviceNode> {
  const suffix = `${String(Date.now())}_${Math.random().toString(36).slice(2, 8)}`;
  const dbName = `loxaic_e2e_node_${suffix}`;
  const instanceId = `e2e-node-${suffix}`;
  const llamaDir = mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-node-'));
  nodeDb(['create', dbName]);
  nodeDb(['seed', dbName, instanceId, JSON.stringify(opts.models)]);
  const url = new URL(DATABASE_URL);
  url.pathname = `/${dbName}`;
  const host = new URL(BASE_URL);
  // The relay is plain TCP and the node dials it over http: it cannot stand in
  // front of an https server.
  if (opts.throttle && host.protocol !== 'http:') throw new Error(`a throttled device node needs an http server, not ${BASE_URL}`);
  const relay: SlowRelay | null = opts.throttle
    ? await startSlowRelay({ targetHost: host.hostname, targetPort: Number(host.port || 80), ...opts.throttle })
    : null;

  /** Ends `proc` at once (thawing it first, as a frozen one cannot die). */
  const killNow = (proc: ChildProcess): Promise<unknown> => {
    if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return Promise.resolve();
    const exited = new Promise((r) => proc.once('exit', r));
    try {
      process.kill(proc.pid, 'SIGCONT');
    } catch {
      // already gone, or a platform with no such signal
    }
    proc.kill('SIGKILL');
    return exited;
  };

  /** Starts the process, resolving once the host has welcomed it; one that
   * does not connect is ended before this rejects. */
  const launch = async (): Promise<ChildProcess> => {
    // Node itself with tsx's loader, not the tsx CLI: the CLI runs the script
    // in a child process, and SIGSTOP on the wrapper would freeze nothing.
    const proc: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/node/main.ts'], {
      cwd: SERVER_DIR,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DATABASE_URL: url.toString(),
        LOXAIC_API_URL: relay?.url ?? BASE_URL,
        LOXAIC_INSTANCE_ID: instanceId,
        LOXAIC_NODE_NAME: opts.name,
        MOCK_INFERENCE: 'true',
        LLAMA_DIR: llamaDir,
        ...(opts.managed
          ? {
              LLAMA_MODE: 'managed',
              LOXAIC_LLAMA_SERVER_BIN: path.join(SERVER_DIR, 'test-fixtures/fake-llama-server.mjs'),
              LOXAIC_FAKE_HARDWARE: 'gpu',
              // The fake fit tool is a Node script: run it as if sandboxed.
              LOXAIC_TEST_FIT_SANDBOX: 'skip',
              LOXAIC_FAKE_DEVICES: 'FAKE0: E2E Fake GPU (24576 MiB, 24000 MiB free)',
              HF_ENDPOINT: mockHf().url,
            }
          : { LLAMA_MODE: 'off' }),
        BETTER_AUTH_SECRET: 'e2e-node-secret-not-for-production-0123456789',
        NODE_MODELS_POLL_MS: '500',
      },
    });
    proc.stdin?.write(`${opts.token}\n`);

    const stdout = proc.stdout;
    if (!stdout) throw new Error('the device node has no stdout');
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('the device node did not connect within 60 s')); }, 60_000);
      const lines = createInterface({ input: stdout });
      lines.on('line', (line) => {
        if (line === 'LOXAIC_NODE_CONNECTED') {
          clearTimeout(timer);
          resolve();
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`the device node exited (${String(code)}) before connecting`));
      });
    });
    try {
      await connected;
    } catch (err) {
      await killNow(proc);
      throw err;
    }
    return proc;
  };

  let child: ChildProcess;
  try {
    child = await launch();
  } catch (err) {
    // Nobody gets a handle to stop() it: clean up here, or its database and
    // its models directory outlive the run.
    nodeDb(['drop', dbName]);
    rmSync(llamaDir, { recursive: true, force: true });
    await relay?.close();
    throw err;
  }

  let stopped = false;
  return {
    instanceId,
    name: opts.name,
    addModels(ids) {
      nodeDb(['seed', dbName, instanceId, JSON.stringify(ids)]);
    },
    dials() {
      return relay?.connections() ?? 0;
    },
    freeze() {
      if (child.pid) process.kill(child.pid, 'SIGSTOP');
    },
    thaw() {
      if (child.pid) process.kill(child.pid, 'SIGCONT');
    },
    kill() {
      void killNow(child);
    },
    async restart() {
      await killNow(child);
      child = await launch();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.pid) {
        try {
          process.kill(child.pid, 'SIGCONT');
        } catch {
          // already gone
        }
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        const gone = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => { r(false); }, 5_000))]);
        if (!gone) child.kill('SIGKILL');
      }
      nodeDb(['drop', dbName]);
      rmSync(llamaDir, { recursive: true, force: true });
      await relay?.close();
    },
  };
}
