import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { flattenModules, planLayout } from "../flatten-modules.mjs";
import { linksIn } from "../server-payload.mjs";

/** `{ a: "a@1" }` as the Map planLayout takes. */
const deps = (names = {}) => new Map(Object.entries(names));
const plan = (root, graph) => planLayout(deps(root), (id) => deps(graph[id]));

/** Node's lookup over a layout: what `name` is to the package at `at` ("" is the server). */
function lookup(layout, at, name) {
  for (let from = at; ; ) {
    const found = layout.get(from ? `${from}/node_modules/${name}` : name);
    if (found) return found;
    if (!from) return undefined;
    const up = from.lastIndexOf("/node_modules/");
    from = up === -1 ? "" : from.slice(0, up);
  }
}

describe("planLayout", () => {
  it("puts a package everything agrees on at the top, once", () => {
    const layout = plan({ a: "a@1", b: "b@1" }, { "a@1": { c: "c@1" }, "b@1": { c: "c@1" } });
    expect([...layout]).toEqual([["a", "a@1"], ["b", "b@1"], ["c", "c@1"]]);
  });

  it("keeps the server's own version at the top, however many packages need another", () => {
    // pnpm's hoisted layout got this wrong: tar-stream 2 at the top, for a
    // server that needs 3.
    const layout = plan(
      { "tar-stream": "tar-stream@3", a: "a@1", b: "b@1", c: "c@1" },
      { "a@1": { "tar-stream": "tar-stream@2" }, "b@1": { "tar-stream": "tar-stream@2" }, "c@1": { "tar-stream": "tar-stream@2" } },
    );
    expect(layout.get("tar-stream")).toBe("tar-stream@3");
    for (const name of ["a", "b", "c"]) expect(layout.get(`${name}/node_modules/tar-stream`)).toBe("tar-stream@2");
  });

  it("gives the top to the version most packages use, and breaks a tie the same way every time", () => {
    const root = { a: "a@1", b: "b@1", c: "c@1" };
    expect(plan(root, { "a@1": { x: "x@1" }, "b@1": { x: "x@2" }, "c@1": { x: "x@2" } }).get("x")).toBe("x@2");
    expect(plan({ a: "a@1", b: "b@1" }, { "a@1": { x: "x@2" }, "b@1": { x: "x@1" } }).get("x")).toBe("x@1");
  });

  it("keeps at the top the version pnpm hoisted, which undeclared imports found", () => {
    const root = { a: "a@1", b: "b@1", c: "c@1" };
    const graph = { "a@1": { x: "x@1" }, "b@1": { x: "x@2" }, "c@1": { x: "x@2" } };
    expect(planLayout(deps(root), (id) => deps(graph[id]), deps({ x: "x@1" })).get("x")).toBe("x@1");
    // A hoisted version nothing here uses changes nothing.
    expect(planLayout(deps(root), (id) => deps(graph[id]), deps({ x: "x@9" })).get("x")).toBe("x@2");
    // Nor does it displace the server's own.
    expect(planLayout(deps({ ...root, x: "x@2" }), (id) => deps(graph[id]), deps({ x: "x@1" })).get("x")).toBe("x@2");
  });

  it("lets every package find exactly the copies it was given, cycles included", () => {
    // A seeded generator, so a failure is the same on every run.
    let seed = 20261201;
    const random = (n) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % n;
    };
    let nested = 0;
    for (let round = 0; round < 400; round++) {
      const names = Array.from({ length: 3 + random(8) }, (_, i) => (i % 3 === 0 ? `@s/p${String(i)}` : `p${String(i)}`));
      const pick = () => {
        const name = names[random(names.length)];
        return [name, `${name}@${String(1 + random(3))}`];
      };
      const some = (max) => Object.fromEntries(Array.from({ length: random(max + 1) }, pick));
      const graph = {};
      // A package never depends on its own name: pnpm does not link one to itself.
      for (const name of names) {
        for (const version of [1, 2, 3]) {
          const { [name]: _self, ...rest } = some(3);
          graph[`${name}@${String(version)}`] = rest;
        }
      }
      const root = some(4);
      let layout;
      try {
        layout = plan(root, graph);
      } catch (err) {
        // Two versions that need each other's other version have no finite layout.
        expect(err.message).toMatch(/nest too deeply/);
        continue;
      }
      for (const [name, id] of Object.entries(root)) expect(lookup(layout, "", name)).toBe(id);
      for (const [at, id] of layout) {
        if (at.includes("/node_modules/")) nested++;
        for (const [name, dep] of Object.entries(graph[id])) expect(lookup(layout, at, name), `${at} -> ${name}`).toBe(dep);
      }
    }
    // The rounds did reach the case that matters.
    expect(nested).toBeGreaterThan(100);
  });

  it("stops rather than nest forever", () => {
    const graph = { "a@1": { b: "b@1" }, "b@1": { a: "a@2" }, "a@2": { b: "b@2" }, "b@2": { a: "a@1" } };
    expect(() => plan({ a: "a@1", b: "b@2" }, graph)).toThrow(/nest too deeply/);
  });
});

