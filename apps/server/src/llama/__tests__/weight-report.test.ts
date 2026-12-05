import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { v4 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, eq } from "@loxaic/db";
import { localModels, user } from "@loxaic/db/schema";
import { invalidateLocalModelCache } from "../catalog.ts";
import { estimateFit } from "../fit.ts";
import { fitCachePath, fitStubsDir, modelFilePath } from "../paths.ts";
import { execFile } from "node:child_process";
import { __resetRouterForTest, __setHardwareForTest, ensureRuntime, failedRun, fitToolContext, loadRefusal, sandboxedCommand, sidecarOutcome } from "../router.ts";
import {
  __resetWeightReportForTest,
  __weightCacheSavedForTest,
  forgetWeights,
  loadWeightCache,
  MAX_HEADER_BYTES,
  measureWeights,
  parseFitPrint,
  remoteSource,
  weightBytesFor,
  weightStatus,
  type MeasureTarget,
} from "../weight-report.ts";
import { open } from "node:fs/promises";
import { stageInfo } from "../context-stage-policy.ts";
import { __clearRepoDetailsCacheForTest } from "../hf.ts";
import { fileSource, readHeaderSpan } from "../gguf.ts";
import { buildGguf } from "./gguf-fixture.ts";

const adminId = `admin-weights-${uuid()}`;
vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve(adminId),
  requireAdmin: () => Promise.resolve(adminId),
}));
const { adminLocalModelRoutes } = await import("../../routes/admin-local-models.ts");
const app = Fastify();
adminLocalModelRoutes(app);

/**
 * Where a model's weights go, asked of llama.cpp (weight-report.ts): through
 * the fake runtime's `llama-fit-params` (test-fixtures/fake-llama-fit-params.mjs),
 * which reads the GGUF it is given and refuses any tensor outside its file —
 * so a stub that was not grown to the real size fails here as it would for
 * real. The models are headers only, served by a fake HuggingFace that
 * answers ranged reads; their declared sizes are tens of GiB, which is the
 * point of the sparse stub.
 */

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../test-fixtures/fake-llama-server.mjs");
const dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-weights-"));
const host = `test-weights-${uuid()}`;
const REV = "c".repeat(40);
const MIB = 1024 ** 2;
const HW_GPU = { platform: "linux" as const, arch: "x64", gpus: [], flavour: "vulkan" as const, reason: null, ramBytes: 64 * 1024 ** 3 };

/** A GGUF header whose tensors are laid out back to back, and the size the
 * whole file would be. Only the header exists; the rest is never read. */
function model(tensors: { name: string; bytes: number }[], kvs: Parameters<typeof buildGguf>[0] = []): { header: Buffer; size: number } {
  let offset = 0;
  const infos = tensors.map((t) => {
    const info = { name: t.name, offset };
    offset += t.bytes;
    return info;
  });
  const raw = buildGguf([["general.architecture", { type: "str", v: "qwen3" }], ...kvs], 0, infos);
  const dataStart = Math.ceil(raw.length / 32) * 32;
  return { header: Buffer.concat([raw, Buffer.alloc(dataStart - raw.length)]), size: dataStart + offset };
}

/** Qwen4's shape in miniature: 1000 MiB of layers, a 20 MiB input embedding,
 * and a 4000 MiB lookup table that llama.cpp keeps off the GPU. 5020 MiB of
 * file, and a blank context priced at 32k (4 GiB of KV), against a GPU with
 * 8192 MiB free: the file size says it cannot fit. */
const DEVICES = "FAKE0: Fake GPU (8192 MiB, 8192 MiB free)";
const layers = { name: "blk.0.ffn_up.weight", bytes: 1000 * MIB };
const embed = { name: "token_embd.weight", bytes: 20 * MIB };
const table = { name: "per_layer_token_embd.weight", bytes: 4000 * MIB };
const single = model([embed, table, layers]);
const splitFirst = model([embed, layers], [["split.count", { type: "u32", v: 2 }]]);
const splitSecond = model([table], [["split.no", { type: "u32", v: 1 }]]);
/** Small enough that its file size alone fits: 200 MiB of layers. */
const small = model([embed, { name: "blk.0.ffn_up.weight", bytes: 200 * MIB }]);
/** Too big for that GPU however it is placed: 6000 MiB of layers. */
const tooBig = model([embed, { name: "blk.0.ffn_up.weight", bytes: 6000 * MIB }]);
/** A header past the reader's cap: a vocabulary of 70 MiB. */
const hugeHeader = model([layers], [["tokenizer.ggml.tokens", { type: "strs", v: Array.from({ length: 70 * 1024 }, () => "x".repeat(1024)) }]]);

