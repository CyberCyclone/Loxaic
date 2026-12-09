/**
 * A headless install that has joined this run's server: the real
 * `apps/desktop/src/headless.js`, run as a server unit runs it (Electron's
 * binary as Node, `ELECTRON_RUN_AS_NODE=1`), with a data directory of its own.
 * `--join` signs it in; started with no flags it runs the executor and, with
 * "Run models" on, the device node — the desktop's own supervisor code, from
 * the server payload `pnpm --filter @loxaic/desktop build:server` makes.
 *
 * Its models come from the mock backend with no llama.cpp (`MOCK_INFERENCE`,
 * `LLAMA_MODE=off`), so nothing is downloaded.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BASE_URL } from '../../scripts/standup.ts';

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop');
const HEADLESS = path.join(DESKTOP_DIR, 'src/headless.js');
const PAYLOAD = path.join(DESKTOP_DIR, 'resources/server/dist/node.js');

function electronBinary(): string {
  const bin = createRequire(path.join(DESKTOP_DIR, 'package.json'))('electron') as unknown;
  if (typeof bin !== 'string' || !existsSync(bin)) throw new Error('Electron is not installed in apps/desktop (run its install.js)');
  return bin;
}

export interface HeadlessClient {
  dataDir: string;
  /** Everything it has printed, stdout and stderr. */
  lines: string[];
  /** config.json as it stands now. */
  config(): { mode: string; instanceId: string; client?: { hostUrl: string; runModels?: boolean } };
  /** secrets.json's stored session, or null. */
  sessionToken(): string | null;
  /** Start the client (the service's own command line). */
  start(): void;
  /** The pid of the running client, or null. */
  pid(): number | null;
  /** Resolves with the client's exit code. */
  exited(): Promise<number | null>;
  /** Wait for a line containing `text`. */
  waitForLine(text: string, timeoutMs?: number): Promise<void>;
  stop(): Promise<void>;
}

/** HOME is the data directory: the client seeds its default folder at
 * `~/<productName>`, which must not land in the real home of whoever runs the
 * lane. */
function env(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    ELECTRON_RUN_AS_NODE: '1',
    MOCK_INFERENCE: 'true',
    LLAMA_MODE: 'off',
    ...extra,
  };
}

/** Run `headless.js --join` and resolve with its exit code and output. The
 * password goes in on stdin, never argv. */
export async function joinHeadless(dataDir: string, opts: { email: string; password: string; runModels?: boolean; hostUrl?: string }): Promise<{ code: number | null; output: string }> {
  if (!existsSync(PAYLOAD)) throw new Error(`no server payload at ${PAYLOAD}: run pnpm --filter @loxaic/desktop build:server`);
  const args = [HEADLESS, '--data-dir', dataDir, '--join', opts.hostUrl ?? BASE_URL, '--email', opts.email, '--password-stdin'];
  if (opts.runModels === true) args.push('--run-models');
  const child = spawn(electronBinary(), args, { env: env(dataDir), stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
  child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
  child.stdin.end(`${opts.password}\n`);
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  return { code, output };
}

export function headlessClient(opts: { sessionCheckMs?: number } = {}): HeadlessClient {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'loxaic-e2e-headless-'));
  const lines: string[] = [];
  let child: ChildProcess | null = null;
  let exit: Promise<number | null> = Promise.resolve(null);

  const read = (file: string): unknown => JSON.parse(readFileSync(path.join(dataDir, file), 'utf8'));

  const waitForLine = async (text: string, timeoutMs = 60_000): Promise<void> => {
    const end = Date.now() + timeoutMs;
    while (!lines.some((l) => l.includes(text))) {
      if (Date.now() > end) throw new Error(`the headless client never said "${text}". It said:\n${lines.slice(-30).join('\n')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  return {
    dataDir,
    lines,
    config: () => read('config.json') as ReturnType<HeadlessClient['config']>,
    sessionToken: () => {
      try {
        const secrets = read('secrets.json') as { clientSession?: { token?: string } };
        return secrets.clientSession?.token ?? null;
      } catch {
        return null;
      }
    },
    start() {
      const spawned = spawn(electronBinary(), [HEADLESS, '--data-dir', dataDir], {
        env: env(dataDir, opts.sessionCheckMs ? { LOXAIC_CLIENT_SESSION_CHECK_MS: String(opts.sessionCheckMs) } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = spawned;
      for (const stream of [spawned.stdout, spawned.stderr]) {
        createInterface({ input: stream }).on('line', (line) => { lines.push(line); });
      }
      exit = new Promise((resolve) => spawned.once('exit', (code) => { resolve(code); }));
    },
    pid: () => (child?.exitCode === null ? child.pid ?? null : null),
    exited: () => exit,
    waitForLine,
    async stop() {
      const current = child;
      if (current?.exitCode === null) {
        current.kill('SIGTERM');
        const gone = await Promise.race([exit.then(() => true), new Promise<boolean>((r) => setTimeout(() => { r(false); }, 20_000))]);
        if (!gone) current.kill('SIGKILL');
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
