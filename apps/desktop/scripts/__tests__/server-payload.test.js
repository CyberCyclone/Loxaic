import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PAYLOAD_KEEP, PAYLOAD_REQUIRED, linksIn, missingFromPayload, pruneToPayload, serverLoadProblem, unreachableDependencies } from "../server-payload.mjs";

/**
 * `pnpm deploy` copies every file in apps/server that npm would not ignore, and a checkout that
 * has run the dev server holds its downloaded models in `llama/` and users' files in `uploads/`.
 * One Gemma is 17 GB: it was copied into the payload and again into the .app, and would have
 * shipped in a locally built installer. CI has neither directory, so nothing there could notice.
 */
function payload(entries) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "payload-"));
  for (const name of entries) {
    const full = path.join(dir, name);
    if (name.endsWith(".json") || name.endsWith(".ts")) writeFileSync(full, "x");
    else {
      mkdirSync(full, { recursive: true });
      writeFileSync(path.join(full, "file"), "x");
    }
  }
  return dir;
}

describe("pruneToPayload", () => {
  it("removes the dev server's models and uploads, which deploy copies along", () => {
    const dir = payload(["dist", "node_modules", "package.json", "llama", "uploads"]);
    try {
      expect(pruneToPayload(dir).sort()).toEqual(["llama", "uploads"]);
      expect(readdirSync(dir).sort()).toEqual(["dist", "node_modules", "package.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes what nobody has thought of yet, which is the point of an allowlist", () => {
    const dir = payload(["dist", "node_modules", "package.json", "some-future-cache", "stray.ts", "src", "apps", "test-fixtures"]);
    try {
      pruneToPayload(dir);
      expect(readdirSync(dir).sort()).toEqual([...PAYLOAD_KEEP].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps everything the server runs from, untouched", () => {
    const dir = payload(["dist", "node_modules", "package.json"]);
    try {
      expect(pruneToPayload(dir)).toEqual([]);
      expect(existsSync(path.join(dir, "dist/file"))).toBe(true);
      expect(existsSync(path.join(dir, "node_modules/file"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes a link, never what it points at", () => {
    const dir = payload(["dist", "node_modules", "package.json"]);
    const outside = mkdtempSync(path.join(os.tmpdir(), "outside-"));
    writeFileSync(path.join(outside, "model.gguf"), "x");
    try {
      symlinkSync(outside, path.join(dir, "llama"));
      expect(pruneToPayload(dir)).toEqual(["llama"]);
      expect(existsSync(path.join(outside, "model.gguf"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("the payload's dependencies", () => {
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "payload-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const pkg = (at, contents = {}) => {
    mkdirSync(path.join(dir, at), { recursive: true });
    writeFileSync(path.join(dir, at, "package.json"), JSON.stringify(contents));
  };

  it("are found beside a package, inside it, or above it, and an optional one may be absent", () => {
    pkg("", { dependencies: { a: "1", "@s/b": "1" } });
    pkg("node_modules/a", { dependencies: { "@s/b": "1", c: "2", mac: "1" }, optionalDependencies: { mac: "1" } });
    pkg("node_modules/a/node_modules/c", { dependencies: { "@s/b": "1" } });
    pkg("node_modules/@s/b", { dependencies: { a: "1" } });
    expect(unreachableDependencies(dir)).toEqual([]);
  });

  it("are named when Node would not find them, a copy inside another package included", () => {
    pkg("", { dependencies: { a: "1", gone: "1" } });
    pkg("node_modules/a", { dependencies: { c: "1" } });
    pkg("node_modules/b/node_modules/c");
    pkg("node_modules/b");
    expect(unreachableDependencies(dir)).toEqual(["the server -> gone", `${path.join("node_modules", "a")} -> c`]);
  });

  it("are only those of packages Node can find: not test fixtures, nor node_modules inside node_modules", () => {
    pkg("", { dependencies: { a: "1" } });
    pkg("node_modules/a");
    pkg("node_modules/a/test/fixtures/node_modules/fake", { dependencies: { "never-installed": "1" } });
    mkdirSync(path.join(dir, "node_modules/a/test/fixtures/node_modules/broken"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules/a/test/fixtures/node_modules/broken/package.json"), "{ not json");
    pkg("node_modules/node_modules/stray", { dependencies: { "never-installed": "1" } });
    expect(unreachableDependencies(dir)).toEqual([]);
  });

  it("name the package.json that cannot be read", () => {
    pkg("");
    mkdirSync(path.join(dir, "node_modules/a"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules/a/package.json"), "{ not json");
    expect(() => unreachableDependencies(dir)).toThrow(/node_modules[\\/]a[\\/]package\.json could not be read/);
  });

  it("are not found through pnpm's links, which a Windows installer does not keep", () => {
    // pnpm's layout, as it shipped: it works until the links become copies.
    const stored = (id, name) => path.join(dir, "node_modules/.pnpm", id, "node_modules", name);
    pkg("", { dependencies: { a: "1" } });
    pkg("node_modules/.pnpm/a@1/node_modules/a", { dependencies: { b: "1" } });
    pkg("node_modules/.pnpm/b@1/node_modules/b");
    symlinkSync(stored("b@1", "b"), stored("a@1", "b"), "junction");
    symlinkSync(stored("a@1", "a"), path.join(dir, "node_modules/a"), "junction");
    // Node never looks inside .pnpm itself; only the link at the top leads there.
    expect(unreachableDependencies(dir)).toEqual(["the server -> a"]);
    expect(linksIn(dir).sort()).toEqual([path.relative(dir, stored("a@1", "b")), path.join("node_modules", "a")].sort());
  });

  it("are looked for no higher than the payload, however its path is written", () => {
    pkg("");
    pkg("node_modules/a", { dependencies: { gone: "1" } });
    // Comparing paths as written, this never reached its stopping point. A
    // process of its own, so a loop fails here instead of hanging the suite.
    const script = `import(process.argv[1]).then((m) => console.log(JSON.stringify(m.unreachableDependencies(process.argv[2]))))`;
    const module = new URL("../server-payload.mjs", import.meta.url).href;
    const written = [path.dirname(dir), ".", path.basename(dir)].join(path.sep);
    const result = spawnSync(process.execPath, ["-e", script, module, written], { encoding: "utf8", timeout: 10_000 });
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.stdout)).toEqual([`${path.join("node_modules", "a")} -> gone`]);
  }, 15_000);
});

describe("serverLoadProblem", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "payload-"));
    mkdirSync(path.join(dir, "dist"));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const problem = (source) => {
    writeFileSync(path.join(dir, "dist/node.js"), source);
    return serverLoadProblem(process.execPath, dir);
  };

  it("is null when the node loads and stops for want of a token", () => {
    expect(problem(`console.error("[node] no session token on stdin"); process.exit(2);`)).toBeNull();
  });

  it("says which package could not be found", () => {
    expect(problem(`import "not-installed"; console.error("no session token on stdin"); process.exit(2);`)).toMatch(
      /^exit code 1\n[\s\S]*Cannot find package 'not-installed'/,
    );
  });

  it("does not take another reason to stop for having loaded", () => {
    expect(problem(`console.error("LOXAIC_API_URL is not set"); process.exit(2);`)).toMatch(/^exit code 2\nLOXAIC_API_URL is not set/);
    expect(problem(`console.error("no session token on stdin");`)).toMatch(/^exit code 0/);
  });

  it("says so when the app cannot be started", () => {
    expect(serverLoadProblem(path.join(dir, "absent.exe"), dir)).toMatch(/ENOENT/);
  });

  it("does not find a package that is only in a node_modules above the payload", () => {
    // A checkout's own node_modules sits above the packaged payload; the
    // installed app has nothing there.
    const outer = mkdtempSync(path.join(os.tmpdir(), "checkout-"));
    try {
      mkdirSync(path.join(outer, "node_modules/only-above"), { recursive: true });
      writeFileSync(path.join(outer, "node_modules/only-above/package.json"), JSON.stringify({ name: "only-above", main: "index.js" }));
      writeFileSync(path.join(outer, "node_modules/only-above/index.js"), "");
      const inside = path.join(outer, "server");
      mkdirSync(path.join(inside, "dist"), { recursive: true });
      writeFileSync(path.join(inside, "package.json"), JSON.stringify({ type: "module" }));
      writeFileSync(path.join(inside, "dist/node.js"), `import "only-above"; console.error("no session token on stdin"); process.exit(2);`);
      expect(serverLoadProblem(process.execPath, inside)).toMatch(/Cannot find package 'only-above'/);
      expect(existsSync(inside)).toBe(true);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe("missingFromPayload", () => {
  it("names each required entry that is absent, and nothing once all are there", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "payload-"));
    try {
      expect(missingFromPayload(dir)).toEqual(PAYLOAD_REQUIRED);
      for (const required of PAYLOAD_REQUIRED) {
        mkdirSync(path.dirname(path.join(dir, required)), { recursive: true });
        writeFileSync(path.join(dir, required), "x");
      }
      expect(missingFromPayload(dir)).toEqual([]);
      // The server's dependencies as a whole, which is what electron-builder 26 dropped.
      rmSync(path.join(dir, "node_modules"), { recursive: true });
      expect(missingFromPayload(dir)).toEqual(PAYLOAD_REQUIRED.filter((r) => r.startsWith("node_modules/")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