const repo = `tester/Tabled-${uuid().slice(0, 6)}-GGUF`;
const hugeRepo = `tester/Hugehead-${uuid().slice(0, 6)}-GGUF`;
const badRepo = `tester/Crafted-${uuid().slice(0, 6)}-GGUF`;
/** A header that breaks the format's rules: a tensor whose data is not on the
 * file's alignment. Never handed to llama.cpp. */
const misaligned = (() => {
  const raw = buildGguf([["general.architecture", { type: "str", v: "qwen3" }]], 0, [{ name: "blk.0.ffn_up.weight", offset: 7 }]);
  const dataStart = Math.ceil(raw.length / 32) * 32;
  return { header: Buffer.concat([raw, Buffer.alloc(dataStart - raw.length)]), size: dataStart + 64 * MIB };
})();
const files: Partial<Record<string, Partial<Record<string, { header: Buffer; size: number }>>>> = {
  [repo]: {
    "Tabled-Q4_K_M.gguf": single,
    "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00001-of-00002.gguf": splitFirst,
    "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00002-of-00002.gguf": splitSecond,
    "Tabled-F16.gguf": tooBig,
    "Tabled-Q2_K.gguf": small,
  },
  [hugeRepo]: { "Hugehead-Q4_K_M.gguf": hugeHeader },
  [badRepo]: { "Crafted-Q4_K_M.gguf": misaligned },
};

let hf: Server;
/** Ranged reads, by `repo/path`. */
const reads = new Map<string, number>();
/** Bytes sent, by `repo/path`. */
const sent = new Map<string, number>();
/** HuggingFace API asks, by path. */
let apiAsks = 0;
/** What the search result says the model's parameter count is. */
let searchParams = 60e9;
/** Answer 200 with the whole file instead of the range asked for. */
let ignoreRange = false;
/** Hold every ranged read this long. */
let readDelayMs = 0;

function target(r: string, p: string[], quant: string, local = false): MeasureTarget {
  return { repo: r, revision: REV, quant, files: p.map((f) => ({ path: f, size: files[r]?.[f]?.size ?? 0 })), local };
}

