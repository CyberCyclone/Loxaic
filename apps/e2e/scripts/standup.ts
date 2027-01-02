/**
 * Brings up everything a suite needs and gates on the stack actually being
 * ready, rather than on a fixed sleep.
 *
 * Every step is written to be re-entrant: each one first checks whether what
 * it would create already exists (a Postgres already listening, a mock-mode
 * server already healthy, an already-built web export) and reuses it. That
 * matters because these suites are run repeatedly on a dev machine that may
 * already have `pnpm dev` or a sibling checkout's containers up, and starting
 * a second Postgres on 5432 just fails on a port collision.
 *
 * The readiness gate is `GET /health` reporting `database: "ok"` and
 * `inference: "mock"` (or `"ok"` under E2E_REAL_MODEL — see below). That
 * single check proves more than it looks: /health runs a real query (so the
 * DB is up AND migrated), and the inference field is a genuine connectivity
 * check against whichever endpoint the server booted with — mock or real —
 * which is fixed at module load, so a server can never be talked into the
 * other mode later.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockGithub } from './mock-github.ts';
import { startMockProvider } from './mock-provider.ts';
import { startMockRegistry } from './mock-registry.ts';
import { startMockHf, type MockHf } from './mock-hf.ts';
import { startMockLlamaReleases, type MockLlamaReleases } from './mock-llama-releases.ts';
import { startGitServer, type GitServer } from './git-server.ts';
import { longHistoryScenario, todoIgnoredScenario } from './long-history.ts';
import { startMockWeb, webFetchScenarios } from './mock-web.ts';
import { homedir } from 'node:os';
import { SevereServiceError } from 'webdriverio';

const E2E_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(E2E_DIR, '../..');
const RUN_DIR = path.join(E2E_DIR, 'artifacts', '.run');
const PID_FILE = path.join(RUN_DIR, 'server.pid');

export const PORT = Number(process.env.E2E_PORT ?? 4000);
export const BASE_URL = process.env.E2E_BASE_URL ?? `http://localhost:${String(PORT)}`;
/**
 * Self-contained mode: the app under test (the packaged Electron build) brings
 * up its own embedded Postgres + server, so this harness stands up nothing and
 * tears down nothing — the app owns its stack's lifecycle.
 */
export const SELF_CONTAINED = process.env.E2E_SELF_CONTAINED === '1';
/**
 * Running inside a Loxaic sandbox (the dev image, #320): there is no
 * container engine to run sandboxes in, and none is needed — the test
 * container is the isolation already. The server under test runs its agents'
 * commands in host mode, Postgres is the sandbox's own (`loxaic-test pg`),
 * and the mock registry, which needs Docker, is not started. Specs about the
 * engine itself skip (`requiresContainerEngine` in helpers/app.ts).
 */
export const SANDBOX_HOST_MODE = process.env.E2E_SANDBOX_MODE === 'host';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/loxaic';
/**
 * Sandbox specs need an admin session, and "first user ever" is unreliable
 * against a DB stand-up reuses across runs — so one account is granted admin
 * via ADMIN_EMAILS on the server this file spawns.
 *
 * Generated fresh per run rather than hardcoded. `DATABASE_URL` defaults to
 * the same database `pnpm dev` uses, `ensurePostgres()` deliberately reuses
 * an already-running one, and nothing deletes the row afterwards — so a
 * fixed address and a committed password would leave every developer's dev
 * database holding a guessable *admin* account, on a project whose whole
 * premise is being reachable remotely. Random credentials make a leftover
 * row inert instead.
 *
 * Written to a file rather than kept in memory because the processes that
 * need it are not the same one: wdio workers are forked separately, and the
 * documented `standup` + `E2E_NO_STANDUP=1` workflow runs stand-up in a
 * different process entirely. See helpers/auth.ts's adminCreds().
 */
export const ADMIN_FILE = path.join(RUN_DIR, 'admin.json');
const SANDBOX_HOST_ROOT = path.join(RUN_DIR, 'sandboxes');
/**
 * Where uploaded attachments land. Kept under the run directory rather than
 * apps/server's default ./uploads so a suite run never leaves image files in
 * the working tree, and so teardown can drop them wholesale.
 */
const UPLOADS_DIR = path.join(RUN_DIR, 'uploads');
/**
 * Real-model mode: drives the agent with an actual inference endpoint
 * instead of the mock, so it has to genuinely read instructions and write
 * working code — see the "Real-model task suite" section of the README.
 * Never inferred automatically; always opt-in, like SELF_CONTAINED.
 */
export const REAL_MODEL = process.env.E2E_REAL_MODEL === '1';
const INFERENCE_URL = process.env.E2E_INFERENCE_URL;
const SEED_DIR = path.resolve(E2E_DIR, 'fixtures/seeded-app');

function writeAdminCreds(): { email: string; password: string } {
  const suffix = randomBytes(9).toString('hex');
  const creds = {
    email: `e2e-admin-${suffix}@loxaic.test`,
    password: `Pw-${randomBytes(18).toString('base64url')}`,
  };
  mkdirSync(RUN_DIR, { recursive: true });
  writeFileSync(ADMIN_FILE, JSON.stringify(creds), 'utf8');
  return creds;
}