describe("flattenModules", () => {
  let dir;
  let nm;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "flatten-"));
    nm = path.join(dir, "node_modules");
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const stored = (id, name) => path.join(nm, ".pnpm", id, "node_modules", name);
  const link = (target, at) => {
    mkdirSync(path.dirname(at), { recursive: true });
    // What pnpm makes on Windows, and the kind that needs no permission there.
    symlinkSync(target, at, "junction");
  };
  /** A package as pnpm stores it: real, with its dependencies linked beside it. */
  function store(id, name, dependencies = {}) {
    const at = stored(id, name);
    mkdirSync(at, { recursive: true });
    writeFileSync(path.join(at, "package.json"), JSON.stringify({ name, main: "index.js" }));
    const uses = Object.keys(dependencies).map((dep) => `require(${JSON.stringify(dep)})`);
    writeFileSync(path.join(at, "index.js"), `module.exports = [${[JSON.stringify(id), ...uses].join(", ")}].flat().join(" ");`);
    for (const [dep, depId] of Object.entries(dependencies)) link(stored(depId, dep), path.join(nm, ".pnpm", id, "node_modules", dep));
  }
  const run = (name) =>
    execFileSync(process.execPath, ["-p", `require(${JSON.stringify(name)})`], { cwd: dir, encoding: "utf8" }).trim();

  it("leaves no links, and each package still loads the version it did", () => {
    store("x@1", "x");
    store("x@2", "x");
    store("@s+b@1", "@s/b", { x: "x@2" });
    store("a@1", "a", { "@s/b": "@s+b@1", x: "x@1" });
    link(stored("a@1", "a"), path.join(nm, "a"));
    link(stored("x@1", "x"), path.join(nm, "x"));
    mkdirSync(path.join(stored("a@1", "a"), "node_modules", ".bin"), { recursive: true });
    writeFileSync(path.join(nm, ".modules.yaml"), "");
    // A package can hold a link of its own, which an installer would not keep either.
    mkdirSync(path.join(stored("x@1", "x"), "real"));
    writeFileSync(path.join(stored("x@1", "x"), "real", "file"), "kept");
    link(path.join(stored("x@1", "x"), "real"), path.join(stored("x@1", "x"), "alias"));
    const before = run("a");
    expect(before).toBe("a@1 @s+b@1 x@2 x@1");

    expect(flattenModules(nm)).toBe(4);
    expect(linksIn(nm)).toEqual([]);
    expect(run("a")).toBe(before);
    expect(readFileSync(path.join(nm, "x/alias/file"), "utf8")).toBe("kept");
    expect(readFileSync(path.join(nm, "@s/b/node_modules/x/index.js"), "utf8")).toContain("x@2");
    for (const gone of [".pnpm", ".modules.yaml", "a/node_modules"]) expect(existsSync(path.join(nm, gone)), gone).toBe(false);
    expect(existsSync(`${nm}.flat`)).toBe(false);
  });

  it("refuses what a plain copy would break, and changes nothing", () => {
    store("a@1", "a");
    link(stored("a@1", "a"), path.join(nm, "a"));
    const bundled = path.join(stored("a@1", "a"), "node_modules", "inner");
    mkdirSync(bundled, { recursive: true });
    expect(() => flattenModules(nm)).toThrow(/bundles its own dependencies \(inner\)/);
    rmSync(bundled, { recursive: true });

    const outside = path.join(dir, "elsewhere", "node_modules", "b");
    mkdirSync(outside, { recursive: true });
    link(outside, path.join(nm, "b"));
    expect(() => flattenModules(nm)).toThrow(/outside/);
    expect(existsSync(path.join(nm, ".pnpm"))).toBe(true);
    expect(run("a")).toBe("a@1");
  });

  it("puts pnpm's hoisted version at the top", () => {
    store("x@1", "x");
    store("x@2", "x");
    store("a@1", "a", { x: "x@1" });
    store("b@1", "b", { x: "x@2" });
    store("c@1", "c", { x: "x@2" });
    for (const name of ["a", "b", "c"]) link(stored(`${name}@1`, name), path.join(nm, name));
    link(stored("x@1", "x"), path.join(nm, ".pnpm", "node_modules", "x"));
    flattenModules(nm);
    expect(readFileSync(path.join(nm, "x/index.js"), "utf8")).toContain("x@1");
  });

  it("leaves node_modules as it was when the copy fails", () => {
    store("a@1", "a");
    link(stored("a@1", "a"), path.join(nm, "a"));
    // A link inside a package that leads nowhere: copying through it fails.
    link(path.join(dir, "missing"), path.join(stored("a@1", "a"), "dangling"));
    expect(() => flattenModules(nm)).toThrow();
    expect(existsSync(`${nm}.flat`)).toBe(false);
    expect(existsSync(path.join(nm, ".pnpm"))).toBe(true);
    expect(run("a")).toBe("a@1");
  });

  it("refuses a folder pnpm did not lay out", () => {
    mkdirSync(nm);
    expect(() => flattenModules(nm)).toThrow(/no \.pnpm folder/);
  });
});