beforeAll(async () => {
  hf = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: repo, author: "tester", gguf: { total: searchParams } }]));
      return;
    }
    if (url.pathname.startsWith("/api/models/")) apiAsks++;
    const info = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (info && files[info[1]]) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: info[1], sha: REV, author: "tester", gguf: { total: 60e9 } }));
      return;
    }
    const tree = /^\/api\/models\/([^/]+\/[^/]+)\/tree\//.exec(url.pathname);
    if (tree && files[tree[1]]) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Object.entries(files[tree[1]] ?? {}).map(([p, f]) => ({ type: "file", path: p, size: f?.size, lfs: { oid: "d".repeat(64), size: f?.size } }))));
      return;
    }
    const resolve = /^\/([^/]+\/[^/]+)\/resolve\/[0-9a-f]+\/(.+)$/.exec(url.pathname);
    const file = resolve ? files[resolve[1]]?.[decodeURIComponent(resolve[2])] : undefined;
    if (!resolve || !file) {
      res.writeHead(404);
      res.end();
      return;
    }
    const key = `${resolve[1]}/${decodeURIComponent(resolve[2])}`;
    reads.set(key, (reads.get(key) ?? 0) + 1);
    // The file is its header and then zeros; only as much as is asked for is
    // ever made.
    const bytesAt = (start: number, end: number) => {
      const out = Buffer.alloc(end - start + 1);
      if (start < file.header.length) file.header.copy(out, 0, start, Math.min(file.header.length, end + 1));
      return out;
    };
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (!m || ignoreRange) {
      // The whole file from its start, written until the reader hangs up.
      res.writeHead(200, { "content-length": String(file.size) });
      let at = 0;
      const pump = () => {
        while (at < file.size && !res.destroyed) {
          const end = Math.min(file.size, at + 1024 * 1024) - 1;
          const ok = res.write(bytesAt(at, end));
          at = end + 1;
          if (!ok) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), file.size - 1);
    setTimeout(() => {
      sent.set(key, (sent.get(key) ?? 0) + end - start + 1);
      res.writeHead(206, { "content-range": `bytes ${String(start)}-${String(end)}/${String(file.size)}` });
      res.end(bytesAt(start, end));
    }, readDelayMs);
  });
  await new Promise<void>((r) => hf.listen(0, "127.0.0.1", r));
  const addr = hf.address();
  vi.stubEnv("HF_ENDPOINT", `http://127.0.0.1:${String(typeof addr === "object" && addr ? addr.port : 0)}`);
  vi.stubEnv("LOXAIC_INSTANCE_ID", host);
  vi.stubEnv("LLAMA_DIR", dir);
  vi.stubEnv("LOXAIC_LLAMA_SERVER_BIN", FAKE);
  vi.stubEnv("MOCK_INFERENCE", "false");
  vi.stubEnv("LLAMA_MODE", "managed");
  vi.stubEnv("LOXAIC_FAKE_DEVICES", DEVICES);
  vi.stubEnv("LOXAIC_FAKE_FIT", "");
  vi.stubEnv("LOXAIC_TEST_NO_SPARSE", "");
  // The fake fit tool is a Node script, which the real sandbox (one allowed
  // executable) cannot start; the sandbox itself is tested on its own below.
  vi.stubEnv("LOXAIC_TEST_FIT_SANDBOX", "skip");
  await db.insert(user).values({ id: adminId, name: "Weights", email: `${adminId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  await app.ready();
  await __resetRouterForTest();
  __setHardwareForTest(HW_GPU);
  await ensureRuntime();
});

afterAll(async () => {
  await app.close();
  await __resetRouterForTest();
  await db.delete(localModels).where(eq(localModels.hostId, host));
  await db.delete(user).where(eq(user.id, adminId));
  vi.unstubAllEnvs();
  hf.closeAllConnections();
  await new Promise<void>((r) => hf.close(() => { r(); }));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  // The last test's cache write, finished before the file goes: one still
  // under way would put its results back.
  await __weightCacheSavedForTest();
  __resetWeightReportForTest();
  rmSync(fitCachePath(), { force: true });
  reads.clear();
  sent.clear();
  searchParams = 60e9;
  vi.stubEnv("LOXAIC_TEST_FIT_SANDBOX", "skip");
  ignoreRange = false;
  readDelayMs = 0;
  invalidateLocalModelCache();
});

describe("llama.cpp's table", () => {
  it("sums the devices' model column and keeps the host's apart", () => {
    expect(parseFitPrint("MTL0 16207 380 539 \nHost 748 0 55 \n")).toEqual({ deviceBytes: 16207 * MIB, hostBytes: 748 * MIB });
    expect(parseFitPrint("Vulkan0 1000 1 1\nVulkan1 2000 1 1\nHost 10 0 0\n")).toEqual({ deviceBytes: 3000 * MIB, hostBytes: 10 * MIB });
    expect(parseFitPrint("Host 5000 0 0\n")).toEqual({ deviceBytes: 0, hostBytes: 5000 * MIB });
  });

  it("refuses anything that is not the whole table, rather than reading it as zero", () => {
    expect(parseFitPrint("")).toBeNull();
    expect(parseFitPrint("MTL0 16207 380 539\n")).toBeNull();
    expect(parseFitPrint("llama_fit_params: printing estimated memory\n")).toBeNull();
  });

  it("names a model a build cannot load in llama.cpp's own words, capped and without control characters", () => {
    expect(loadRefusal("0.00.1 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'\n")).toBe(
      "unknown pre-tokenizer type: 'qwen4'",
    );
    expect(loadRefusal("E llama_model_load: error loading model: bad\u0007 \u001b[31mthing\n")).toBe("bad [31mthing");
    expect(loadRefusal(`E llama_model_load: error loading model: ${"x".repeat(500)}\n`)?.length).toBe(160);
    expect(loadRefusal("segfault\n")).toBeNull();
  });

  it("reads the sidecar's answer, its status line first", () => {
    expect(sidecarOutcome("status 0\nCUDA0 100 0 0\nHost 1 0 0\n--- stderr\nnoise\n")).toEqual({ ok: true, stdout: "CUDA0 100 0 0\nHost 1 0 0" });
    expect(sidecarOutcome("status missing\n")).toMatchObject({ ok: false, reason: "no-fit-tool" });
    expect(sidecarOutcome("status 1\n\n--- stderr\nE llama_model_load: error loading model: unknown model architecture: 'x'\n")).toEqual({
      ok: false,
      reason: "cannot-load",
      detail: "unknown model architecture: 'x'",
    });
    expect(sidecarOutcome("status 139\n")).toMatchObject({ ok: false, reason: "measure-failed" });
  });
});

describe("measuring a quant nobody has downloaded", () => {
  it("measures from a sparse stub of its header, then removes the stub", async () => {
    const t = target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M");
    const status = await measureWeights(t);
    // The layers on the GPU; the input embedding and the 20 GiB table on the host.
    expect(status).toEqual({ report: { deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB }, pending: false, reason: null });
    // Only the header was read: one 4 MiB chunk, not the whole file.
    expect(reads.get(`${repo}/Tabled-Q4_K_M.gguf`)).toBe(1);
    expect(readdirSync(fitStubsDir()).filter((f) => !f.startsWith("probe"))).toEqual([]);
  });

  it("measures a split model, its parts found beside each other by name", async () => {
    const t = target(repo, ["UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00001-of-00002.gguf", "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00002-of-00002.gguf"], "UD-Q4_K_XL");
    expect((await measureWeights(t)).report).toEqual({ deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB });
  });

  it("reads the header from a server that ignores the range, no further than asked", async () => {
    ignoreRange = true;
    expect((await measureWeights(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"))).report).toEqual({ deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB });
  });

  it("measures once for any number of callers, and answers from the cache after", async () => {
    const t = target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M");
    const [a, b] = [measureWeights(t), measureWeights(t)];
    expect(a).toBe(b);
    expect(weightStatus(t).pending).toBe(true);
    await a;
    await measureWeights(t);
    expect(reads.get(`${repo}/Tabled-Q4_K_M.gguf`)).toBe(1);
    expect(weightStatus(t)).toMatchObject({ pending: false, reason: null, report: { deviceBytes: 1000 * MIB } });
  });

  it("keeps what it measured across a restart, for the same build and devices only", async () => {
    const t = target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M");
    await measureWeights(t);
    await new Promise((r) => setTimeout(r, 100));
    __resetWeightReportForTest();
    await loadWeightCache();
    expect(weightStatus(t).report).toEqual({ deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB });
    // Another device set is another context: not this measurement's answer.
    const ctx = fitToolContext();
    expect(ctx).not.toBeNull();
    if (ctx) expect(weightStatus(t, { ...ctx, devices: ["FAKE0", "FAKE1"] }).report).toBeNull();
    if (ctx) expect(weightStatus(t, { ...ctx, key: "another-build" }).report).toBeNull();
  });

  it("files nothing under a build or device set that changed while it waited or ran", async () => {
    readDelayMs = 300;
    const quants = [
      target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"),
      target(repo, ["UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00001-of-00002.gguf", "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00002-of-00002.gguf"], "UD-Q4_K_XL"),
      target(repo, ["Tabled-F16.gguf"], "F16"),
    ];
    const before = fitToolContext();
    // Two run at once; the third waits its turn.
    const jobs = quants.map((q) => measureWeights(q));
    // Another device set while they read: the router restarts on it.
    vi.stubEnv("LOXAIC_FAKE_DEVICES", `${DEVICES};FAKE1: Fake GPU (4096 MiB, 4096 MiB free)`);
    try {
      await __resetRouterForTest();
      __setHardwareForTest(HW_GPU);
      await ensureRuntime();
      expect(fitToolContext()?.devices).toEqual(["FAKE0", "FAKE1"]);
      for (const status of await Promise.all(jobs)) expect(status).toEqual({ report: null, pending: false, reason: null });
      for (const q of quants) {
        if (before) expect(weightStatus(q, before).report).toBeNull();
        expect(weightStatus(q).report).toBeNull();
      }
      // The one that waited never read a byte for the old context.
      expect(reads.get(`${repo}/Tabled-F16.gguf`)).toBeUndefined();
      // Asked again in the new context, it measures there.
      readDelayMs = 0;
      expect((await measureWeights(quants[0])).report).toEqual({ deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB });
    } finally {
      vi.stubEnv("LOXAIC_FAKE_DEVICES", DEVICES);
      await __resetRouterForTest();
      __setHardwareForTest(HW_GPU);
      await ensureRuntime();
    }
  });

  it("does not measure a header past the cap, and does not read past it", async () => {
    const t = target(hugeRepo, ["Hugehead-Q4_K_M.gguf"], "Q4_K_M");
    expect(hugeHeader.header.length).toBeGreaterThan(MAX_HEADER_BYTES);
    expect(await measureWeights(t)).toEqual({ report: null, pending: false, reason: "header-too-large" });
    expect(sent.get(`${hugeRepo}/Hugehead-Q4_K_M.gguf`)).toBeLessThanOrEqual(MAX_HEADER_BYTES);
  });

  it("does not make stubs on a disk that cannot hold holes", async () => {
    vi.stubEnv("LOXAIC_TEST_NO_SPARSE", "1");
    try {
      expect(await measureWeights(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"))).toEqual({ report: null, pending: false, reason: "no-sparse-files" });
      expect(reads.size).toBe(0);
    } finally {
      vi.stubEnv("LOXAIC_TEST_NO_SPARSE", "");
    }
  });

  it("says when the build cannot load the model, and when the tool failed", async () => {
    vi.stubEnv("LOXAIC_FAKE_FIT", "cannot-load");
    try {
      expect(await measureWeights(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"))).toEqual({
        report: null,
        pending: false,
        reason: "cannot-load",
        detail: "unknown pre-tokenizer type: 'fake'",
      });
      __resetWeightReportForTest();
      vi.stubEnv("LOXAIC_FAKE_FIT", "fail");
      expect(await measureWeights(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"))).toMatchObject({ report: null, reason: "measure-failed" });
    } finally {
      vi.stubEnv("LOXAIC_FAKE_FIT", "");
    }
  });

  it("cannot measure without a build, and says so", () => {
    expect(weightStatus(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"), null)).toEqual({ report: null, pending: false, reason: "no-runtime" });
  });
});


describe("a header nobody chose to download", () => {
  it("is checked by Loxaic's own reader first, and a malformed one never reaches llama.cpp", async () => {
    vi.stubEnv("LOXAIC_FAKE_FIT", "fail");
    try {
      const status = await measureWeights(target(badRepo, ["Crafted-Q4_K_M.gguf"], "Q4_K_M"));
      // invalid-header, not the fake tool's measure-failed: it never ran.
      expect(status).toMatchObject({ report: null, reason: "invalid-header" });
    } finally {
      vi.stubEnv("LOXAIC_FAKE_FIT", "");
    }
  });

  it("asks for a small first read, so a table-only part costs a few KB", async () => {
    const split = target(repo, ["UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00001-of-00002.gguf", "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00002-of-00002.gguf"], "UD-Q4_K_XL");
    await measureWeights(split);
    expect(sent.get(`${repo}/UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00002-of-00002.gguf`)).toBeLessThanOrEqual(64 * 1024);
  });

  it("is not measured where there is no sandbox until an admin asks", async () => {
    vi.stubEnv("LOXAIC_TEST_FIT_SANDBOX", "none");
    const t = target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M");
    expect(weightStatus(t)).toEqual({ report: null, pending: false, reason: "not-sandboxed" });
    expect(await measureWeights(t)).toEqual({ report: null, pending: false, reason: "not-sandboxed" });
    expect(reads.size).toBe(0);
    expect((await measureWeights(t, { consent: true })).report).toEqual({ deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB });
  });

  it("is the admin's choice once downloaded: measured with no sandbox too", async () => {
    vi.stubEnv("LOXAIC_TEST_FIT_SANDBOX", "none");
    const t = target(repo, ["Tabled-F16.gguf"], "F16", true);
    const file = modelFilePath(repo, REV, "Tabled-F16.gguf");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, tooBig.header);
    truncateSync(file, tooBig.size);
    expect((await measureWeights(t)).report).toEqual({ deviceBytes: 6000 * MIB, hostBytes: 20 * MIB });
  });

  it("tries the sparse-file probe again after an error rather than keeping the error", async () => {
    // A file where the stub directory should be: the probe cannot be made.
    rmSync(fitStubsDir(), { recursive: true, force: true });
    writeFileSync(fitStubsDir(), "in the way");
    const t = target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M");
    expect((await measureWeights(t)).reason).toBe("measure-failed");
    rmSync(fitStubsDir(), { force: true });
    __resetWeightReportForTest();
    // Not "no sparse files" for the rest of the process: asked again, it works.
    expect((await measureWeights(t)).report).toEqual({ deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB });
  });
});

describe("the sandbox", () => {
  it("classifies a refusal about the file as a passing failure, and one about the model as the build's", () => {
    expect(failedRun("E llama_model_load: error loading model: unknown model architecture: 'x'\n", "")).toMatchObject({ reason: "cannot-load" });
    // A missing file, as b12930's llama-fit-params says it: only gguf's line
    // names the cause.
    const missing = [
      "0.00.182.916 E gguf_init_from_file: failed to open GGUF file 'C:/nonexistent/x.gguf' (No such file or directory)",
      "0.00.183.478 E llama_model_load: error loading model: llama_model_loader: failed to load model from C:/nonexistent/x.gguf",
      "0.00.183.486 E llama_model_load_from_file_impl: failed to load model",
      "",
    ].join("\n");
    expect(failedRun(missing, "")).toMatchObject({ reason: "measure-failed" });
    expect(sidecarOutcome(`status 1\n\n--- stderr\n${missing}`)).toMatchObject({ reason: "measure-failed" });
    expect(failedRun("E llama_model_load: error loading model: tensor 'a' data is not within the file bounds\n", "")).toMatchObject({ reason: "measure-failed" });
  });

  it.runIf(process.platform === "darwin")("on macOS: no network, no writes, no other programs, nothing in the home directory but what it is given", async () => {
    const run = (bin: string, args: string[], readDirs: string[]) => {
      const c = sandboxedCommand("sandbox-exec", bin, args, readDirs);
      return new Promise<{ code: number | null; out: string }>((resolve) => {
        execFile(c.cmd, c.args, { timeout: 10_000 }, (err, stdout, stderr) => {
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` });
        });
      });
    };
    const allowed = mkdtempSync(path.join(os.tmpdir(), "loxaic-sbx-"));
    writeFileSync(path.join(allowed, "f"), "x");
    // Reading what it is given works.
    expect((await run("/bin/cat", [path.join(allowed, "f")], [allowed])).out).toBe("x");
    // Writing anywhere does not.
    expect((await run("/usr/bin/touch", [path.join(allowed, "g")], [allowed])).code).not.toBe(0);
    expect(existsSync(path.join(allowed, "g"))).toBe(false);
    // Nor does listing the home directory.
    expect((await run("/bin/ls", [os.homedir()], [allowed])).code).not.toBe(0);
    // Nor reaching the network.
    const server = createServer((_q, r) => { r.end("reached"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const net = await run("/usr/bin/curl", ["-s", "-m", "3", `http://127.0.0.1:${String(port)}/`], [allowed]);
    server.close();
    expect(net.out).not.toContain("reached");
    rmSync(allowed, { recursive: true, force: true });
  });

  it("refuses a path it cannot quote into a profile", () => {
    expect(() => sandboxedCommand("sandbox-exec", "/bin/cat", [], ['/tmp/a"b'])).toThrow(/quoted/);
  });
});