/** Kept so onComplete can stop exactly the server onPrepare started. */
let spawnedServer: ChildProcess | null = null;
/** Stop function for the in-process mock GitHub API server, or null when this
 * run didn't start the spawned server (and so never started this either). */
let stopMockGithub: (() => Promise<void>) | null = null;
let stopMockProvider: (() => Promise<void>) | null = null;
let stopMockHf: (() => Promise<void>) | null = null;
let stopMockWeb: (() => Promise<void>) | null = null;
let stopMockLlamaReleases: (() => Promise<void>) | null = null;
/**
 * `standup()` runs in WebdriverIO's launcher process (the `onPrepare` hook);
 * a spec file runs in a separate worker process it forks — a different
 * Node process with its own module cache. So `mockGithubUrl`'s port (chosen
 * at random each run) cannot be read back as a plain exported variable the
 * way `BASE_URL` can (that one is recomputed identically from `E2E_PORT` in
 * every process). It goes through a file instead, the same way `ADMIN_FILE`
 * carries the per-run admin credentials across the same boundary.
 */
const MOCK_GITHUB_FILE = path.join(RUN_DIR, 'mock-github.json');

/** Reads the mock GitHub API server's URL back, from whichever process asks —
 * a spec's own worker process, not the one that started it. */
export function mockGithubUrl(): string {
  if (!existsSync(MOCK_GITHUB_FILE)) {
    throw new Error(`[e2e] no mock GitHub server recorded at ${MOCK_GITHUB_FILE} — was standup() run?`);
  }
  const { url } = JSON.parse(readFileSync(MOCK_GITHUB_FILE, 'utf8')) as { url: string };
  return url;
}

/** The stand-in for an external LLM provider, handed across processes the same
 * way as the mock GitHub API (see `mockGithubUrl`). Unlike that one its URL
 * never reaches the server's environment — a provider is a database row an
 * admin creates, so the spec is what puts this address into one. */
const MOCK_PROVIDER_FILE = path.join(RUN_DIR, 'mock-provider.json');

/** The mock provider's API base, from whichever process asks. */
export function mockProviderApiBase(): string {
  if (!existsSync(MOCK_PROVIDER_FILE)) {
    throw new Error(`[e2e] no mock provider recorded at ${MOCK_PROVIDER_FILE} — was standup() run?`);
  }
  const { apiBase } = JSON.parse(readFileSync(MOCK_PROVIDER_FILE, 'utf8')) as { apiBase: string };
  return apiBase;
}

/** The private registry the custom-image specs pull from (#253), handed
 * across processes the same way as the mock GitHub API. */
const MOCK_REGISTRY_FILE = path.join(RUN_DIR, 'mock-registry.json');
let stopMockRegistry: (() => Promise<void>) | null = null;

/** The mock registry's host and the two images pushed to it. */
export function mockRegistry(): { host: string; marker: string; noSetsid: string } {
  if (!existsSync(MOCK_REGISTRY_FILE)) {
    throw new Error(`[e2e] no mock registry recorded at ${MOCK_REGISTRY_FILE} — was standup() run?`);
  }
  return JSON.parse(readFileSync(MOCK_REGISTRY_FILE, 'utf8')) as { host: string; marker: string; noSetsid: string };
}

/** The stand-in for the HuggingFace Hub, handed across processes the same way
 * (see `mockGithubUrl`). Unlike the provider mock its URL *does* reach the
 * server — as `HF_ENDPOINT` — and the file also carries this run's repo names,
 * which are suffixed per run because downloaded models are rows in a shared
 * database. */
const MOCK_HF_FILE = path.join(RUN_DIR, 'mock-hf.json');

export function mockHf(): Pick<MockHf, 'url' | 'repos' | 'quants' | 'mtpHeads'> {
  if (!existsSync(MOCK_HF_FILE)) {
    throw new Error(`[e2e] no mock HuggingFace recorded at ${MOCK_HF_FILE} — was standup() run?`);
  }
  return JSON.parse(readFileSync(MOCK_HF_FILE, 'utf8')) as Pick<MockHf, 'url' | 'repos' | 'quants' | 'mtpHeads'>;
}

const MOCK_LLAMA_RELEASES_FILE = path.join(RUN_DIR, 'mock-llama-releases.json');

/** The mock llama.cpp releases this run's server lists and downloads from. */
export function mockLlamaReleases(): Pick<MockLlamaReleases, 'tags' | 'fork' | 'controlUrl'> {
  if (!existsSync(MOCK_LLAMA_RELEASES_FILE)) {
    throw new Error(`[e2e] no mock llama.cpp releases recorded at ${MOCK_LLAMA_RELEASES_FILE} — was standup() run?`);
  }
  return JSON.parse(readFileSync(MOCK_LLAMA_RELEASES_FILE, 'utf8')) as Pick<MockLlamaReleases, 'tags' | 'fork' | 'controlUrl'>;
}

