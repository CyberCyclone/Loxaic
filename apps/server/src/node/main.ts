/**
 * A device node (#371): the process a desktop in client mode runs when its
 * owner turns on "Run models on this device". It is this machine's own
 * llama.cpp router, downloads and model catalog — the server's `llama/`
 * module, unchanged, against the desktop's own embedded Postgres — offered to
 * the host over one socket the node dials (tunnel-client.ts). Bundled to
 * dist/node.js (tsup.config.ts) and spawned by apps/desktop/src/supervisor/
 * node.js under ELECTRON_RUN_AS_NODE.
 *
 * It serves nothing to the network. Its one HTTP listener is on loopback and
 * answers `/health` only, for the supervisor's readiness check; its admin
 * routes are on a Fastify instance that never listens, reached only by the
 * host's forwarded requests through the allowlist (admin-allowlist.ts). The
 * router's address and key never leave this process.
 *
 * Configuration, split by sensitivity as the executor's is:
 * - env: `LOXAIC_API_URL` (the host), `LOXAIC_INSTANCE_ID` (this machine),
 *   `LOXAIC_NODE_NAME`, `DATABASE_URL`, `LLAMA_DIR` — nothing secret but the
 *   database URL, which is the desktop's own loopback Postgres;
 * - stdin, first line: the owner's session token on the host. Never env or
 *   argv.
 */
import { randomBytes } from "node:crypto";
import os from "node:os";
import { createInterface } from "node:readline";
import Fastify from "fastify";
import { closeDb } from "@loxaic/db";
import { nodeCallerAuthorizer } from "../auth/middleware";
import { runMigrations } from "../db/migrate";
import { defaultProvider, modelSupportsImages } from "../inference/providers.ts";
import { startDownloadQueue, stopDownloads } from "../llama/downloads.ts";
import { deviceModelSlots, highestSlots, type NodeSlots } from "../devices/policy.ts";
import { builtinSlots, listLocalModelsWithSlots } from "../llama/listing.ts";
import { bootLocalRuntime, stopLocalRuntime } from "../llama/router.ts";
import { adminLocalModelRoutes } from "../routes/admin-local-models.ts";
import { loadServerSettings } from "../settings";
import { createNodeService } from "./service.ts";
import { startTunnel, type NodeOffer } from "./tunnel-client.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`[node] ${name} is not set`);
    process.exit(2);
  }
  return value;
}

const apiUrl = required("LOXAIC_API_URL").replace(/\/+$/, "");
const nodeId = required("LOXAIC_INSTANCE_ID");
const name = process.env.LOXAIC_NODE_NAME ?? os.hostname();

// A third-party llama.cpp build is a binary from an address someone typed.
// The host must never be able to make this machine run one (admin-allowlist.ts
// refuses the routes too); read at call time by llama/runtime.ts.
process.env.LLAMA_CUSTOM_RUNTIMES = "off";

/** The token, from stdin's first line. Later lines are ignored. */
function readToken(): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin });
    rl.once("line", (line) => {
      // Resolve before closing: close fires synchronously, and its own
      // resolve("") would otherwise win.
      resolve(line.trim());
      rl.close();
    });
    rl.once("close", () => { resolve(""); });
  });
}

const token = await readToken();
if (!token) {
  console.error("[node] no session token on stdin");
  process.exit(2);
}

await runMigrations();
await loadServerSettings();

const secret = randomBytes(32).toString("hex");
const admin = Fastify({ logger: false });
adminLocalModelRoutes(admin, { authorize: nodeCallerAuthorizer(secret) });
await admin.ready();

const health = Fastify({ logger: false });
health.get("/health", () => ({ status: "ok", role: "node" }));
const PORT = process.env.PORT === undefined || process.env.PORT === "" ? 0 : Number(process.env.PORT);
await health.listen({ port: PORT, host: "127.0.0.1" });
const addr = health.server.address();
// The desktop supervisor's readiness handshake (supervisor/server.js).
console.log(`LOXAIC_LISTENING ${String(typeof addr === "object" && addr ? addr.port : PORT)}`);

const log = (m: string) => { console.error(`[node] ${m}`); };
bootLocalRuntime(log).catch((e: unknown) => {
  log(`llama.cpp did not start: ${e instanceof Error ? e.message : String(e)}`);
});
startDownloadQueue(log);

/** What the host was last told about slots: the same figures its scheduler
 * admits runs by, so the node's own check (service.ts) never refuses one. */
let offered: NodeSlots = { models: [], slots: null };

/** What this device offers: its downloaded, enabled models, each with its own
 * slot count where it can say, and the device-wide count older hosts read. */
async function offer(): Promise<NodeOffer> {
  const listed = await listLocalModelsWithSlots(defaultProvider());
  const slots = await builtinSlots().catch(() => null);
  const models = await Promise.all(
    listed.map(async ({ info: m, slots: own }) => ({
      id: m.id,
      display_name: m.display_name,
      quant: m.quant,
      format: m.format,
      context_tokens: m.context_tokens,
      max_context_tokens: m.max_context_tokens,
      loaded_context_tokens: m.loaded_context_tokens,
      context_source: m.context_source,
      loaded: m.loaded,
      loading: m.loading === true,
      pinned: m.pinned === true,
      thinking: m.thinking ?? null,
      vision: await modelSupportsImages(m.id).catch(() => false),
      // Absent, never null or 0, when it cannot say: the host then falls back
      // to `slots` below, then to one at a time.
      ...(own !== null ? { slots: own } : {}),
    })),
  );
  offered = { models, slots };
  return { models, slots };
}

const service = createNodeService({
  admin,
  secret,
  slots: (model) => deviceModelSlots(offered, model),
  ceiling: () => highestSlots(offered),
});

let shuttingDown = false;
async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  tunnel.stop();
  await stopDownloads().catch(() => undefined);
  await stopLocalRuntime().catch(() => undefined);
  await health.close().catch(() => undefined);
  await admin.close().catch(() => undefined);
  await closeDb().catch(() => undefined);
  process.exitCode = code;
  // Timers (the download queue's, the runtime's) would keep the loop alive.
  setTimeout(() => process.exit(code), 100).unref();
}

const tunnel = startTunnel({
  apiUrl,
  nodeId,
  name,
  token,
  offer,
  service,
  onFatal: () => { void shutdown(0); },
});

process.once("SIGTERM", () => { void shutdown(0); });
process.once("SIGINT", () => { void shutdown(0); });