describe("reading a header", () => {
  it("finds the same header and tensors over ranged reads as in the file itself", async () => {
    const file = path.join(dir, "local-copy.gguf");
    writeFileSync(file, single.header);
    truncateSync(file, single.size);
    const fh = await open(file, "r");
    try {
      const local = await readHeaderSpan(fileSource(fh, single.size));
      const remote = await readHeaderSpan(remoteSource(repo, REV, "Tabled-Q4_K_M.gguf", single.size));
      expect(remote).toEqual(local);
      expect(local.dataStart).toBe(single.header.length);
      expect(local.tensors.map((t) => t.name)).toEqual(["token_embd.weight", "per_layer_token_embd.weight", "blk.0.ffn_up.weight"]);
    } finally {
      await fh.close();
    }
  });
});

describe("measuring a downloaded model", () => {
  it("measures its own files where they are", async () => {
    const t = target(repo, ["Tabled-F16.gguf"], "F16", true);
    const file = modelFilePath(repo, REV, "Tabled-F16.gguf");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, tooBig.header);
    // A file cut short is refused by llama.cpp's bounds check, as a real
    // truncated download would be — what a stub not grown to size would get.
    // That is the file's trouble, not the build's: tried again, never "this
    // build cannot load it".
    expect(await measureWeights(t)).toMatchObject({ reason: "measure-failed" });
    // A finished download clears what failed before.
    forgetWeights(t);
    expect(weightStatus(t).reason).toBeNull();
    truncateSync(file, tooBig.size);
    expect((await measureWeights(t)).report).toEqual({ deviceBytes: 6000 * MIB, hostBytes: 20 * MIB });
    expect(reads.size).toBe(0);
  });
});

