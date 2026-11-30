import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A device node (#371) is a laptop process that answers a host it does not
 * trust. What the host can reach is decided by the tunnel — `complete`
 * (node/complete.ts) and the local-model allowlist (node/admin-allowlist.ts) —
 * not by what is bundled: the `llama/` module reaches settings, which reach
 * sandboxes and the run engine, so most of the server is inlined into
 * `dist/node.js` whether it runs or not.
 *
 * What must never be bundled is anything that would *serve*: the server entry
 * (which boots every reaper and listens on every route), the server's sockets,
 * and any route but the local-model ones. A node that reached one of those
 * would be one registration away from exposing it. Of the host's device
 * modules, only the three the inference path imports may be reached, and
 * they are inert in a node: nothing connects to the registry, and `complete`
 * refuses every `slug::` reference. Anything else under `devices/` is the
 * host's side and must stay out.
 *
 * Checked statically over the source, like the executor's walk; `import type`
 * edges are erased at build time and are not counted.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../..");

const within = (dir: string) => (target: string) => target.startsWith(path.join(srcRoot, dir) + path.sep);
const ALLOWED_ROUTE = path.join(srcRoot, "routes/admin-local-models.ts");
const ALLOWED_DEVICES = new Set(["registry.ts", "store.ts", "policy.ts"].map((f) => path.join(srcRoot, "devices", f)));

const FORBIDDEN: { match: (target: string) => boolean; why: string }[] = [
  { match: (t) => t === path.join(srcRoot, "index.ts"), why: "the server entry" },
  { match: within("ws"), why: "the server's sockets" },
  { match: (t) => within("routes")(t) && t !== ALLOWED_ROUTE, why: "a route other than local models" },
  { match: (t) => within("devices")(t) && !ALLOWED_DEVICES.has(t), why: "the host's side of devices" },
];

const IMPORT_RE = /^\s*import\s+(?!type\s)(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/gm;
const EXPORT_RE = /^\s*export\s+(?!type\s)[^'"]*?\s+from\s+["']([^"']+)["']/gm;
const DYNAMIC_RE = /import\(\s*["']([^"']+)["']\s*\)/g;

function edgesOf(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const specs: string[] = [];
  for (const re of [IMPORT_RE, EXPORT_RE, DYNAMIC_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) specs.push(m[1]);
  }
  return specs;
}

/** A relative specifier as tsup resolves it: as written, `.ts`, or a directory's index. */
function resolve(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function walk(entry: string): { visited: Set<string>; offences: string[] } {
  const visited = new Set<string>();
  const offences: string[] = [];
  const queue = [entry];
  for (;;) {
    const file = queue.pop();
    if (file === undefined) break;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const spec of edgesOf(file)) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(file, spec);
      if (!target) continue;
      for (const rule of FORBIDDEN) {
        if (rule.match(target)) offences.push(`${path.relative(srcRoot, file)} → ${spec} (${rule.why})`);
      }
      queue.push(target);
    }
  }
  return { visited, offences };
}

describe("a device node's module graph", () => {
  it("never reaches the server entry, its sockets, or another route", () => {
    const { visited, offences } = walk(path.join(srcRoot, "node/main.ts"));
    // Sanity: the walk really went where a node goes.
    expect([...visited].some((f) => f.endsWith("llama/router.ts"))).toBe(true);
    expect([...visited].some((f) => f.endsWith("routes/admin-local-models.ts"))).toBe(true);
    expect([...visited].some((f) => f.endsWith("inference/provider.ts"))).toBe(true);
    expect(offences).toEqual([]);
  });
});