/** Where the server under test keeps its llama.cpp runtime and models, so a
 * spec can read the preset file it wrote. */
export const LLAMA_DIR = path.join(RUN_DIR, 'llama');
/** What the fake hardware is: `gpu` or `none`, read afresh at every detection.
 * A spec rewrites it and presses Restart to show a machine without a GPU from
 * a server that was started with one. */
export const FAKE_HARDWARE_FILE = path.join(RUN_DIR, 'fake-hardware');
/** `skip` (the fake fit tool is a Node script, which the sandbox's one
 * allowed executable cannot start) or `none` (a machine with no sandbox, so
 * quants nobody downloaded wait for Measure); a spec may rewrite it. */
export const FIT_SANDBOX_FILE = path.join(RUN_DIR, 'fit-sandbox');
/** One JSON line per model the fake router loads (with the preset section it
 * loaded it with — how a spec proves an admin's settings reached the model) or
 * unloads (how a spec proves a model was unloaded to make room). */
export const FAKE_ROUTER_LOG = path.join(RUN_DIR, 'fake-router-loads.jsonl');
/** Stands in for `/sys/module/amdgpu/parameters`. Empty, as on a machine
 * without amdgpu, until a spec writes `lockup_timeout` into it and presses
 * Restart (device-lost.spec.ts). */
export const FAKE_AMDGPU_DIR = path.join(RUN_DIR, 'amdgpu');
/** While this file exists, the fake router's unloads do not take, as a child
 * holding a lost GPU may not exit (device-lost.spec.ts). */
export const FAKE_UNLOAD_STUCK_FILE = path.join(RUN_DIR, 'unload-stuck');
/** While this file exists, the fake router's loads stay `loading`: a load that
 * never finishes by itself, for ending one (host-model-state.spec.ts). */
export const FAKE_LOAD_HOLD_FILE = path.join(RUN_DIR, 'load-hold');
/** While it exists, the free disk the server sees for saved prompt caches, in
 * bytes (apps/server/src/llama/slot-store.ts): "1" makes every save too big. */
export const SLOT_FREE_FILE = path.join(RUN_DIR, 'slot-free-bytes');
/** What the fake router's loaded models hold of its GPU, for its device
 * listing (a separate process) to report as used. */
const FAKE_VRAM_STATE = path.join(RUN_DIR, 'fake-vram.json');

/** A streamable-HTTP MCP server for specs to add as a user's own server,
 * handed across processes the same way as the mock GitHub API (see
 * `mockGithubUrl`). It refuses every bearer but `MOCK_MCP_HTTP_TOKEN`. */
const MOCK_MCP_HTTP_FILE = path.join(RUN_DIR, 'mock-mcp-http.json');
export const MOCK_MCP_HTTP_TOKEN = 'e2e-mcp-http-token';

/** The mock HTTP MCP server's `/mcp` URL, from whichever process asks. */
export function mockMcpHttpUrl(): string {
  if (!existsSync(MOCK_MCP_HTTP_FILE)) {
    throw new Error(`[e2e] no mock HTTP MCP server recorded at ${MOCK_MCP_HTTP_FILE} — was standup() run?`);
  }
  const { url } = JSON.parse(readFileSync(MOCK_MCP_HTTP_FILE, 'utf8')) as { url: string };
  return url;
}

/** The mock HTTP MCP server runs as its own process from apps/server's tree,
 * because apps/e2e has no MCP SDK of its own. Started with the spawned server,
 * stopped with it. */
let mockMcpHttp: ChildProcess | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => { resolve(port); });
    });
  });
}

/**
 * Where the harness's git server keeps its bare repositories
 * (`e2e/<name>.git` under it — see git-server.ts's `bareRepoDir`). Unlike the
 * mock GitHub port, this needs no file: it is a fixed path under this run's
 * own artifacts directory, computable identically in any process without
 * having to ask the one that created it.
 */
export const GIT_SERVER_DIR = path.join(RUN_DIR, 'git');
/** The harness's git server, for specs that clone a workspace. Started with
 * the spawned server, stopped with it. */
/** Internal to this module — a spec runs in a different process (see
 * `mockGithubUrl`'s doc comment above) and must use `GIT_SERVER_DIR` instead,
 * which needs no cross-process handoff because it is a fixed, computable path. */
let gitServer: GitServer | null = null;
const FIXTURES_DIR = path.join(E2E_DIR, 'fixtures');
/** The mock scenario engine's fixture — see mock-scenarios.ts. Passed
 * unconditionally: it is inert under real-model mode (only mockStream reads
 * it), and every mock-lane spec that drives a multi-step scenario needs it
 * wired, not just the ones that happen to be running today. */
const SCENARIOS_FIXTURE = path.join(FIXTURES_DIR, 'scenarios.json');
/** What the server is actually given: the fixture plus the scenarios that are
 * generated rather than written out (see long-history.ts). */
const SCENARIOS_FILE = path.join(RUN_DIR, 'scenarios.json');