describe("the fit it gives", () => {
  it("counts llama.cpp's GPU figure when measured, the whole file as an estimate when not", () => {
    const measured = { status: { report: { deviceBytes: 1000 * MIB, hostBytes: 4020 * MIB }, pending: false, reason: null }, fileBytes: single.size, projectorBytes: 50 * MIB };
    expect(weightBytesFor(measured, false)).toBe(1050 * MIB);
    // On the CPU every byte is in RAM.
    expect(weightBytesFor(measured, true)).toBe(5070 * MIB);
    const unmeasured = { ...measured, status: { report: null, pending: true, reason: null } };
    expect(weightBytesFor(unmeasured, false)).toBe(single.size + 50 * MIB);
    // Measured with no device (a sidecar that sees no GPU): all of it is in
    // RAM, whatever this server thinks it has.
    expect(weightBytesFor({ ...measured, status: { ...measured.status, report: { deviceBytes: 0, hostBytes: 5020 * MIB, allOnHost: true } } }, false)).toBe(5070 * MIB);
    const memory = 8192 * MIB;
    expect(estimateFit({ weightBytes: weightBytesFor(measured, false), memoryBytes: memory, cpu: false }).label).toBe("will-fit");
    expect(estimateFit({ weightBytes: weightBytesFor(unmeasured, false), memoryBytes: memory, cpu: false }).label).toBe("wont-fit");
  });
});

