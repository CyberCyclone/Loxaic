// Rewrites the node_modules `pnpm deploy` makes as plain folders, with no links.
//
// pnpm keeps each package once under node_modules/.pnpm and links it to its
// dependencies. A Windows installer cannot carry links: electron-builder
// archives a copy of whatever each one points at (shouldPreserveSymlinks in
// app-builder-lib's archive.js). A package copied out of .pnpm no longer sits
// beside its dependencies, so Node cannot find them and the server exits while
// loading. Every platform gets the same plain folders, so whichever one the
// tests run on has the layout Windows ships.
//
// Not pnpm's own `node-linker=hoisted`: with pnpm 10.4.1, `deploy --legacy`
// then ignores pnpm-lock.yaml, and it gave the server tar-stream 2 where it
// needs 3, putting 3 in this repository's own apps/server/node_modules. The
// links already record exactly which copy of each package the lockfile chose
// for which dependent, so they are what this reads.
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

// Two packages that need different versions of each other could nest forever.
const MAX_DEPTH = 20;

/**
 * Where each package goes, as a Map from its path (`a`, or `a/node_modules/b`)
 * to its id. Every package finds, by Node's own lookup, exactly the ids
 * `depsOf` gives it.
 *
 * `rootDeps` and each `depsOf(id)` are Maps from a dependency's name to its id.
 *
 * Every name gets one copy at the top: the root's own when it has one, then
 * the one `hoisted` names (pnpm's hidden hoist, which is what an undeclared
 * import found before), otherwise the one most packages use. A package that
 * would find the wrong copy
 * gets the right one inside itself. The top is settled first and each package
 * before those inside it, so nothing placed later changes what an earlier
 * package finds.
 */
export function planLayout(rootDeps, depsOf, hoisted = new Map()) {
  const uses = new Map();
  const seen = new Set();
  const toVisit = [...rootDeps.values()];
  while (toVisit.length > 0) {
    const id = toVisit.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const [name, dep] of depsOf(id)) {
      if (!uses.has(name)) uses.set(name, new Map());
      uses.get(name).set(dep, (uses.get(name).get(dep) ?? 0) + 1);
      toVisit.push(dep);
    }
  }

  const root = { children: new Map(), parent: null, depth: 0, at: "" };
  const place = (parent, name, id) => {
    const at = parent === root ? name : `${parent.at}/node_modules/${name}`;
    if (parent.depth >= MAX_DEPTH) throw new Error(`packages nest too deeply: ${at}`);
    parent.children.set(name, { id, children: new Map(), parent, depth: parent.depth + 1, at });
  };
  for (const [name, id] of rootDeps) place(root, name, id);
  for (const [name, byId] of uses) {
    if (root.children.has(name)) continue;
    if (byId.has(hoisted.get(name))) {
      place(root, name, hoisted.get(name));
      continue;
    }
    // Ties go to the lower id, so the same dependencies always give the same layout.
    const [[id]] = [...byId].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1));
    place(root, name, id);
  }

  const find = (from, name) => {
    for (let node = from; node; node = node.parent) {
      if (node.children.has(name)) return node.children.get(name).id;
    }
    return undefined;
  };
  const layout = new Map();
  const queue = [...root.children.values()];
  while (queue.length > 0) {
    const node = queue.shift();
    layout.set(node.at, node.id);
    for (const [name, id] of depsOf(node.id)) {
      if (find(node, name) !== id) place(node, name, id);
    }
    queue.push(...node.children.values());
  }
  return layout;
}

/** The packages directly in a node_modules folder, by name: the real folder each one is. */
function packagesIn(nodeModules) {
  const found = new Map();
  for (const entry of readdirSync(nodeModules)) {
    if (entry.startsWith(".")) continue; // .bin, .pnpm, .modules.yaml
    const names = entry.startsWith("@") ? readdirSync(path.join(nodeModules, entry)).map((name) => `${entry}/${name}`) : [entry];
    for (const name of names) found.set(name, realpathSync(path.join(nodeModules, name)));
  }
  return found;
}

/**
 * Rewrites `nodeModules`, a pnpm-linked folder, in place; returns how many
 * packages it now holds. Throws, leaving it as it was, at anything a plain copy
 * would get wrong or if the copy fails. `.bin` is not kept: nothing in the
 * packaged app runs it.
 */
export function flattenModules(nodeModules) {
  const store = path.join(nodeModules, ".pnpm");
  if (!existsSync(store)) throw new Error(`${nodeModules} was not laid out by pnpm: it has no .pnpm folder`);
  const realStore = realpathSync(store) + path.sep;

  const cache = new Map();
  const depsOf = (dir) => {
    if (cache.has(dir)) return cache.get(dir);
    if (!dir.startsWith(realStore)) throw new Error(`a package is outside ${store}: ${dir}`);
    const own = path.join(dir, "node_modules");
    const bundled = existsSync(own) ? readdirSync(own).filter((name) => !name.startsWith(".")) : [];
    if (bundled.length > 0) throw new Error(`${dir} bundles its own dependencies (${bundled.join(", ")}), which flattening does not handle`);
    // Its dependencies, peers included, are its neighbours in .pnpm.
    let neighbours = path.dirname(dir);
    while (path.basename(neighbours) !== "node_modules") neighbours = path.dirname(neighbours);
    const deps = new Map([...packagesIn(neighbours)].filter(([, dep]) => dep !== dir));
    cache.set(dir, deps);
    return deps;
  };

  const hiddenHoist = path.join(store, "node_modules");
  const hoisted = existsSync(hiddenHoist) ? packagesIn(hiddenHoist) : new Map();
  const layout = planLayout(packagesIn(nodeModules), depsOf, hoisted);
  const flat = `${nodeModules}.flat`;
  const old = `${nodeModules}.old`;
  rmSync(flat, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  try {
    for (const [at, dir] of layout) {
      const to = path.join(flat, at);
      mkdirSync(path.dirname(to), { recursive: true });
      // Its own node_modules holds only .bin, checked above.
      const bin = path.join(dir, "node_modules");
      cpSync(dir, to, { recursive: true, dereference: true, filter: (from) => from !== bin });
    }
  } catch (err) {
    rmSync(flat, { recursive: true, force: true });
    throw err;
  }
  // Two renames, so a failure leaves one whole folder or the other.
  renameSync(nodeModules, old);
  try {
    renameSync(flat, nodeModules);
  } catch (err) {
    renameSync(old, nodeModules);
    throw err;
  }
  rmSync(old, { recursive: true, force: true });
  return layout.size;
}