function writeScenarios(extra: unknown[] = []): string {
  const fixture = JSON.parse(readFileSync(SCENARIOS_FIXTURE, 'utf8')) as unknown[];
  mkdirSync(RUN_DIR, { recursive: true });
  writeFileSync(SCENARIOS_FILE, JSON.stringify([...fixture, longHistoryScenario(), todoIgnoredScenario(), ...extra]), 'utf8');
  return SCENARIOS_FILE;
}

/** The fixture website web_fetch's browser fallback reads (mock-web.ts). */
const MOCK_WEB_FILE = path.join(RUN_DIR, 'mock-web.json');

export function mockWeb(): { url: string } {
  if (!existsSync(MOCK_WEB_FILE)) {
    throw new Error(`[e2e] no mock website recorded at ${MOCK_WEB_FILE} — was standup() run?`);
  }
  return JSON.parse(readFileSync(MOCK_WEB_FILE, 'utf8')) as { url: string };
}

/** Where the server keeps the Chromium it downloads for the browser
 * fallback: outside the run directory and the checkout, so it is downloaded
 * once per machine rather than once per run or per worktree. */
const E2E_BROWSER_DIR = path.join(homedir(), '.cache', 'loxaic-e2e', 'browsers');

interface Health {
  status: string;
  services: { database: string; inference: string };
}

function log(msg: string): void {
  process.stdout.write(`[e2e:standup] ${msg}\n`);
}

function tcpOpen(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => { done(true); });
    socket.once('timeout', () => { done(false); });
    socket.once('error', () => { done(false); });
  });
}

async function fetchHealth(): Promise<Health | null> {
  try {
    const res = await fetch(`${BASE_URL}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    return (await res.json()) as Health;
  } catch {
    return null;
  }
}

async function waitUntil(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) {
      throw new Error(`[e2e:standup] timed out after ${String(timeoutMs)}ms waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Runs a TypeScript file of apps/server under tsx. On Windows, .bin/tsx is a
 * shell script node cannot spawn, so node loads tsx itself: one process, which
 * the pid-file teardown can still stop.
 */
function tsxCommand(script: string): [string, string[]] {
  if (process.platform === 'win32') return [process.execPath, ['--import', 'tsx', script]];
  return [path.join(REPO_ROOT, 'apps/server/node_modules/.bin/tsx'), [script]];
}

function run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: 'inherit',
      env: { ...process.env, ...env },
      // Windows can only start pnpm.cmd through a shell.
      shell: process.platform === 'win32',
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${String(code)}`));
    });
  });
}

/** Parses host/port out of DATABASE_URL so the reuse probe matches the URL the server will use. */
function dbHostPort(): { host: string; port: number } {
  try {
    const u = new URL(DATABASE_URL);
    return { host: u.hostname, port: Number(u.port || 5432) };
  } catch {
    return { host: 'localhost', port: 5432 };
  }
}

async function ensurePostgres(): Promise<void> {
  const { host, port } = dbHostPort();
  if (await tcpOpen(host, port)) {
    log(`postgres already listening on ${host}:${String(port)} — reusing it`);
    return;
  }
  if (SANDBOX_HOST_MODE) {
    throw new Error(
      `[e2e:standup] Postgres isn't answering at ${host}:${String(port)}. Inside a sandbox there is no Docker ` +
        'to start one: run `loxaic-test pg` first.',
    );
  }
  log('starting postgres (docker compose up -d db)');
  await run('docker', ['compose', 'up', '-d', 'db'], REPO_ROOT);
  await waitUntil('postgres to accept connections', () => tcpOpen(host, port), 60_000);
  log('postgres is up');
}

async function ensureMigrations(): Promise<void> {
  // Run explicitly rather than leaning on the server's boot-time migration:
  // that one resolves its migrations folder relative to cwd and swallows
  // failures with a log line, so a mis-migrated DB would surface much later
  // as a confusing request-time error instead of failing stand-up here.
  log('applying migrations');
  await run('pnpm', ['--filter', '@loxaic/db', 'db:migrate'], REPO_ROOT, { DATABASE_URL });
}

async function ensureWebExport(): Promise<void> {
  const indexHtml = path.join(REPO_ROOT, 'apps/mobile/dist/index.html');
  if (existsSync(indexHtml) && process.env.E2E_FRESH_WEB !== '1') {
    log('web export present — reusing it (set E2E_FRESH_WEB=1 to rebuild)');
    return;
  }
  // Must happen before the server starts: static serving is only registered
  // at boot, and only if dist/index.html already exists.
  log('building web export (this takes a minute)');
  await run('pnpm', ['--filter', '@loxaic/mobile', 'export:web'], REPO_ROOT);
}

