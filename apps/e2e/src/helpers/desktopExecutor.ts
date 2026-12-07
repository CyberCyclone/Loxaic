/**
 * A desktop signed in to this run's server, for the remote "Run models"
 * switch (#371): the real `apps/server/src/executor/main.ts`, dialling
 * `/ws/executor` with a member's session, and this helper standing in for the
 * desktop's main process on its stdio. It tells the executor where the node
 * switch is, and reads the owner's requests (`LOXAIC_EXECUTOR_RUN_MODELS
 * on|off`) the executor passes down. The Electron lane covers the real main
 * process doing the same.
 *
 * With `apply`, the stand-in does what the desktop does on such a request:
 * moves its switch and says so. Without it, it hears and never answers.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BASE_URL } from '../../scripts/standup.ts';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../server');

export interface NodeSwitch {
  available: boolean;
  enabled: boolean;
}

export interface DesktopExecutor {
  /** The desktop's id: what `GET /v1/devices/desktops` lists it under. */
  id: string;
  /** Every request the owner made of this desktop, in order. */
  asked: boolean[];
  /** Move the desktop's own switch, as its owner would at the machine. */
  setNode(state: NodeSwitch): void;
  stop(): Promise<void>;
}

export async function startDesktopExecutor(opts: {
  token: string;
  name: string;
  node: NodeSwitch;
  apply: boolean;
  /** Folders the person approved on this desktop, and which of them is its
   * Loxaic folder (`defaultFolder`, one of `roots`), as its store holds them. */
  folders?: { roots: string[]; defaultFolder?: string };
  /** git configuration of this desktop's own (`GIT_CONFIG_*`): how a spec
   * gives it a GitHub login of its own, the way a person's machine has one. */
  gitConfig?: Record<string, string>;
}): Promise<DesktopExecutor> {
  const id = `e2e-desktop-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-desktop-'));
  if (opts.folders) writeFileSync(path.join(dir, 'roots.json'), JSON.stringify(opts.folders));
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/executor/main.ts'], {
    cwd: SERVER_DIR,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      LOXAIC_API_URL: BASE_URL,
      LOXAIC_EXECUTOR_ID: id,
      LOXAIC_EXECUTOR_NAME: opts.name,
      LOXAIC_EXECUTOR_ROOTS_FILE: path.join(dir, 'roots.json'),
      ...gitConfigEnv(opts.gitConfig ?? {}),
    },
  });
  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) throw new Error('the desktop executor has no stdio');

  let current = { ...opts.node };
  const send = (state: NodeSwitch) => {
    current = { ...state };
    stdin.write(`${JSON.stringify({ type: 'node', ...state })}\n`);
  };
  const asked: boolean[] = [];

  stdin.write(`${opts.token}\n`);
  // Before the socket opens, as the desktop does: the hello then carries it.
  send(opts.node);

  const connected = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('the desktop executor did not connect within 60 s')); }, 60_000);
    createInterface({ input: stdout }).on('line', (line) => {
      if (line === 'LOXAIC_EXECUTOR_CONNECTED') {
        clearTimeout(timer);
        resolve();
      } else if (line === 'LOXAIC_EXECUTOR_RUN_MODELS on' || line === 'LOXAIC_EXECUTOR_RUN_MODELS off') {
        const enabled = line.endsWith(' on');
        asked.push(enabled);
        if (opts.apply) send({ available: current.available, enabled });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the desktop executor exited (${String(code)}) before connecting`));
    });
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      // Closing stdin is how the real desktop tells the executor to leave.
      stdin.end();
      const gone = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => { r(false); }, 5_000))]);
      if (!gone) child.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    await connected;
  } catch (err) {
    await stop();
    throw err;
  }
  return { id, asked, setNode: send, stop };
}

function gitConfigEnv(config: Record<string, string>): Record<string, string> {
  const entries = Object.entries(config);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${String(i)}`] = key;
    env[`GIT_CONFIG_VALUE_${String(i)}`] = value;
  });
  return entries.length === 0 ? {} : env;
}
