// What `pnpm deploy` is allowed to leave in the packaged server payload.
//
// `apps/server` has no `files` field, so `pnpm deploy` copies everything in it that npm would
// not ignore — and a checkout that has run the dev server has `llama/` (downloaded GGUF models,
// 17 GB for one Gemma) and `uploads/` (users' files) beside the source. Both landed in
// `resources/server` and then in the `.app`: three copies of the model on one disk, and an
// installer that would have shipped it. CI never sees them, which is why only a developer's
// local `package` run did.
//
// An allowlist, not a list of known offenders: the next thing the dev server writes into its own
// directory is exactly as unforeseen as `llama/` was.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Everything the packaged server runs from. `drizzle/` and `sandbox/` are added after this runs.
export const PAYLOAD_KEEP = new Set(["dist", "node_modules", "package.json"]);

// What the packaged server cannot start without. build-server.mjs checks the payload it built,
// and builder-variants.cjs's afterPack (checkPackagedApp) checks the copy inside the app, because
// electron-builder can drop part of a resource on the way in (26 drops any `node_modules` at a
// source's root).
//
// dist/executor.js is the local executor the desktop spawns for Local
// workspaces (supervisor/executor.js); `ws` is its one runtime dependency.
// node-forge builds the GitHub egress proxy's certificates: without it the
// proxy cannot start, and sandboxes have no GitHub. yaml parses every skill's
// frontmatter, the built-ins included: without it no skill loads at all.
// tar-stream writes a custom image's home into its container before start
// (sandbox/container-engine.ts, which the executor bundles too): without it
// neither process loads. playwright-core drives web_fetch's browser fallback
// and carries the installer that downloads its Chromium (browser/install.ts):
// without it the admin's Install button has nothing to run. dist/geo-data is
// the location tool's town list (src/geo/cities.ts): without it a shared
// location is never named. dist/node.js is a device node (#371): this
// machine's own models offered to its host (supervisor/node.js). package.json
// makes dist/ load as ES modules, and lists what unreachableDependencies checks.
export const PAYLOAD_REQUIRED = ["package.json", "dist/index.js", "dist/executor.js", "dist/node.js", "dist/reset-password.js", "dist/geo-data/cities15000.tsv", "node_modules/fastify", "node_modules/ws", "node_modules/playwright-core", "node_modules/node-forge", "node_modules/yaml", "node_modules/tar-stream", "drizzle/meta/_journal.json", "sandbox/sandbox.Dockerfile", "sandbox/sandbox/extract.py"];

/** The entries of PAYLOAD_REQUIRED that are not under `dir`. */
export function missingFromPayload(dir) {
  return PAYLOAD_REQUIRED.filter((required) => !existsSync(path.join(dir, required)));
}

/** Every link under `dir`, relative to it. A link is never followed. */
export function linksIn(dir) {
  const found = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isSymbolicLink()) found.push(path.relative(dir, full));
      else if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return found;
}

/**
 * The packages Node can find from `dir`: `dir/node_modules/x` and
 * `dir/node_modules/@scope/x`, then the same inside each of those, and no
 * other folder. A `node_modules` inside a package's own test fixtures is not
 * one Node looks in.
 */
function packagesUnder(dir, found = new Set()) {
  const nodeModules = path.join(dir, "node_modules");
  if (!existsSync(nodeModules)) return found;
  const folders = (at) => readdirSync(at, { withFileTypes: true }).filter((e) => e.isDirectory()); // A link to a directory is not one here.
  for (const entry of folders(nodeModules)) {
    if (entry.name.startsWith(".")) continue; // .bin, .pnpm
    const at = path.join(nodeModules, entry.name);
    const candidates = entry.name.startsWith("@") ? folders(at).map((e) => path.join(at, e.name)) : [at];
    for (const pkg of candidates) {
      if (!existsSync(path.join(pkg, "package.json"))) continue;
      found.add(pkg);
      packagesUnder(pkg, found);
    }
  }
  return found;
}

function readManifest(dir) {
  const file = path.join(dir, "package.json");
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Every required dependency, of the payload at `dir` or of a package in it,
 * that Node would not find there, as "package -> dependency".
 *
 * No link is followed. A Windows installer keeps none (flatten-modules.mjs),
 * but both places this runs come before the installer is made, while links
 * still work: following them would pass a payload that fails once installed.
 * An optional dependency may be another platform's.
 */
export function unreachableDependencies(dir) {
  // `reachable` stops at exactly this path.
  dir = path.resolve(dir);
  const packages = packagesUnder(dir);

  const reachable = (name, from) => {
    for (let at = from; ; at = path.dirname(at)) {
      if (packages.has(path.join(at, "node_modules", name))) return true;
      if (at === dir) return false;
    }
  };
  const unreachable = [];
  for (const from of [dir, ...packages]) {
    const pkg = readManifest(from);
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (pkg.optionalDependencies && name in pkg.optionalDependencies) continue;
      if (!reachable(name, from)) unreachable.push(`${path.relative(dir, from) || "the server"} -> ${name}`);
    }
  }
  return unreachable;
}

/**
 * Why the server in `serverDir` does not load under `exe` (the packaged app,
 * run as Node), or null when it does.
 *
 * It starts the device node with no session token. The node reads the token
 * only once everything it imports has loaded, and stops there, before it
 * touches a database or the network. The values below only get it that far.
 * Only the node's own imports are loaded, not the server's (`dist/index.js`).
 *
 * It runs a copy in a temporary folder: run in place, inside a checkout, Node
 * would also look in the repository's own node_modules above the payload and
 * find packages the payload lacks.
 */
export function serverLoadProblem(exe, serverDir) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "loxaic-load-check-"));
  try {
    const copy = path.join(scratch, "server");
    cpSync(serverDir, copy, { recursive: true });
    for (let at = path.dirname(copy); ; at = path.dirname(at)) {
      if (existsSync(path.join(at, "node_modules"))) {
        return `cannot check: ${path.join(at, "node_modules")} is above the temporary folder, and Node would look there too`;
      }
      if (path.dirname(at) === at) break;
    }
    return loadProblem(exe, copy);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function loadProblem(exe, serverDir) {
  const result = spawnSync(exe, [path.join(serverDir, "dist/node.js")], {
    cwd: serverDir,
    input: "",
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://check:check@127.0.0.1:1/check",
      BETTER_AUTH_SECRET: "only-for-checking-that-the-server-loads",
      LLAMA_DIR: path.join(os.tmpdir(), "loxaic-package-check"),
      LLAMA_MODE: "off",
      LOXAIC_API_URL: "http://127.0.0.1:1",
      LOXAIC_INSTANCE_ID: "package-check",
    },
  });
  if (result.status === 2 && result.stderr.includes("no session token on stdin")) return null;
  const why = result.error?.message ?? `exit code ${String(result.status)}`;
  return `${why}\n${(result.stderr ?? "").trim().slice(0, 2000)}`.trim();
}

/** Removes every top-level entry of `dir` that the payload does not need; returns their names. */
export function pruneToPayload(dir) {
  const removed = [];
  for (const entry of readdirSync(dir)) {
    if (PAYLOAD_KEEP.has(entry)) continue;
    // `rmSync` on a symlink removes the link, never what it points at.
    rmSync(path.join(dir, entry), { recursive: true, force: true });
    removed.push(entry);
  }
  return removed;
}