async function ensureServer(): Promise<void> {
  if (REAL_MODEL && !INFERENCE_URL) {
    throw new Error(
      '[e2e:standup] E2E_REAL_MODEL=1 needs E2E_INFERENCE_URL — an OpenAI-compatible endpoint ' +
        '(LM Studio, llama.cpp --jinja, OpenRouter, …). See the README\'s "Real-model task suite".',
    );
  }
  // /health's inference field reports the built-in provider: "mock" under
  // MOCK_INFERENCE, otherwise whether the local llama.cpp runtime is running.
  // The real-model lane reaches its model through E2E_INFERENCE_URL, which the
  // server converts into an added provider at boot — so the built-in runtime
  // is not what it depends on, and the gate there is the database alone.
  const expectedInference = REAL_MODEL ? null : 'mock';

  const existing = await fetchHealth();
  if (existing) {
    // Neither lane's wiring is observable from /health: GITHUB_API_URL,
    // MOCK_SCENARIOS_FILE, SANDBOX_ALLOW_NETWORK, and SANDBOX_EXTRA_HOSTS all
    // decide whether a spec's workspace/scenario/network actually works, and a
    // health check that only
    // sees `inference: "mock"` or `"ok"` cannot tell this harness's own server
    // apart from `pnpm dev`, a previous run's leftover, or a server standing
    // up a *different* set of fixtures. Reusing blind turns a harness
    // misconfiguration into a failure that reads as a real bug (an agent
    // silently missing network, a scenario nobody wrote). So this always
    // insists on a server it started itself — E2E_NO_STANDUP=1 is the
    // documented way to point a run at one on purpose.
    throw new Error(
      `[e2e:standup] a server is already listening at ${BASE_URL}, and this harness always starts ` +
        'its own rather than trust a health check to prove someone else\'s server is wired the way ' +
        'this run needs (GitHub API URL, mock scenarios, sandbox network). Stop it, use a ' +
        'different E2E_PORT / E2E_BASE_URL, or set E2E_NO_STANDUP=1 if that server is intentionally yours.',
    );
  }

  log(`starting server on port ${String(PORT)} with ${REAL_MODEL ? `INFERENCE_BASE_URL=${String(INFERENCE_URL)}` : 'MOCK_INFERENCE=true'}`);
  mkdirSync(SANDBOX_HOST_ROOT, { recursive: true });
  rmSync(FAKE_AMDGPU_DIR, { recursive: true, force: true });
  mkdirSync(FAKE_AMDGPU_DIR, { recursive: true });
  rmSync(FAKE_UNLOAD_STUCK_FILE, { force: true });
  rmSync(FAKE_LOAD_HOLD_FILE, { force: true });
  rmSync(SLOT_FREE_FILE, { force: true });
  mkdirSync(UPLOADS_DIR, { recursive: true });
  const { email: adminEmail } = writeAdminCreds();
  // The git server first, because the mock GitHub API hands out its URLs as
  // each repo's clone_url.
  const fixtureRepos: Record<string, string> = {
    'bugfix-app': path.join(FIXTURES_DIR, 'bugfix-app'),
    'other-repo': path.join(FIXTURES_DIR, 'bugfix-app'),
    'seeded-app': SEED_DIR,
    'instructions-app': path.join(FIXTURES_DIR, 'instructions-app'),
    'imports-app': path.join(FIXTURES_DIR, 'imports-app'),
    'gh-app': path.join(FIXTURES_DIR, 'bugfix-app'),
    'skills-app': path.join(FIXTURES_DIR, 'skills-app'),
  };
  gitServer = await startGitServer({ dir: GIT_SERVER_DIR, fixtures: fixtureRepos });
  const mockGithub = await startMockGithub({
    cloneUrlFor: gitServer.cloneUrlFor,
    fixtureDirFor: (name) => fixtureRepos[name],
  });
  stopMockGithub = mockGithub.stop;
  writeFileSync(MOCK_GITHUB_FILE, JSON.stringify({ url: mockGithub.url }), 'utf8');

  const web = await startMockWeb();
  stopMockWeb = web.stop;
  mkdirSync(RUN_DIR, { recursive: true });
  writeFileSync(MOCK_WEB_FILE, JSON.stringify({ url: web.url }), 'utf8');

  const hf = await startMockHf();
  stopMockHf = hf.stop;
  writeFileSync(MOCK_HF_FILE, JSON.stringify({ url: hf.url, repos: hf.repos, quants: hf.quants, mtpHeads: hf.mtpHeads }), 'utf8');
  const llamaReleases = await startMockLlamaReleases();
  stopMockLlamaReleases = llamaReleases.stop;
  writeFileSync(MOCK_LLAMA_RELEASES_FILE, JSON.stringify({ tags: llamaReleases.tags, fork: llamaReleases.fork, controlUrl: llamaReleases.controlUrl }), 'utf8');
  rmSync(LLAMA_DIR, { recursive: true, force: true });
  writeFileSync(FAKE_HARDWARE_FILE, 'gpu', 'utf8');
  writeFileSync(FIT_SANDBOX_FILE, 'skip', 'utf8');
  rmSync(FAKE_ROUTER_LOG, { force: true });
  rmSync(FAKE_VRAM_STATE, { force: true });

  const mockProvider = await startMockProvider();
  stopMockProvider = mockProvider.stop;
  writeFileSync(MOCK_PROVIDER_FILE, JSON.stringify({ apiBase: mockProvider.apiBase }), 'utf8');
  if (SANDBOX_HOST_MODE) {
    log('no container engine in host mode: the mock registry is not started, and the custom-image specs skip');
  } else {
    log('starting the mock container registry and pushing its test images');
    const registry = await startMockRegistry();
    stopMockRegistry = registry.stop;
    writeFileSync(MOCK_REGISTRY_FILE, JSON.stringify({ host: registry.host, marker: registry.marker, noSetsid: registry.noSetsid }), 'utf8');
  }
  const mcpPort = await freePort();
  mockMcpHttp = spawn(...tsxCommand('test-fixtures/mock-mcp-http-server.ts'), {
    cwd: path.join(REPO_ROOT, 'apps/server'),
    stdio: 'ignore',
    detached: false,
    env: { ...process.env, MOCK_MCP_HTTP_PORT: String(mcpPort), MOCK_MCP_HTTP_TOKEN },
  });
  await waitUntil('the mock HTTP MCP server to listen', () => tcpOpen('127.0.0.1', mcpPort), 60_000);
  mkdirSync(RUN_DIR, { recursive: true });
  writeFileSync(MOCK_MCP_HTTP_FILE, JSON.stringify({ url: `http://127.0.0.1:${String(mcpPort)}/mcp` }), 'utf8');
  // tsx itself, not `npx tsx`: teardown stops the server by signalling this
  // pid, and inside a Loxaic sandbox (#320) npx exits on SIGTERM without
  // passing it on, which left the server holding the port for the next run.
  // Truncated per run: one run's server errors must not mix into the next
  // run's diagnosis. The parent's descriptor is closed after spawn hands it on.
  const serverLog = openSync(path.join(RUN_DIR, 'server.log'), 'w');
  const child = spawn(...tsxCommand('src/index.ts'), {
    cwd: path.join(REPO_ROOT, 'apps/server'),
    // Appended to a file, not ignored: a run whose spec fails on a server-side
    // error (a router that never answers, a 500) is otherwise diagnosed blind.
    stdio: ['ignore', serverLog, serverLog],
    detached: false,
    env: {
      ...process.env,
      // Explicit even/especially in the false branch: a MOCK_INFERENCE=true
      // left over in the calling shell must not silently defeat the real
      // connectivity check /health performs when REAL_MODEL is set.
      MOCK_INFERENCE: REAL_MODEL ? '' : 'true',
      ...(REAL_MODEL
        ? {
            INFERENCE_BASE_URL: INFERENCE_URL,
            // The real-model suite's whole point is an agent that installs
            // dependencies, which needs the network sandboxes lack by default.
            SANDBOX_ALLOW_NETWORK: '1',
          }
        : {}),
      PORT: String(PORT),
      DATABASE_URL,
      BETTER_AUTH_SECRET:
        process.env.BETTER_AUTH_SECRET ?? 'e2e-only-secret-not-for-production-0123456789',
      // Sandbox specs sign in as this email to get the admin role (see
      // provisionAdmin()) and switch mode live through the settings API —
      // host mode then needs somewhere disposable to write, hence the root.
      ADMIN_EMAILS: adminEmail,
      SANDBOX_HOST_ROOT,
      UPLOADS_DIR,
      GITHUB_API_URL: mockGithub.url,
      // github.com, for git: the harness's smart-HTTP server. Only the
      // server's egress proxy reaches it; sandboxes reach the proxy.
      GITHUB_WEB_URL: gitServer.webUrl,
      // The egress proxy's CA for this run, kept out of the checkout.
      EGRESS_CA_DIR: path.join(RUN_DIR, 'egress-ca'),
      MOCK_SCENARIOS_FILE: writeScenarios(webFetchScenarios(web.url)),
      // Network stays off by default — a spec that clones turns it on through
      // the admin API and resets it after, like every other sandbox setting.
      // The idle-stop reaper's real tick is five minutes.
      // sandbox-lifecycle.spec.ts has to watch it actually pause a workspace,
      // and reaching past the timer to stop a container by hand would assert
      // nothing about the timer that is the subject. Two seconds costs one
      // cheap query per tick and lets the spec observe the production path.
      SANDBOX_REAP_INTERVAL_MS: '2000',
      // Local models without a GPU or a real llama.cpp: the runtime is a fake
      // router speaking llama-server's router API, on fake hardware with one
      // 24 GB GPU, and HuggingFace is the mock above. All three seams are
      // test-only and inert without one another (see apps/server/src/llama).
      LLAMA_MODE: 'managed',
      LLAMA_DIR,
      LOXAIC_LLAMA_SERVER_BIN: path.join(REPO_ROOT, 'apps/server/test-fixtures/fake-llama-server.mjs'),
      // The mock releases serve their archives from loopback over plain http.
      LOXAIC_TEST_HTTP_BUILDS: '1',
      LOXAIC_FAKE_HARDWARE: FAKE_HARDWARE_FILE,
      LOXAIC_TEST_FIT_SANDBOX: FIT_SANDBOX_FILE,
      LOXAIC_FAKE_ROUTER_LOG: FAKE_ROUTER_LOG,
      LOXAIC_AMDGPU_PARAMS_DIR: FAKE_AMDGPU_DIR,
      LOXAIC_FAKE_UNLOAD_STUCK: FAKE_UNLOAD_STUCK_FILE,
      LOXAIC_FAKE_LOAD_HOLD: FAKE_LOAD_HOLD_FILE,
      LOXAIC_SLOT_FREE_FILE: SLOT_FREE_FILE,
      // A stuck unload is given up on after three seconds, not thirty.
      LLAMA_DISCARD_WAIT_MS: '3000',
      LOXAIC_FAKE_DEVICES: 'FAKE0: E2E Fake GPU (24576 MiB, 24000 MiB free)',
      // Each loaded model holds almost the whole fake GPU, so two never fit
      // together: loading a second has to unload the first, or be refused
      // when the first is pinned (apps/server/src/llama/room.ts).
      // A load that takes a moment, as a real one does, so a context-stage
      // switch can be watched reloading (context-stages.spec.ts).
      LOXAIC_FAKE_LOAD_MS: '4000',
      // A device node (#371) missing two pings is dropped: every 2 s here
      // rather than 15, so a frozen node fails its reply within seconds
      // (device-models.spec.ts).
      NODE_PING_MS: '2000',
      // A run told to answer may think this much before it has written a word
      // (24,000 characters in production, apps/server/src/streams/runs/
      // progress-review.ts). Small, so progress-review.spec.ts sees a run that
      // never answers ended in a second, and so the note that carries its
      // thinking on fits the mock model's 4K window. Only the mock's "think it
      // over" prompt thinks at all.
      ANSWER_THINKING_CHARS: '2000',
      // One reply of a sub-agent or a routine may write this much (400,000 in
      // production, same file). Only the mock's "go round in your answer"
      // writes as much here, in eight seconds.
      UNATTENDED_REPLY_CHARS: '40000',
      // A saved KV cache read back over three seconds, so the "Loading cached
      // context" pill can be watched (prompt-cache.spec.ts).
      LOXAIC_FAKE_RESTORE_MS: '3000',
      // The wait between one person's context switches (30 s in production,
      // see llama/context-stage-switch.ts) would turn every spec that moves a
      // model's stage twice as the same user into a refusal. The cooldown has
      // its own server tests; here switches are made back to back on purpose.
      CONTEXT_STAGE_COOLDOWN_MS: '0',
      LOXAIC_FAKE_MODEL_MIB: '23500',
      LOXAIC_FAKE_VRAM_STATE: FAKE_VRAM_STATE,
      HF_ENDPOINT: hf.url,
      // web_fetch's browser fallback (#281): the fixture site is on loopback,
      // which the address guard refuses; this lets exactly it through, and the
      // server honours it only with the mock backend. Browsing itself stays
      // off: specs switch it through the admin API (never env-pin a setting a
      // spec toggles).
      LOXAIC_E2E_FETCH_ALLOW: web.hostPort,
      BROWSER_DIR: E2E_BROWSER_DIR,
      // Choosing a llama.cpp version (runtime-version.spec.ts): GitHub's
      // release list and its downloads are the mock above. The fake binary
      // stands in for the bundled build only, so a version chosen in the
      // picker is really downloaded and run.
      LLAMA_RELEASES_API_URL: llamaReleases.apiUrl,
      // The spec publishes a release while the picker is open.
      LLAMA_RELEASES_FRESH_MS: '0',
      LLAMA_RELEASES_URL: llamaReleases.downloadUrl,
      ...(SANDBOX_HOST_MODE
        ? {
            // Pinned, so a spec cannot switch it to a container engine that
            // is not there; resetSandboxSettings leaves it alone.
            SANDBOX_MODE: 'host',
            // There is no Docker bridge to listen on; host-mode sandboxes
            // reach the proxy on loopback.
            EGRESS_PROXY_BIND: '127.0.0.1',
            // Chromium's own sandbox needs user namespaces a Loxaic sandbox
            // does not grant; the container around this run is the boundary
            // (apps/server/src/browser/AGENTS.md allows exactly this case).
            BROWSER_NO_SANDBOX: '1',
          }
        : {}),
    },
  });
  // The child holds its own copy of the descriptor; the parent's is done.
  closeSync(serverLog);
  spawnedServer = child;
  mkdirSync(RUN_DIR, { recursive: true });
  writeFileSync(PID_FILE, String(child.pid ?? ''), 'utf8');

  await waitUntil(
    `${BASE_URL}/health to report database=ok inference=${expectedInference ?? 'any'}`,
    async () => {
      const h = await fetchHealth();
      return h?.services.database === 'ok' && (expectedInference === null || h.services.inference === expectedInference);
    },
    120_000,
  );
  log('server is healthy');
}

