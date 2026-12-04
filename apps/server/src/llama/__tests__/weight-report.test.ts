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
import { __resetRouterForTest, __setHardwareForTest, ensureRuntime, fitToolContext, loadRefusal, sidecarOutcome } from "../router.ts";
import {
  __resetWeightReportForTest,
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
 * file against a GPU with 4096 MiB free: the file size says it cannot fit. */
const DEVICES = "FAKE0: Fake GPU (4096 MiB, 4096 MiB free)";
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
const files: Partial<Record<string, Partial<Record<string, { header: Buffer; size: number }>>>> = {
  [repo]: {
    "Tabled-Q4_K_M.gguf": single,
    "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00001-of-00002.gguf": splitFirst,
    "UD-Q4_K_XL/Tabled-UD-Q4_K_XL-00002-of-00002.gguf": splitSecond,
    "Tabled-F16.gguf": tooBig,
    "Tabled-Q2_K.gguf": small,
  },
  [hugeRepo]: { "Hugehead-Q4_K_M.gguf": hugeHeader },
};

let hf: Server;
/** Ranged reads, by `repo/path`. */
const reads = new Map<string, number>();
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
      res.end(JSON.stringify([{ id: repo, author: "tester", gguf: { total: 60e9 } }]));
      return;
    }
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

beforeEach(() => {
  __resetWeightReportForTest();
  rmSync(fitCachePath(), { force: true });
  reads.clear();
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
    expect(reads.get(`${hugeRepo}/Hugehead-Q4_K_M.gguf`)).toBe(MAX_HEADER_BYTES / (4 * MIB));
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
    expect(await measureWeights(t)).toMatchObject({ reason: "cannot-load", detail: expect.stringMatching(/not within the file bounds/) as unknown });
    __resetWeightReportForTest();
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
    const memory = 4096 * MIB;
    expect(estimateFit({ weightBytes: weightBytesFor(measured, false), memoryBytes: memory, cpu: false }).label).toBe("will-fit");
    expect(estimateFit({ weightBytes: weightBytesFor(unmeasured, false), memoryBytes: memory, cpu: false }).label).toBe("wont-fit");
  });
});

describe("the routes", () => {
  async function details() {
    const res = await app.inject({ method: "GET", url: `/v1/admin/local-models/hf/details?repo=${encodeURIComponent(repo)}` });
    expect(res.statusCode).toBe(200);
    return res.json<{
      files: { quants: { quant: string; fit: { label: string; weightsBasis?: string; pending?: boolean } }[] };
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
    // 60e9 parameters at ~0.6 bytes each against 4096 MiB: the estimate says no.
    expect(await search()).toMatchObject({ repo, fit: "wont-fit", fitBasis: "estimate" });
    await measureWeights(target(repo, ["Tabled-Q4_K_M.gguf"], "Q4_K_M"));
    expect(await search()).toMatchObject({ repo, fit: "will-fit", fitBasis: "measured" });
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