describe("the routes", () => {
  async function details() {
    const res = await app.inject({ method: "GET", url: `/v1/admin/local-models/hf/details?repo=${encodeURIComponent(repo)}` });
    expect(res.statusCode).toBe(200);
    return res.json<{
      files: { quants: { quant: string; fit: { label: string; weightsBasis?: string; pending?: boolean; weightsReason?: string } }[] };
      bestFit: string;
    }>();
  }

  it("labels each quant by its file size, said to be an estimate, until llama.cpp has measured it", async () => {
    const first = await details();
    const q4 = first.files.quants.find((q) => q.quant === "Q4_K_M");
    expect(q4?.fit).toMatchObject({ label: "wont-fit", weightsBasis: "estimate", pending: true });
    const until = Date.now() + 15_000;
    let latest = first;
    while (latest.files.quants.some((q) => q.fit.pending) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      latest = await details();
    }
    const byQuant = Object.fromEntries(latest.files.quants.map((q) => [q.quant, q.fit]));
    expect(byQuant.Q4_K_M).toMatchObject({ label: "will-fit", weightsBasis: "measured" });
    expect(byQuant.Q4_K_M.pending).toBeUndefined();
    expect(byQuant["UD-Q4_K_XL"]).toMatchObject({ label: "will-fit", weightsBasis: "measured" });
    expect(byQuant.F16).toMatchObject({ label: "wont-fit", weightsBasis: "measured" });
    expect(latest.bestFit).toBe("will-fit");
  });

  it("labels a search result by its measured quants once there are any, by an estimate before", async () => {
    const search = async () =>
      (await app.inject({ method: "GET", url: "/v1/admin/local-models/hf/search?q=Tabled" })).json<{ results: { repo: string; fit: string; fitBasis?: string }[] }>()
        .results[0];
    // 60e9 parameters at ~0.6 bytes each against 8192 MiB: the estimate says no.
    expect(await search()).toMatchObject({ repo, fit: "wont-fit", fitBasis: "estimate" });
    await measureWeights(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"));
    expect(await search()).toMatchObject({ repo, fit: "will-fit", fitBasis: "measured" });
  });

  it("asks HuggingFace for a repo's details once while the sheet polls", async () => {
    __clearRepoDetailsCacheForTest();
    apiAsks = 0;
    await details();
    const once = apiAsks;
    expect(once).toBeGreaterThan(0);
    await details();
    await details();
    expect(apiAsks).toBe(once);
  });

  it("tells only an admin why a model could not be measured, in llama.cpp's words", async () => {
    vi.stubEnv("LOXAIC_FAKE_FIT", "cannot-load");
    try {
      const row = { id: `${repo}:F16`, repo, revision: REV, quant: "F16", files: [{ path: "Tabled-F16.gguf", size: tooBig.size, sha256: null }], mmproj: null, mtpHead: null, meta: {}, loadSettings: {}, contextStages: null, activeStage: 0 };
      const file = modelFilePath(repo, REV, "Tabled-F16.gguf");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, tooBig.header);
      truncateSync(file, tooBig.size);
      await measureWeights(target(repo, ["Tabled-F16.gguf"], "F16", true));
      const admin = await stageInfo({ row: row as never, isAdmin: true });
      expect(admin.stages[0].fit).toMatchObject({ weightsReason: "cannot-load", weightsDetail: "unknown pre-tokenizer type: 'fake'" });
      const user = await stageInfo({ row: row as never, isAdmin: false });
      expect(user.stages[0].fit.weightsReason).toBeUndefined();
      expect(user.stages[0].fit.weightsDetail).toBeUndefined();
      expect(user.stages[0].fit.weightsBasis).toBe("estimate");
    } finally {
      vi.stubEnv("LOXAIC_FAKE_FIT", "");
    }
  });

  it("never lets one measured quant hide that the 4-bit estimate is better", async () => {
    searchParams = 1e9;
    await measureWeights(target(repo, ["Tabled-F16.gguf"], "F16"));
    const r = (await app.inject({ method: "GET", url: "/v1/admin/local-models/hf/search?q=Tabled" })).json<{ results: { fit: string; fitBasis?: string }[] }>().results[0];
    // Only the F16 is measured, and it does not fit; a 1B model's 4-bit
    // quant does, and that is what the row says — as an estimate.
    expect(r).toMatchObject({ fit: "will-fit", fitBasis: "estimate" });
  });

  it("measures a repo's quants on request where there is no sandbox", async () => {
    vi.stubEnv("LOXAIC_TEST_FIT_SANDBOX", "none");
    const first = await details();
    const q4 = first.files.quants.find((q) => q.quant === "Q4_K_M");
    expect(q4?.fit).toMatchObject({ weightsBasis: "estimate", weightsReason: "not-sandboxed" });
    expect(reads.size).toBe(0);
    const res = await app.inject({ method: "POST", url: "/v1/admin/local-models/hf/measure", payload: { repo } });
    expect(res.statusCode).toBe(202);
    const until = Date.now() + 15_000;
    let latest = await details();
    while (latest.files.quants.some((q) => q.fit.weightsBasis !== "measured") && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      latest = await details();
    }
    expect(latest.files.quants.find((q) => q.quant === "Q4_K_M")?.fit).toMatchObject({ label: "will-fit", weightsBasis: "measured" });
  });

  it("does not wait for llama.cpp when the file size already fits", async () => {
    // The file size is an upper bound on what goes to the GPU: nothing a
    // measurement says could turn a fit into a refusal.
    readDelayMs = 5000;
    const started = Date.now();
    const ok = await app.inject({ method: "POST", url: "/v1/admin/local-models/downloads", payload: { repo, quant: "Q2_K" } });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(reads.get(`${repo}/Tabled-Q2_K.gguf`)).toBeUndefined();
  });

  it("lets a download through on llama.cpp's figure, and refuses on the file size only as an estimate", async () => {
    const ok = await app.inject({ method: "POST", url: "/v1/admin/local-models/downloads", payload: { repo, quant: "Q4_K_M" } });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json<{ fit: { label: string; weightsBasis: string } }>().fit).toMatchObject({ label: "will-fit", weightsBasis: "measured" });
    vi.stubEnv("LOXAIC_FAKE_FIT", "fail");
    __resetWeightReportForTest();
    try {
      const refused = await app.inject({ method: "POST", url: "/v1/admin/local-models/downloads", payload: { repo, quant: "UD-Q4_K_XL" } });
      expect(refused.statusCode).toBe(422);
      expect(refused.json<{ error: string }>().error).toMatch(/^Estimated from the file size/);
    } finally {
      vi.stubEnv("LOXAIC_FAKE_FIT", "");
    }
    expect(existsSync(fitStubsDir()) ? readdirSync(fitStubsDir()).filter((f) => !f.startsWith("probe")) : []).toEqual([]);
    expect(readFileSync(fitCachePath(), "utf8")).toContain(`${repo}@${REV}:Q4_K_M`);
  });
});