/**
 * E2E_SANDBOX_MODE=host is this process's belief; a server this harness did
 * not start has to share it, or specs skip what it could run and settings
 * resets leave its mode alone.
 */
async function assertServerInHostMode(): Promise<void> {
  const res = await fetch(`${BASE_URL}/v1/config`).catch(() => null);
  const mode = res?.ok ? ((await res.json()) as { sandbox?: { mode?: string } }).sandbox?.mode : undefined;
  if (mode !== 'host') {
    throw new Error(
      `E2E_SANDBOX_MODE=host, but the server at ${BASE_URL} runs sandboxes in mode "${mode ?? 'unknown'}". ` +
        'Start it with SANDBOX_MODE=host, or leave E2E_SANDBOX_MODE unset.',
    );
  }
}

export async function standup(): Promise<{ baseUrl: string }> {
  if (process.env.E2E_NO_STANDUP === '1') {
    log(`E2E_NO_STANDUP=1 — assuming a stack is already serving ${BASE_URL}`);
    if (SANDBOX_HOST_MODE) await assertServerInHostMode();
    return { baseUrl: BASE_URL };
  }
  if (SELF_CONTAINED && SANDBOX_HOST_MODE) {
    throw new Error('E2E_SANDBOX_MODE=host pins the server this harness starts; E2E_SELF_CONTAINED=1 starts none.');
  }
  if (SELF_CONTAINED) {
    log(`E2E_SELF_CONTAINED=1 — the packaged app brings its own stack at ${BASE_URL}`);
    return { baseUrl: BASE_URL };
  }
  await ensurePostgres();
  await ensureMigrations();
  await ensureWebExport();
  await ensureServer();
  return { baseUrl: BASE_URL };
}

export async function teardown(): Promise<void> {
  // Nothing was stood up, and a stale PID file from an earlier external-server
  // run must not get a kill signal it doesn't own.
  if (SELF_CONTAINED) return;
  const stop = (pid: number): void => {
    try {
      process.kill(pid);
      log(`stopped server (pid ${String(pid)})`);
    } catch {
      // Already gone — nothing to clean up.
    }
  };

  // Only a run that started a server owns that server's state. Everything
  // below is gated on that for the same reason the kill above is: the host
  // sandbox root is a fixed per-checkout path, so a run that merely *reused*
  // someone else's server would otherwise delete the working directory out
  // from under a live host-mode sandbox that server is still serving.
  const owned = spawnedServer?.pid !== undefined;
  if (spawnedServer?.pid !== undefined) {
    stop(spawnedServer.pid);
    spawnedServer = null;
  } else if (existsSync(PID_FILE)) {
    const pid = Number(readFileSync(PID_FILE, 'utf8').trim());
    if (Number.isFinite(pid) && pid > 0) stop(pid);
  }
  rmSync(PID_FILE, { force: true });
  if (owned) {
    rmSync(SANDBOX_HOST_ROOT, { recursive: true, force: true });
    rmSync(UPLOADS_DIR, { recursive: true, force: true });
    rmSync(ADMIN_FILE, { force: true });
  }
  if (stopMockGithub) {
    await stopMockGithub();
    stopMockGithub = null;
  }
  rmSync(MOCK_GITHUB_FILE, { force: true });
  if (stopMockProvider) {
    await stopMockProvider();
    stopMockProvider = null;
  }
  rmSync(MOCK_PROVIDER_FILE, { force: true });
  if (stopMockRegistry) {
    await stopMockRegistry();
    stopMockRegistry = null;
  }
  rmSync(MOCK_REGISTRY_FILE, { force: true });
  if (stopMockWeb) {
    await stopMockWeb();
    stopMockWeb = null;
  }
  rmSync(MOCK_WEB_FILE, { force: true });
  if (stopMockHf) {
    await stopMockHf();
    stopMockHf = null;
  }
  rmSync(MOCK_HF_FILE, { force: true });
  if (stopMockLlamaReleases) {
    await stopMockLlamaReleases();
    stopMockLlamaReleases = null;
  }
  rmSync(MOCK_LLAMA_RELEASES_FILE, { force: true });
  if (mockMcpHttp?.pid !== undefined) {
    try {
      mockMcpHttp.kill();
    } catch {
      // Already gone.
    }
    mockMcpHttp = null;
  }
  rmSync(MOCK_MCP_HTTP_FILE, { force: true });
  if (gitServer) {
    await gitServer.stop();
    gitServer = null;
    if (owned) rmSync(GIT_SERVER_DIR, { recursive: true, force: true });
  }
  // Postgres is deliberately left running: it is slow to start, holds no
  // per-run state worth clearing, and is very often not ours to stop.
  await Promise.resolve();
}

/**
 * An `onPrepare` hook whose failure ends the run. WebdriverIO logs an ordinary
 * error from the hook and starts every spec anyway, with nothing to run them
 * against; only a SevereServiceError stops it, and `onComplete` still runs.
 */
export function stopRunOnFailure(prepare: () => Promise<unknown>): () => Promise<void> {
  return async function onPrepare() {
    try {
      await prepare();
    } catch (err) {
      throw new SevereServiceError(`[e2e] stand-up failed, so no spec was run: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  };
}

// Also usable standalone: `pnpm --filter @loxaic/e2e standup`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  standup().then(
    (r) => { log(`ready at ${r.baseUrl}`); },
    (err: unknown) => {
      process.stderr.write(`${String(err)}\n`);
      process.exit(1);
    },
  );
}
