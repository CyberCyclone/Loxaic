import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { v4 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, eq, sql } from "@loxaic/db";
import { localModels, user } from "@loxaic/db/schema";
import { getLocalModelRow, invalidateLocalModelCache, mtpFitInput, type LocalModelMeta } from "../catalog.ts";
import {
  THINKING_PARSE_VERSION,
  backfillHeaderFacts,
  cancelDownload,
  DownloadError,
  liveHeadBytesDone,
  onMtpHeadSettled,
  pauseDownload,
  queueDownload,
  queueMtpHead,
  removeFiles,
  removeMtpHead,
  resumeDownload,
  startDownloadQueue,
  staleThinking,
  stopDownloads,
} from "../downloads.ts";
import { groupQuants, searchModels } from "../hf.ts";
import { modelFilePath } from "../paths.ts";
import { buildGguf, denseModel } from "./gguf-fixture.ts";

/**
 * Downloads from a mock HuggingFace (`HF_ENDPOINT`): verified against the
 * LFS sha256, resumable with Range, cancellable, and the GGUF header read into
 * the row once the file is whole.
 */

const dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-dl-"));
const host = `test-dl-${uuid()}`;
const userId = `test-dl-user-${uuid()}`;
const repo = `tester/Mini-${uuid().slice(0, 6)}-GGUF`;
const REV = "a".repeat(40);

// Big enough that a throttled download can be paused part-way.
const good = denseModel(3 * 1024 * 1024);
const goodSha = createHash("sha256").update(good).digest("hex");
const slow = denseModel(4 * 1024 * 1024);
const slowSha = createHash("sha256").update(slow).digest("hex");

interface FileSpec {
  body: Buffer;
  sha: string;
  /** Served 64 KB every 20 ms, so it can be paused part-way. */
  slow?: boolean;
  /** Sends one chunk and then nothing, holding the connection open. */
  stall?: boolean;
  /** Sends its headers and then nothing, holding the connection open. */
  silent?: boolean;
  /** The size the tree reports, when it differs from what is served. */
  declared?: number;
  /** Served this many bytes every 20 ms per request. */
  trickle?: number;
  /** Only a request from the first byte trickles; the others are served at once. */
  slowFirst?: boolean;
  /** Answers every request 200 with the whole file, as a server without Range. */
  noRange?: boolean;
  /** Sends from the asked start to the end of the file, whatever end was asked. */
  overserve?: boolean;
  /** Redirected to another origin to be served, as huggingface.co hands off to its CDN. */
  viaCdn?: boolean;
  /** Labels a range's bytes as starting one byte later than they do. */
  mislabel?: boolean;
  /** Every response that reaches this byte of the file ends cleanly there. */
  cutAt?: number;
  /** The first response that reaches this byte of the file drops its connection there. */
  resetAt?: number;
  /** Every response ends cleanly after this many bytes. */
  cutEvery?: number;
  /** Its first requests are answered with these statuses, in order. */
  errors?: number[];
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const small = denseModel(256 * 1024);
const projector = denseModel(2 * 1024 * 1024);
const visionRepo = `tester/Vision-${uuid().slice(0, 6)}-GGUF`;

/** Qwen4's chat template, in miniature: the effort is validated against
 * exactly 'xhigh', 'high', 'low' and 'off', and `enable_thinking` is read
 * beside it — the shape whose old parse left the picker with Off/Low/High and
 * sent "high" for its top effort. */
const QWEN4_TEMPLATE = [
  "{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}",
  "    {{- raise_exception('Unexpected reasoning effort') -}}",
  "{%- endif -%}",
  "{%- if enable_thinking is not none and not enable_thinking -%}{%- set reasoning_effort = 'off' -%}{%- endif -%}",
  "{{- 'Reasoning effort is set to ' ~ (reasoning_effort | default('high')) ~ '.' -}}",
].join(String.fromCharCode(10));
const qwen4Repo = `tester/Qwenny-${uuid().slice(0, 6)}-GGUF`;
const qwen4Body = buildGguf([
  ["general.architecture", { type: "str", v: "qwen4" }],
  ["qwen4.block_count", { type: "u32", v: 28 }],
  ["qwen4.context_length", { type: "u32", v: 40960 }],
  ["tokenizer.chat_template", { type: "str", v: QWEN4_TEMPLATE }],
]);

/** A head file: `arch`'s keys, one nextn layer and its tensors. */
function headFile(arch: string, opts: { shared?: boolean; pad?: number } = {}): Buffer {
  return buildGguf(
    [
      ["general.architecture", { type: "str", v: arch }],
      [`${arch}.block_count`, { type: "u32", v: 29 }],
      [`${arch}.nextn_predict_layers`, { type: "u32", v: 1 }],
      ...(opts.shared ? [[`${arch}.nextn_shared_target_tensors`, { type: "bool", v: true }] as [string, { type: "bool"; v: boolean }]] : []),
    ],
    opts.pad ?? 0,
    ["token_embd.weight", "blk.28.nextn.eh_proj.weight", "blk.28.nextn.enorm.weight"],
  );
}
const mtpRepo = `tester/Heady-${uuid().slice(0, 6)}-GGUF`;
const head = headFile("qwen3", { pad: 2 * 1024 * 1024 });
const otherArchHead = headFile("llama");
const sharedHead = headFile("qwen3", { shared: true });
const notAHead = denseModel(64 * 1024);

/** A drafter model with blocks of its own, all of them reading the model's
 * cache, and top-level nextn projections: the layout of Gemma 4's
 * `MTP/mtp-gemma-4-*.gguf` (`gemma4-assistant`). */
function drafterFile(arch: string): Buffer {
  return buildGguf(
    [
      ["general.architecture", { type: "str", v: arch }],
      [`${arch}.block_count`, { type: "u32", v: 4 }],
      [`${arch}.nextn_predict_layers`, { type: "u32", v: 4 }],
      [`${arch}.attention.head_count`, { type: "u32", v: 16 }],
      [`${arch}.attention.head_count_kv`, { type: "u32s", v: [8, 8, 8, 1] }],
      [`${arch}.attention.key_length`, { type: "u32", v: 512 }],
      [`${arch}.attention.value_length`, { type: "u32", v: 512 }],
      [`${arch}.attention.shared_kv_layers`, { type: "u32", v: 4 }],
    ],
    0,
    ["token_embd.weight", "blk.0.attn_q.weight", "blk.3.attn_q.weight", "output_norm.weight", "nextn.post_projection.weight", "nextn.pre_projection.weight"],
  );
}
/** An `-assistant` head llama.cpp has no pairing for. */
const strayDrafter = drafterFile("qwen3-assistant");

/** A Gemma 4 model and its drafter head. */
const gemmaRepo = `tester/Gemmy-${uuid().slice(0, 6)}-GGUF`;
const gemmaModel = buildGguf([
  ["general.architecture", { type: "str", v: "gemma4" }],
  ["gemma4.block_count", { type: "u32", v: 48 }],
]);
const gemmaDrafter = drafterFile("gemma4-assistant");

/** Large enough, with the minimum range lowered to 256 KB, to be split over
 * four connections. */
const parRepo = `tester/Par-${uuid().slice(0, 6)}-GGUF`;
const par = denseModel(3 * 1024 * 1024);
const parSha = sha256(par);

const embRepo = `tester/Emb-${uuid().slice(0, 6)}-GGUF`;
const embedded = headFile("qwen3", { pad: 128 * 1024 });

/** A split model whose head's tensors are in its last part, its first part
 * holding keys only (Unsloth's split layout: GLM-5.3-Flash, Ornith-1.5). */
const splitRepo = `tester/Split-${uuid().slice(0, 6)}-GGUF`;
const splitFirst = buildGguf([
  ["general.architecture", { type: "str", v: "qwen3" }],
  ["qwen3.block_count", { type: "u32", v: 29 }],
  ["qwen3.nextn_predict_layers", { type: "u32", v: 1 }],
  ["split.count", { type: "u32", v: 2 }],
]);
const splitLast = buildGguf([["split.no", { type: "u32", v: 1 }]], 0, ["blk.27.attn_q.weight", "blk.28.nextn.eh_proj.weight"]);
const splitNoHead = buildGguf([["split.no", { type: "u32", v: 1 }]], 0, ["blk.27.attn_q.weight", "output.weight"]);

const repos: Partial<Record<string, Partial<Record<string, FileSpec>>>> = {
  // A model whose own file carries its head (Qwen3.8-27B's layout).
  [embRepo]: { "Emb-Q4_K_M.gguf": { body: embedded, sha: sha256(embedded) } },
  [gemmaRepo]: {
    "Gemmy-Q4_K_M.gguf": { body: gemmaModel, sha: sha256(gemmaModel) },
    "MTP/mtp-Gemmy-Q8_0.gguf": { body: gemmaDrafter, sha: sha256(gemmaDrafter) },
  },
  // The same keys either way; only one quant's second part holds the head.
  [splitRepo]: {
    "Q4_K_M/Split-Q4_K_M-00001-of-00002.gguf": { body: splitFirst, sha: sha256(splitFirst) },
    "Q4_K_M/Split-Q4_K_M-00002-of-00002.gguf": { body: splitLast, sha: sha256(splitLast) },
    "Q8_0/Split-Q8_0-00001-of-00002.gguf": { body: splitFirst, sha: sha256(splitFirst) },
    "Q8_0/Split-Q8_0-00002-of-00002.gguf": { body: splitNoHead, sha: sha256(splitNoHead) },
  },
  // A model with no head of its own, and the heads its repo publishes beside
  // it, the way unsloth's Qwen3.8-Flash-Next does.
  [mtpRepo]: {
    "Heady-Q4_K_M.gguf": { body: small, sha: sha256(small) },
    "Heady-Q8_0.gguf": { body: small, sha: sha256(small) },
    "MTP/mtp-Heady-Q8_0.gguf": { body: head, sha: sha256(head), slow: true },
    "MTP/mtp-Heady-shared-Q8_0.gguf": { body: sharedHead, sha: sha256(sharedHead) },
    "MTP/mtp-Other-Q4_0.gguf": { body: otherArchHead, sha: sha256(otherArchHead) },
    "MTP/mtp-Empty-Q4_0.gguf": { body: notAHead, sha: sha256(notAHead) },
    "MTP/mtp-Stray-Q8_0.gguf": { body: strayDrafter, sha: sha256(strayDrafter) },
    // Served whole, then fails its checksum: a download that throws.
    "MTP/mtp-Bad-Q4_0.gguf": { body: head, sha: "c".repeat(64) },
  },
  [repo]: {
    "Mini-Q4_K_M.gguf": { body: good, sha: goodSha },
    // Served with the right size but recorded under the wrong checksum.
    "Mini-Q5_K_M.gguf": { body: good, sha: "b".repeat(64) },
    "Mini-Q8_0.gguf": { body: slow, sha: slowSha, slow: true },
    // Declared smaller than it is: the response over-serves.
    "Mini-Q2_K.gguf": { body: good, sha: goodSha, declared: 1024 * 1024 },
    // Sends a little, then goes quiet without closing.
    "Mini-Q3_K_M.gguf": { body: good, sha: goodSha, stall: true },
    "Mini-Q4_1.gguf": { body: good, sha: goodSha, mislabel: true },
  },
  [parRepo]: {
    "Par-Q4_K_M.gguf": { body: par, sha: parSha },
    "Par-Q8_0.gguf": { body: par, sha: parSha, trickle: 8 * 1024 },
    "Par-Q6_K.gguf": { body: par, sha: parSha, trickle: 8 * 1024, slowFirst: true },
    "Par-Q5_K_M.gguf": { body: par, sha: parSha, noRange: true },
    "Par-Q3_K_M.gguf": { body: par, sha: parSha, viaCdn: true },
    "Par-Q2_K.gguf": { body: par, sha: parSha },
    "Par-IQ4_XS.gguf": { body: par, sha: parSha, overserve: true },
    "Par-IQ3_M.gguf": { body: par, sha: parSha, silent: true },
    // The tree says 1 MB; each range's Content-Range says the file is 3 MB.
    "Par-Q4_0.gguf": { body: par, sha: parSha, declared: 1024 * 1024 },
    "Par-Q4_1.gguf": { body: par, sha: parSha, mislabel: true },
    "Par-Q5_0.gguf": { body: par, sha: parSha, resetAt: 100 * 1024 },
    "Par-Q5_1.gguf": { body: par, sha: parSha, errors: [503] },
    "Par-Q3_K_S.gguf": { body: par, sha: parSha, errors: [403] },
    "Par-Q3_K_L.gguf": { body: par, sha: parSha, cutAt: 100 * 1024 },
    "Par-Q4_K_S.gguf": { body: par, sha: parSha, trickle: 8 * 1024 },
    "Par-IQ4_NL.gguf": { body: par, sha: parSha, cutEvery: 128 * 1024 },
  },
  // Two quants that share one vision projector.
  [visionRepo]: {
    "Vision-Q4_K_M.gguf": { body: small, sha: sha256(small) },
    "Vision-Q8_0.gguf": { body: small, sha: sha256(small) },
    "mmproj-F16.gguf": { body: projector, sha: sha256(projector), slow: true },
  },
  // A model whose chat template validates four effort words (Qwen4's).
  [qwen4Repo]: {
    "Qwenny-Q4_K_M.gguf": { body: qwen4Body, sha: sha256(qwen4Body) },
  },
};

let server: Server;
const rangeRequests: string[] = [];
const searches: string[] = [];
/** GETs of each file's bytes, by `repo/path`. */
const fetches = new Map<string, number>();
/** Bytes sent of each file, by `repo/path`. */
const served = new Map<string, number>();
/** Every request for a file's bytes, the CDN's included. */
const requests: { key: string; range: string | null; auth: boolean; cdn: boolean }[] = [];
let port = 0;
/** Files whose `resetAt` has dropped a connection already. */
const wasReset = new Set<string>();

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/models") {
      searches.push(url.search);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          { id: repo, author: "tester", downloads: 5, likes: 2, pipeline_tag: "text-generation", gguf: { total: 1e9 } },
          { id: "tester/image-GGUF", pipeline_tag: "text-to-image" },
        ]),
      );
      return;
    }
    const info = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (info && repos[info[1]]) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: info[1], sha: REV }));
      return;
    }
    const tree = /^\/api\/models\/([^/]+\/[^/]+)\/tree\//.exec(url.pathname);
    if (tree && repos[tree[1]]) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          Object.entries(repos[tree[1]] ?? {}).map(([p, f]) => {
            const size = f?.declared ?? f?.body.length;
            return { type: "file", path: p, size, lfs: { oid: f?.sha, size } };
          }),
        ),
      );
      return;
    }
    const resolve = /^\/(cdn\/)?([^/]+\/[^/]+)\/(?:resolve\/[0-9a-f]+\/)?(.+)$/.exec(url.pathname);
    const cdn = url.pathname.startsWith("/cdn/");
    if (resolve && (cdn || url.pathname.includes("/resolve/"))) {
      const filePath = decodeURIComponent(resolve[3]);
      const key = `${resolve[2]}/${filePath}`;
      const f = repos[resolve[2]]?.[filePath];
      if (!f) {
        res.writeHead(404);
        res.end();
        return;
      }
      requests.push({ key, range: req.headers.range ?? null, auth: req.headers.authorization !== undefined, cdn });
      if (f.viaCdn && !cdn) {
        // Another origin (localhost, not 127.0.0.1), as the CDN is.
        res.writeHead(302, { location: `http://localhost:${String(port)}/cdn/${resolve[2]}/${resolve[3]}` });
        res.end();
        return;
      }
      fetches.set(key, (fetches.get(key) ?? 0) + 1);
      const status = f.errors?.[(fetches.get(key) ?? 0) - 1];
      if (status !== undefined) {
        res.writeHead(status);
        res.end();
        return;
      }
      const range = f.noRange ? null : /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] && !f.overserve ? Number(range[2]) + 1 : f.body.length;
      if (range) rangeRequests.push(req.headers.range ?? "");
      const labelled = f.mislabel ? start + 1 : start;
      res.writeHead(range ? 206 : 200, range && !f.overserve ? { "content-range": `bytes ${String(labelled)}-${String(end - 1)}/${String(f.body.length)}` } : {});
      const body = f.body.subarray(start, end);
      const send = (b: Buffer) => {
        served.set(key, (served.get(key) ?? 0) + b.length);
        return res.write(b);
      };
      if (f.stall) {
        send(body.subarray(0, 64 * 1024));
        return;
      }
      if (f.silent) {
        res.flushHeaders();
        return;
      }
      if (f.cutEvery !== undefined) {
        const head = body.subarray(0, f.cutEvery);
        served.set(key, (served.get(key) ?? 0) + head.length);
        res.end(head);
        return;
      }
      const cut = f.cutAt ?? (wasReset.has(key) ? undefined : f.resetAt);
      if (cut !== undefined && cut >= start && cut < end) {
        const head = body.subarray(0, cut - start);
        served.set(key, (served.get(key) ?? 0) + head.length);
        if (f.cutAt !== undefined) {
          res.end(head);
          return;
        }
        wasReset.add(key);
        // Dropped once what came before it has reached the socket.
        res.write(head, () => { res.destroy(); });
        return;
      }
      // 64 KB every 20 ms for `slow`: slow enough to pause mid-file.
      const per = f.trickle ?? (f.slow ? 64 * 1024 : 0);
      if (per === 0 || (f.slowFirst && start !== 0)) {
        send(body);
        res.end();
        return;
      }
      let at = 0;
      const tick = setInterval(() => {
        if (res.destroyed) {
          clearInterval(tick);
          return;
        }
        const next = body.subarray(at, at + per);
        at += next.length;
        if (next.length === 0) {
          clearInterval(tick);
          res.end();
        } else send(next);
      }, 20);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
  vi.stubEnv("HF_ENDPOINT", `http://127.0.0.1:${String(port)}`);
  vi.stubEnv("LLAMA_DIR", dir);
  vi.stubEnv("LOXAIC_INSTANCE_ID", host);
  await db.insert(user).values({ id: userId, name: userId, email: `${userId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
  startDownloadQueue(() => undefined);
});

afterAll(async () => {
  await stopDownloads();
  await db.delete(localModels).where(eq(localModels.hostId, host));
  await db.delete(user).where(eq(user.id, userId));
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => { r(); }));
  rmSync(dir, { recursive: true, force: true });
});

async function until(id: string, pred: (s: string | undefined) => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    invalidateLocalModelCache();
    const row = await getLocalModelRow(id);
    if (pred(row?.status)) return row;
    if (Date.now() > end) throw new Error(`timed out; status ${String(row?.status)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("HuggingFace search", () => {
  it("splits publisher/name into both filters and drops non-chat pipelines", async () => {
    const results = await searchModels({ q: "tester/mini" });
    expect(searches.at(-1)).toContain("author=tester");
    expect(searches.at(-1)).toContain("search=mini");
    expect(results.map((r) => r.repo)).toEqual([repo]);
    expect(results[0]).toMatchObject({ publisher: "tester", downloads: 5, likes: 2, params: 1e9 });
  });
});

describe("downloads", () => {
  it("downloads, verifies and reads the GGUF header — but does not enable the model", async () => {
    const row = await queueDownload({ repo, quant: "Q4_K_M" }, userId);
    expect(row.status).toBe("queued");
    const done = await until(row.id, (s) => s === "ready");
    expect(done?.enabled).toBe(false);
    expect(done?.meta).toMatchObject({ architecture: "qwen3", nLayers: 28, nCtxTrain: 40960 });
    expect(statSync(modelFilePath(repo, REV, "Mini-Q4_K_M.gguf")).size).toBe(good.length);
    expect(existsSync(`${modelFilePath(repo, REV, "Mini-Q4_K_M.gguf")}.part`)).toBe(false);
  });

  it("reads the attention layout of a model downloaded before it was recorded, once", async () => {
    const id = `${repo}:Q4_K_M`;
    const read = async () => {
      invalidateLocalModelCache();
      const r = await getLocalModelRow(id);
      if (!r) throw new Error("row missing");
      return r;
    };
    // As a row from before the shape was read: no `shape` key at all.
    const { shape: _drop, ...older } = (await read()).meta as Record<string, unknown>;
    await db.update(localModels).set({ meta: older }).where(eq(localModels.id, id));
    expect(await backfillHeaderFacts([await read()])).toBe(1);
    // The fixture describes no attention heads, so it is stored as read-and-
    // absent (null), and the next boot does not read the file again.
    const after = await read();
    expect(after.meta).toMatchObject({ nLayers: 28, shape: null, thinking: null });
    expect(await backfillHeaderFacts([after])).toBe(0);
  });

  it("reads the thinking control of a model downloaded before it was recorded", async () => {
    const id = `${repo}:Q4_K_M`;
    invalidateLocalModelCache();
    const row = await getLocalModelRow(id);
    if (!row) throw new Error("row missing");
    // As a row from before the template was read: `shape` known, no `thinking`.
    const { thinking: _drop, ...older } = row.meta as Record<string, unknown>;
    await db.update(localModels).set({ meta: older }).where(eq(localModels.id, id));
    invalidateLocalModelCache();
    const before = await getLocalModelRow(id);
    if (!before) throw new Error("row missing");
    expect(await backfillHeaderFacts([before])).toBe(1);
    invalidateLocalModelCache();
    // The fixture carries no chat template: read, and found to take no level.
    expect((await getLocalModelRow(id))?.meta).toMatchObject({ thinking: null, thinkingVersion: THINKING_PARSE_VERSION });
  });

  it("offers a Qwen4 template's own words, and re-reads a control from an older parse", async () => {
    const id = `${qwen4Repo}:Q4_K_M`;
    const row = await queueDownload({ repo: qwen4Repo, quant: "Q4_K_M" }, userId);
    const done = await until(row.id, (s) => s === "ready");
    if (!done) throw new Error("row never ready");
    // The download read the template with the current parse: every word at
    // its own level, the template's own word on the wire.
    expect(done.meta).toMatchObject({
      thinking: {
        levels: ["None", "Low", "High", "Xhigh"],
        wire: { None: "off", Low: "low", High: "high", Xhigh: "xhigh" },
        takesToggle: true,
      },
      thinkingVersion: THINKING_PARSE_VERSION,
    });

    // As a row the old parse stored: Off/Low/High, "high" where the top
    // effort was asked, and no version key at all. The next boot re-reads it.
    const { thinkingVersion: _noVersion, ...rest } = done.meta as Record<string, unknown>;
    const stale = {
      ...rest,
      thinking: { levels: ["None", "Low", "High"], toggle: false, dialect: "llama", wire: { None: "none", Low: "low", High: "high" } },
    };
    await db.update(localModels).set({ meta: stale }).where(eq(localModels.id, id));
    invalidateLocalModelCache();
    const before = await getLocalModelRow(id);
    if (!before) throw new Error("row missing");
    expect(staleThinking(before.meta as LocalModelMeta)).toBe(true);
    expect(await backfillHeaderFacts([before])).toBe(1);
    invalidateLocalModelCache();
    const after = await getLocalModelRow(id);
    if (!after) throw new Error("row missing");
    expect(after.meta).toMatchObject({
      thinking: {
        levels: ["None", "Low", "High", "Xhigh"],
        wire: { None: "off", Low: "low", High: "high", Xhigh: "xhigh" },
      },
      thinkingVersion: THINKING_PARSE_VERSION,
    });
    // And the current version is not re-read again.
    const current = after;
    expect(staleThinking(current.meta as LocalModelMeta)).toBe(false);
    expect(await backfillHeaderFacts([current])).toBe(0);
  });

  it("does not read a file it could not read again on the next boot", async () => {
    const id = `${repo}:Q4_K_M`;
    const read = async () => {
      invalidateLocalModelCache();
      const r = await getLocalModelRow(id);
      if (!r) throw new Error("row missing");
      return r;
    };
    const { shape: _drop, ...older } = (await read()).meta as Record<string, unknown>;
    await db.update(localModels).set({ meta: older }).where(eq(localModels.id, id));
    // The file is gone from under the row: the read fails.
    const broken = { ...(await read()), files: [{ path: "no-such-file.gguf", size: 1, sha256: null }] };
    expect(await backfillHeaderFacts([broken])).toBe(0);
    const after = await read();
    expect(after.meta).toMatchObject({ shape: null });
    // Recorded, so the retry is not made — a row with `shape` present is skipped.
    expect(Object.keys(after.meta as object)).toContain("shape");
  });

  it("keeps a stale thinking control on a file that cannot be read, and retries later", async () => {
    const id = `${qwen4Repo}:Q4_K_M`;
    const read = async () => {
      invalidateLocalModelCache();
      const r = await getLocalModelRow(id);
      if (!r) throw new Error("row missing");
      return r;
    };
    // The earlier test already downloaded this model; re-read its row. The
    // boot backfill (startDownloadQueue) has settled by now: it read the real
    // file and stored the current control, which this test then makes stale.
    const done = await read();
    // As a row the old parse stored: Off/Low/High, "high" where the top effort
    // was asked, and no version key. The file is gone from under the row, so
    // the read fails: the version must not be stamped over a control still to
    // correct, or the old words would be kept for good.
    const { thinkingVersion: _noVersion, ...rest } = done.meta as Record<string, unknown>;
    const stale = {
      ...rest,
      thinking: { levels: ["None", "Low", "High"], toggle: false, dialect: "llama", wire: { None: "none", Low: "low", High: "high" } },
    };
    await db.update(localModels).set({ meta: stale }).where(eq(localModels.id, id));
    const row = await read();
    const broken = { ...row, files: [{ path: "no-such-file.gguf", size: 1, sha256: null }] };
    expect(await backfillHeaderFacts([broken])).toBe(0);
    // The control was left as it was: not corrected (the file could not be
    // read) and not stamped (there was still a control to correct), so the
    // next boot with a readable disk re-reads it.
    const after = await read();
    expect(staleThinking(after.meta as LocalModelMeta)).toBe(true);
    expect((after.meta as Record<string, unknown>).thinkingVersion).toBeUndefined();
  });

  it("retries a control stored as none once its file can be opened, but not a file that is no GGUF", async () => {
    // An older parse found no levels here; this one does.
    const id = `${qwen4Repo}:Q4_K_M`;
    const current = async () => {
      invalidateLocalModelCache();
      const r = await getLocalModelRow(id);
      if (!r) throw new Error("row missing");
      return r;
    };
    const none = { ...((await current()).meta as Record<string, unknown>), thinking: null, thinkingVersion: THINKING_PARSE_VERSION - 1 };
    const file = modelFilePath(qwen4Repo, REV, "Qwenny-Q4_K_M.gguf");
    renameSync(file, `${file}.away`);
    try {
      await db.update(localModels).set({ meta: none }).where(eq(localModels.id, id));
      await backfillHeaderFacts([await current()]);
      expect(staleThinking((await current()).meta as LocalModelMeta)).toBe(true);
      // Read, and not a model: there is nothing to come back for.
      writeFileSync(file, "not a model");
      await backfillHeaderFacts([await current()]);
      expect((await current()).meta).toMatchObject({ thinking: null, thinkingVersion: THINKING_PARSE_VERSION });
    } finally {
      rmSync(file, { force: true });
      renameSync(`${file}.away`, file);
    }
    // The disk is back on the boot after the unopened one.
    await db.update(localModels).set({ meta: none }).where(eq(localModels.id, id));
    await backfillHeaderFacts([await current()]);
    expect((await current()).meta).toMatchObject({ thinking: { levels: ["None", "Low", "High", "Xhigh"] }, thinkingVersion: THINKING_PARSE_VERSION });
  });

  it("refuses the same model twice", async () => {
    await expect(queueDownload({ repo, quant: "Q4_K_M" }, userId)).rejects.toMatchObject({ status: 409 });
  });

  it("discards a file that does not match HuggingFace's checksum", async () => {
    const row = await queueDownload({ repo, quant: "Q5_K_M" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    expect(failed?.error).toMatch(/did not match HuggingFace's checksum/);
    expect(existsSync(modelFilePath(repo, REV, "Mini-Q5_K_M.gguf"))).toBe(false);
    expect(existsSync(`${modelFilePath(repo, REV, "Mini-Q5_K_M.gguf")}.part`)).toBe(false);
  });

  it("pauses mid-file and resumes from where it stopped", async () => {
    const row = await queueDownload({ repo, quant: "Q8_0" }, userId);
    await until(row.id, (s) => s === "downloading");
    const part = `${modelFilePath(repo, REV, "Mini-Q8_0.gguf")}.part`;
    const end = Date.now() + 10_000;
    while (!(existsSync(part) && statSync(part).size > 256 * 1024)) {
      if (Date.now() > end) throw new Error("no progress");
      await new Promise((r) => setTimeout(r, 20));
    }
    await pauseDownload(row.id);
    const paused = await until(row.id, (s) => s === "paused");
    expect(paused?.bytesDone).toBeGreaterThan(0);
    const partial = statSync(part).size;
    expect(partial).toBeLessThan(slow.length);

    await resumeDownload(row.id);
    await until(row.id, (s) => s === "ready", 20_000);
    expect(rangeRequests.some((r) => r.startsWith("bytes=") && Number(/\d+/.exec(r)?.[0]) > 0)).toBe(true);
    expect(statSync(modelFilePath(repo, REV, "Mini-Q8_0.gguf")).size).toBe(slow.length);
  });

  it("cancel removes the row and its files; a finished model must be deleted instead", async () => {
    const failedId = `${repo}:Q5_K_M`;
    expect(await cancelDownload(failedId)).toBe(true);
    invalidateLocalModelCache();
    expect(await getLocalModelRow(failedId)).toBeNull();
    await expect(cancelDownload(`${repo}:Q4_K_M`)).rejects.toBeInstanceOf(DownloadError);
  });

  it("aborts a transfer that sends more than its declared size, before it lands on disk", async () => {
    const row = await queueDownload({ repo, quant: "Q2_K" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    expect(failed?.error).toMatch(/larger than HuggingFace said/);
    const part = `${modelFilePath(repo, REV, "Mini-Q2_K.gguf")}.part`;
    expect(existsSync(part)).toBe(false);
    expect(existsSync(modelFilePath(repo, REV, "Mini-Q2_K.gguf"))).toBe(false);
  });

  it("gives up on a transfer that goes quiet, and says so", async () => {
    vi.stubEnv("LLAMA_DOWNLOAD_STALL_MS", "500");
    try {
      const row = await queueDownload({ repo, quant: "Q3_K_M" }, userId);
      const failed = await until(row.id, (s) => s === "failed");
      expect(failed?.error).toMatch(/sent nothing for 0.5 s/);
      // The part it did receive is kept, so Resume continues from it.
      expect(existsSync(`${modelFilePath(repo, REV, "Mini-Q3_K_M.gguf")}.part`)).toBe(true);
    } finally {
      vi.stubEnv("LLAMA_DOWNLOAD_STALL_MS", "");
    }
  });

  it("refuses a resumed stream labelled as starting somewhere other than where it was asked from", async () => {
    const prefix = 1024 * 1024;
    const target = modelFilePath(repo, REV, "Mini-Q4_1.gguf");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(`${target}.part`, good.subarray(0, prefix));
    const row = await queueDownload({ repo, quant: "Q4_1" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    expect(failed?.error).toBe(`HuggingFace answered bytes from ${String(prefix + 1)} when asked for ${String(prefix)}.`);
  });

  it("two quants sharing a vision projector download it once, and both finish", async () => {
    const a = await queueDownload({ repo: visionRepo, quant: "Q4_K_M", mmproj: "mmproj-F16.gguf" }, userId);
    const b = await queueDownload({ repo: visionRepo, quant: "Q8_0", mmproj: "mmproj-F16.gguf" }, userId);
    await until(a.id, (s) => s === "ready", 30_000);
    await until(b.id, (s) => s === "ready", 30_000);
    // The second row waited for the first's projector instead of opening the
    // same `.part` and interleaving into it.
    expect(fetches.get(`${visionRepo}/mmproj-F16.gguf`)).toBe(1);
    expect(statSync(modelFilePath(visionRepo, REV, "mmproj-F16.gguf")).size).toBe(projector.length);
  });

  it("never offers a file HuggingFace publishes no checksum for", () => {
    // Every GGUF on the Hub is an LFS object with an oid; one without is not
    // something this server will mmap and run on length alone.
    const { quants } = groupQuants([
      { type: "file", path: "m-Q4_K_M.gguf", size: 5, lfs: { oid: "a".repeat(64), size: 5 } },
      { type: "file", path: "m-Q8_0.gguf", size: 5 },
    ]);
    expect(quants.map((q) => q.quant)).toEqual(["Q4_K_M"]);
  });

  it("refuses a quant the repo does not have and a repo name that is not one", async () => {
    await expect(queueDownload({ repo, quant: "IQ1_S" }, userId)).rejects.toThrow(/not a quant/);
    await expect(queueDownload({ repo: "../../etc", quant: "Q4_K_M" }, userId)).rejects.toThrow(/not a HuggingFace repository/);
  });
});

describe("downloads over several connections", () => {
  const file = (quant: string) => modelFilePath(parRepo, REV, `Par-${quant}.gguf`);
  const asked = (quant: string) => requests.filter((r) => r.key === `${parRepo}/Par-${quant}.gguf` && !r.cdn && r.range !== null).map((r) => r.range ?? "");
  const startOf = (range: string) => Number(/bytes=(\d+)-/.exec(range)?.[1]);

  beforeAll(() => {
    vi.stubEnv("LLAMA_DOWNLOAD_CONNECTIONS", "4");
    vi.stubEnv("LLAMA_DOWNLOAD_MIN_RANGE_BYTES", String(256 * 1024));
  });
  afterAll(() => {
    vi.stubEnv("LLAMA_DOWNLOAD_CONNECTIONS", "");
    vi.stubEnv("LLAMA_DOWNLOAD_MIN_RANGE_BYTES", "");
  });

  it("fetches a large file as ranges over four connections, verifies it, and leaves no record behind", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q4_K_M" }, userId);
    await until(row.id, (s) => s === "ready");
    const ranges = asked("Q4_K_M");
    // Four closed ranges, each starting where the one before it ends (and
    // possibly more, if a connection finished early and took half of another).
    expect(ranges.slice(0, 4).map(startOf).sort((a, b) => a - b)).toEqual([0, 786432, 1572864, 2359296]);
    expect(ranges.every((r) => /^bytes=\d+-\d+$/.test(r))).toBe(true);
    expect(readFileSync(file("Q4_K_M")).equals(par)).toBe(true);
    expect(existsSync(`${file("Q4_K_M")}.part`)).toBe(false);
    expect(existsSync(`${file("Q4_K_M")}.part.ranges`)).toBe(false);
  });

  it("pauses mid-file and resumes each range where it stopped, not from the start", async () => {
    const key = `${parRepo}/Par-Q8_0.gguf`;
    const row = await queueDownload({ repo: parRepo, quant: "Q8_0" }, userId);
    const end = Date.now() + 10_000;
    while ((served.get(key) ?? 0) < par.length / 3) {
      if (Date.now() > end) throw new Error("no progress");
      await new Promise((r) => setTimeout(r, 20));
    }
    await pauseDownload(row.id);
    await until(row.id, (s) => s === "paused");
    expect(existsSync(`${file("Q8_0")}.part.ranges`)).toBe(true);
    const before = served.get(key) ?? 0;
    const firstAsked = asked("Q8_0").length;

    await resumeDownload(row.id);
    await until(row.id, (s) => s === "ready", 20_000);
    expect(readFileSync(file("Q8_0")).equals(par)).toBe(true);
    // Each range picked up from its own position: what was already on disk
    // was not sent again (a little may be: sent, but still in a socket buffer
    // when the pause came).
    const resumed = asked("Q8_0").slice(firstAsked);
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed.every((r) => startOf(r) > 0)).toBe(true);
    expect((served.get(key) ?? 0) - before).toBeLessThan(par.length - before + 256 * 1024);
    expect(existsSync(`${file("Q8_0")}.part.ranges`)).toBe(false);
  });

  it("takes half of a slow connection's range for a connection that has finished", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q6_K" }, userId);
    await until(row.id, (s) => s === "ready", 20_000);
    // The first range (0 to 768 KB) trickles; the others arrive at once, and
    // their connections come back for the rest of it.
    const inside = asked("Q6_K").map(startOf).filter((s) => s > 0 && s < 786432);
    expect(inside.length).toBeGreaterThan(0);
    expect(readFileSync(file("Q6_K")).equals(par)).toBe(true);
  });

  it("falls back to one stream from the start when the server ignores Range", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q5_K_M" }, userId);
    await until(row.id, (s) => s === "ready");
    expect(readFileSync(file("Q5_K_M")).equals(par)).toBe(true);
    expect(existsSync(`${file("Q5_K_M")}.part.ranges`)).toBe(false);
  });

  it("sends the token to HuggingFace but not to the CDN it redirects to", async () => {
    vi.stubEnv("HF_TOKEN", "hf_test_token");
    try {
      const row = await queueDownload({ repo: parRepo, quant: "Q3_K_M" }, userId);
      await until(row.id, (s) => s === "ready");
    } finally {
      vi.stubEnv("HF_TOKEN", "");
    }
    const mine = requests.filter((r) => r.key === `${parRepo}/Par-Q3_K_M.gguf`);
    expect(mine.filter((r) => !r.cdn).length).toBeGreaterThan(1);
    expect(mine.filter((r) => !r.cdn).every((r) => r.auth)).toBe(true);
    expect(mine.filter((r) => r.cdn).length).toBe(mine.filter((r) => !r.cdn).length);
    expect(mine.filter((r) => r.cdn).some((r) => r.auth)).toBe(false);
    expect(readFileSync(file("Q3_K_M")).equals(par)).toBe(true);
  });

  it("continues a `.part` left by a single-stream download as a prefix", async () => {
    const prefix = 1024 * 1024;
    mkdirSync(path.dirname(file("Q2_K")), { recursive: true });
    writeFileSync(`${file("Q2_K")}.part`, par.subarray(0, prefix));
    const row = await queueDownload({ repo: parRepo, quant: "Q2_K" }, userId);
    await until(row.id, (s) => s === "ready");
    expect(asked("Q2_K").map(startOf).every((s) => s >= prefix)).toBe(true);
    expect(readFileSync(file("Q2_K")).equals(par)).toBe(true);
  });

  it("discards a file whose server sends more than a range asked for", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "IQ4_XS" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    expect(failed?.error).toMatch(/larger than HuggingFace said/);
    expect(existsSync(`${file("IQ4_XS")}.part`)).toBe(false);
    expect(existsSync(`${file("IQ4_XS")}.part.ranges`)).toBe(false);
  });

  it("discards a file whose ranges say it is larger than HuggingFace's file list does", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q4_0" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    expect(failed?.error).toMatch(/larger than HuggingFace said/);
    expect(existsSync(`${file("Q4_0")}.part`)).toBe(false);
  });

  it("refuses bytes labelled as starting somewhere other than where they were asked from", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q4_1" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    // Whichever range answered first; each is labelled one byte late.
    const m = /answered bytes from (\d+) when asked for (\d+)/.exec(failed?.error ?? "");
    expect(Number(m?.[1])).toBe(Number(m?.[2]) + 1);
  });

  it("asks again for a range whose connection drops, from where it stopped", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q5_0" }, userId);
    await until(row.id, (s) => s === "ready");
    // Asked again from what reached the disk: at the drop, or a little before
    // it (bytes still buffered when the socket closed are lost with it), and
    // well before where a split of the range would start.
    expect(asked("Q5_0").map(startOf).some((s) => s > 0 && s <= 100 * 1024)).toBe(true);
    expect(readFileSync(file("Q5_0")).equals(par)).toBe(true);
  });

  it("asks again for a range HuggingFace answered with a server error", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q5_1" }, userId);
    await until(row.id, (s) => s === "ready");
    expect(asked("Q5_1").length).toBeGreaterThan(4);
    expect(readFileSync(file("Q5_1")).equals(par)).toBe(true);
  });

  it("keeps asking for a range as long as each try brings more of it", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "IQ4_NL" }, userId);
    await until(row.id, (s) => s === "ready", 30_000);
    // Each 768 KB range took six tries of 128 KB, more than the three a range
    // gets when tries bring nothing.
    expect(asked("IQ4_NL").length).toBeGreaterThanOrEqual(24);
    expect(readFileSync(file("IQ4_NL")).equals(par)).toBe(true);
  });

  it("does not ask again for a range HuggingFace refused", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q3_K_S" }, userId);
    await until(row.id, (s) => s === "failed");
    expect(asked("Q3_K_S")).toHaveLength(4);
  });

  it("gives up on a range that keeps ending early, and counts what is on disk, not where it stopped", async () => {
    const row = await queueDownload({ repo: parRepo, quant: "Q3_K_L" }, userId);
    const failed = await until(row.id, (s) => s === "failed");
    // Asked again from the cut until three tries in a row brought nothing.
    expect(asked("Q3_K_L").filter((r) => startOf(r) === 100 * 1024)).toHaveLength(3);
    // The other ranges finished: far more than the 100 KB before the cut.
    const m = /ended after (\d+) of (\d+) bytes/.exec(failed?.error ?? "");
    expect(Number(m?.[2])).toBe(par.length);
    expect(Number(m?.[1])).toBeGreaterThan(par.length / 2);
    expect(Number(m?.[1])).toBeLessThan(par.length);
    expect(existsSync(`${file("Q3_K_L")}.part.ranges`)).toBe(true);
  });

  it("removes a left-over copy of the record with the rest when a download is cancelled", async () => {
    const key = `${parRepo}/Par-Q4_K_S.gguf`;
    const row = await queueDownload({ repo: parRepo, quant: "Q4_K_S" }, userId);
    const end = Date.now() + 10_000;
    while ((served.get(key) ?? 0) < 64 * 1024 || !existsSync(`${file("Q4_K_S")}.part.ranges`)) {
      if (Date.now() > end) throw new Error("no progress");
      await new Promise((r) => setTimeout(r, 20));
    }
    // What a save that failed between writing its copy and renaming it leaves.
    writeFileSync(`${file("Q4_K_S")}.part.ranges.tmp`, "{}");
    await cancelDownload(row.id);
    expect(existsSync(`${file("Q4_K_S")}.part`)).toBe(false);
    expect(existsSync(`${file("Q4_K_S")}.part.ranges`)).toBe(false);
    expect(existsSync(`${file("Q4_K_S")}.part.ranges.tmp`)).toBe(false);
    // Other quants of the repo keep its folder, so only the cleanup removed it.
    expect(existsSync(path.dirname(file("Q4_K_S")))).toBe(true);
  });

  it("gives up on a range that answers and then sends nothing, keeping what it has for Resume", async () => {
    vi.stubEnv("LLAMA_DOWNLOAD_STALL_MS", "500");
    try {
      const row = await queueDownload({ repo: parRepo, quant: "IQ3_M" }, userId);
      const failed = await until(row.id, (s) => s === "failed");
      expect(failed?.error).toMatch(/sent nothing for 0.5 s/);
      expect(existsSync(`${file("IQ3_M")}.part`)).toBe(true);
      expect(existsSync(`${file("IQ3_M")}.part.ranges`)).toBe(true);
    } finally {
      vi.stubEnv("LLAMA_DOWNLOAD_STALL_MS", "");
    }
  });
});

describe("MTP heads", () => {
  const id = `${mtpRepo}:Q4_K_M`;
  const settled = vi.fn();
  beforeAll(() => {
    onMtpHeadSettled(settled);
  });
  const read = async () => {
    invalidateLocalModelCache();
    const row = await getLocalModelRow(id);
    if (!row) throw new Error("row missing");
    return row;
  };
  const headOf = async (rowId = id) => {
    invalidateLocalModelCache();
    return (await getLocalModelRow(rowId))?.mtpHead as { status: string; error: string | null; layers: number | null; revision: string; path: string } | null;
  };
  async function headUntil(pred: (s: string | undefined) => boolean, ms = 15_000, rowId = id) {
    const end = Date.now() + ms;
    for (;;) {
      const h = await headOf(rowId);
      if (pred(h?.status)) return h;
      if (Date.now() > end) throw new Error(`timed out; head ${String(h?.status)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("refuses a shared head before downloading anything, and one the repo does not have", async () => {
    await expect(queueDownload({ repo: mtpRepo, quant: "Q4_K_M", mtpHead: "MTP/mtp-Heady-shared-Q8_0.gguf" }, userId)).rejects.toThrow(/shared/);
    await expect(queueDownload({ repo: mtpRepo, quant: "Q4_K_M", mtpHead: "MTP/nope.gguf" }, userId)).rejects.toThrow(/not in this repository/);
  });

  it("downloads a head after its model, while the model stays ready, then reads and keeps it", async () => {
    settled.mockClear();
    await queueDownload({ repo: mtpRepo, quant: "Q4_K_M", mtpHead: "MTP/mtp-Heady-Q8_0.gguf" }, userId);
    await until(id, (s) => s === "ready");
    // The head is slow: caught mid-download, the model is ready all the same.
    const during = await headUntil((s) => s === "downloading" || s === "ready");
    if (during?.status === "downloading") expect((await read()).status).toBe("ready");
    const done = await headUntil((s) => s === "ready");
    expect(done).toMatchObject({ layers: 1, error: null, revision: REV });
    expect(existsSync(modelFilePath(mtpRepo, REV, "MTP/mtp-Heady-Q8_0.gguf"))).toBe(true);
    expect(settled).toHaveBeenCalled();
    await expect(queueMtpHead(id, "MTP/mtp-Other-Q4_0.gguf")).rejects.toThrow(/already has an MTP head/);
  });

  it("removing the head deletes its file and turns MTP off", async () => {
    await db.update(localModels).set({ loadSettings: { mtp: true, mtpDraftMax: 2, ctxSize: 4096 } }).where(eq(localModels.id, id));
    const after = await removeMtpHead(id);
    expect(after?.mtpHead).toBeNull();
    expect(after?.loadSettings).toEqual({ ctxSize: 4096 });
    expect(existsSync(modelFilePath(mtpRepo, REV, "MTP/mtp-Heady-Q8_0.gguf"))).toBe(false);
  });

  it("refuses, after the download, a head for another architecture and a file with no head in it", async () => {
    await queueMtpHead(id, "MTP/mtp-Other-Q4_0.gguf");
    expect((await headUntil((s) => s === "failed"))?.error).toMatch(/head for llama, not qwen3/);
    expect(existsSync(modelFilePath(mtpRepo, REV, "MTP/mtp-Other-Q4_0.gguf"))).toBe(false);
    // A failed head may be replaced without removing it first.
    await queueMtpHead(id, "MTP/mtp-Empty-Q4_0.gguf");
    expect((await headUntil((s) => s === "failed"))?.error).toMatch(/carries no MTP head/);
    expect((await read()).status).toBe("ready");
  });

  it("keeps Gemma 4's drafter head with its own layout to price it by, and refuses an `-assistant` head llama.cpp does not pair", async () => {
    await queueMtpHead(id, "MTP/mtp-Stray-Q8_0.gguf");
    expect((await headUntil((s) => s === "failed"))?.error).toMatch(/head for qwen3-assistant, not qwen3/);
    expect(existsSync(modelFilePath(mtpRepo, REV, "MTP/mtp-Stray-Q8_0.gguf"))).toBe(false);

    const gemma = `${gemmaRepo}:Q4_K_M`;
    await queueDownload({ repo: gemmaRepo, quant: "Q4_K_M", mtpHead: "MTP/mtp-Gemmy-Q8_0.gguf" }, userId);
    expect(await headUntil((s) => s === "ready" || s === "failed", 15_000, gemma)).toMatchObject({
      status: "ready",
      error: null,
      layers: 4,
      drafterShape: { sharedKvLayers: 4 },
    });
    invalidateLocalModelCache();
    const row = await getLocalModelRow(gemma);
    if (!row) throw new Error("row missing");
    expect(mtpFitInput(row, { mtp: true })?.drafterShape).toMatchObject({ sharedKvLayers: 4 });
    // A head of the model's own architecture has no layout of its own.
    await queueMtpHead(id, "MTP/mtp-Heady-Q8_0.gguf");
    expect(await headUntil((s) => s === "ready" || s === "failed")).toMatchObject({ status: "ready", drafterShape: null });
    await removeMtpHead(id);
  });

  it("turns MTP off when its head is refused or fails, so a later save is not refused for it", async () => {
    // MTP may be switched on while a head is on its way. If the head never
    // arrives, a stored `mtp: true` would make every later save of the
    // model's settings fail on a field the admin did not touch.
    const withMtp = async () => {
      await db.update(localModels).set({ loadSettings: { mtp: true, mtpDraftMax: 2, ctxSize: 4096 } }).where(eq(localModels.id, id));
      invalidateLocalModelCache();
    };
    await withMtp();
    await queueMtpHead(id, "MTP/mtp-Other-Q4_0.gguf");
    await headUntil((s) => s === "failed");
    expect((await read()).loadSettings).toEqual({ ctxSize: 4096 });

    await withMtp();
    await queueMtpHead(id, "MTP/mtp-Bad-Q4_0.gguf");
    expect((await headUntil((s) => s === "failed"))?.error).toMatch(/checksum/);
    const row = await read();
    expect(row.loadSettings).toEqual({ ctxSize: 4096 });
    // Its bytes are not still counted live: a retry starts from nothing, in
    // the progress shown and in the disk space reserved for it.
    const retry = { ...row, mtpHead: { ...(row.mtpHead as object), status: "queued", bytesDone: 0 } };
    expect(liveHeadBytesDone(retry)).toBe(0);
  });

  it("refuses a head for a model whose own download failed", async () => {
    // A head only downloads for a ready model: queued on a failed one, it
    // would wait for ever, keeping the screen polling and its bytes reserved.
    await db.update(localModels).set({ status: "failed" }).where(eq(localModels.id, id));
    invalidateLocalModelCache();
    try {
      await expect(queueMtpHead(id, "MTP/mtp-Heady-Q8_0.gguf")).rejects.toMatchObject({ status: 409 });
    } finally {
      await db.update(localModels).set({ status: "ready" }).where(eq(localModels.id, id));
      invalidateLocalModelCache();
    }
  });

  it("leaves nothing behind when a head is cancelled mid-download, or its model deleted", async () => {
    const file = modelFilePath(mtpRepo, REV, "MTP/mtp-Heady-Q8_0.gguf");
    const midway = async () => {
      await headUntil((s) => s === "downloading");
      for (const end = Date.now() + 10_000; !(existsSync(`${file}.part`) && statSync(`${file}.part`).size > 128 * 1024); ) {
        if (Date.now() > end) throw new Error("no progress");
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await removeMtpHead(id);
    await queueMtpHead(id, "MTP/mtp-Heady-Q8_0.gguf");
    await midway();
    expect((await removeMtpHead(id))?.mtpHead).toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(await headOf()).toBeNull();
    expect(existsSync(file) || existsSync(`${file}.part`)).toBe(false);

    await queueMtpHead(id, "MTP/mtp-Heady-Q8_0.gguf");
    await midway();
    await removeFiles(await read());
    expect(existsSync(file) || existsSync(`${file}.part`)).toBe(false);
  });

  it("keeps a head another quant still uses when one of them is deleted", async () => {
    await removeMtpHead(id);
    const other = `${mtpRepo}:Q8_0`;
    await queueDownload({ repo: mtpRepo, quant: "Q8_0" }, userId);
    await until(other, (s) => s === "ready");
    await queueMtpHead(id, "MTP/mtp-Heady-Q8_0.gguf");
    await queueMtpHead(other, "MTP/mtp-Heady-Q8_0.gguf");
    await headUntil((s) => s === "ready");
    for (const end = Date.now() + 15_000; ; ) {
      invalidateLocalModelCache();
      if ((await getLocalModelRow(other))?.mtpHead && ((await getLocalModelRow(other))?.mtpHead as { status: string }).status === "ready") break;
      if (Date.now() > end) throw new Error("second head never ready");
      await new Promise((r) => setTimeout(r, 25));
    }
    await removeFiles(await read());
    expect(existsSync(modelFilePath(mtpRepo, REV, "MTP/mtp-Heady-Q8_0.gguf"))).toBe(true);
  });

  it("finds a head in a model's own file on download, and on the backfill for a row from before", async () => {
    const emb = `${embRepo}:Q4_K_M`;
    await queueDownload({ repo: embRepo, quant: "Q4_K_M" }, userId);
    const row = await until(emb, (s) => s === "ready");
    expect(row?.meta).toMatchObject({ mtp: { layers: 1 } });
    const { mtp: _drop, ...older } = row?.meta as Record<string, unknown>;
    await db.update(localModels).set({ meta: older }).where(eq(localModels.id, emb));
    invalidateLocalModelCache();
    const before = await getLocalModelRow(emb);
    if (!before) throw new Error("row missing");
    expect(await backfillHeaderFacts([before])).toBe(1);
    invalidateLocalModelCache();
    expect((await getLocalModelRow(emb))?.meta).toMatchObject({ mtp: { layers: 1 } });
  });

  it("finds a split model's head in a later part, and none when no part holds its tensors", async () => {
    const withHead = `${splitRepo}:Q4_K_M`;
    const without = `${splitRepo}:Q8_0`;
    await queueDownload({ repo: splitRepo, quant: "Q4_K_M" }, userId);
    await queueDownload({ repo: splitRepo, quant: "Q8_0" }, userId);
    expect((await until(withHead, (s) => s === "ready"))?.meta).toMatchObject({ architecture: "qwen3", mtp: { layers: 1 } });
    expect((await until(without, (s) => s === "ready"))?.meta).toMatchObject({ architecture: "qwen3", mtp: null });
  });

  it("re-reads every head stored as none before the fix, and finds a split model's", async () => {
    // Rows from before the fix: a split model whose head was missed, and a
    // one-file model that truly has none. The migration drops both nulls,
    // scoped here to this suite's rows, and the boot backfill reads both.
    const split = `${splitRepo}:Q4_K_M`;
    const single = `${gemmaRepo}:Q4_K_M`;
    const ids = [split, single];
    for (const rowId of ids) {
      invalidateLocalModelCache();
      const meta = (await getLocalModelRow(rowId))?.meta as Record<string, unknown>;
      await db.update(localModels).set({ meta: { ...meta, mtp: null } }).where(eq(localModels.id, rowId));
    }
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
    const migration = readFileSync(path.join(repoRoot, "packages/db/drizzle/0062_reread_model_heads.sql"), "utf8");
    const scoped = `${migration.trim().replace(/;$/, "")} AND "id" IN (${ids.map((i) => `'${i}'`).join(", ")});`;
    await db.execute(sql.raw(scoped));
    invalidateLocalModelCache();
    const rows = await Promise.all(ids.map((rowId) => getLocalModelRow(rowId)));
    expect(rows[0]?.meta).not.toHaveProperty("mtp");
    expect(rows[1]?.meta).not.toHaveProperty("mtp");
    expect(await backfillHeaderFacts(rows.filter((r) => r !== null))).toBe(2);
    invalidateLocalModelCache();
    expect((await getLocalModelRow(split))?.meta).toMatchObject({ mtp: { layers: 1 } });
    expect((await getLocalModelRow(single))?.meta).toHaveProperty("mtp", null);
  });

  it("asks again on the next boot when a part could not be read, rather than storing no head", async () => {
    const split = `${splitRepo}:Q4_K_M`;
    const part = modelFilePath(splitRepo, REV, "Q4_K_M/Split-Q4_K_M-00002-of-00002.gguf");
    invalidateLocalModelCache();
    const { mtp: _drop, ...meta } = (await getLocalModelRow(split))?.meta as Record<string, unknown>;
    await db.update(localModels).set({ meta }).where(eq(localModels.id, split));
    const current = async () => {
      invalidateLocalModelCache();
      const row = await getLocalModelRow(split);
      if (!row) throw new Error("row missing");
      return row;
    };
    renameSync(part, `${part}.away`);
    try {
      await backfillHeaderFacts([await current()]);
      expect((await current()).meta).not.toHaveProperty("mtp");
    } finally {
      renameSync(`${part}.away`, part);
    }
    // Back on disk: the next boot finds it.
    await backfillHeaderFacts([await current()]);
    expect((await current()).meta).toMatchObject({ mtp: { layers: 1 } });
  });

  it("keeps a table and a head found before when a re-read cannot open the part that holds them", async () => {
    // A row an older parse of the template stamped: the boot after an update
    // re-reads it, whatever else it already knows.
    const split = `${splitRepo}:Q4_K_M`;
    const part = modelFilePath(splitRepo, REV, "Q4_K_M/Split-Q4_K_M-00002-of-00002.gguf");
    const table = { tensor: "per_layer_token_embd.weight", bytes: 4096 };
    const current = async () => {
      invalidateLocalModelCache();
      const row = await getLocalModelRow(split);
      if (!row) throw new Error("row missing");
      return row;
    };
    const original = (await current()).meta as Record<string, unknown>;
    const stored = { ...original, mtp: { layers: 1 }, thinkingVersion: THINKING_PARSE_VERSION - 1 };
    const { lookupTable: _drop, ...unknown } = stored as Record<string, unknown>;
    renameSync(part, `${part}.away`);
    try {
      await db.update(localModels).set({ meta: { ...stored, lookupTable: table } }).where(eq(localModels.id, split));
      await backfillHeaderFacts([await current()]);
      expect((await current()).meta).toMatchObject({ lookupTable: table, mtp: { layers: 1 }, thinkingVersion: THINKING_PARSE_VERSION });
      // With nothing found before, "no table" is not stored either.
      await db.update(localModels).set({ meta: unknown }).where(eq(localModels.id, split));
      await backfillHeaderFacts([await current()]);
      expect((await current()).meta).not.toHaveProperty("lookupTable");
    } finally {
      renameSync(`${part}.away`, part);
    }
    // Back on disk: the next boot reads it, and it holds none.
    await backfillHeaderFacts([await current()]);
    expect((await current()).meta).toHaveProperty("lookupTable", null);
  });

  it("drops a downloaded head once the backfill finds the model's own, keeping MTP on", async () => {
    // A split model read before its later parts were looked through could
    // have been given a separate head.
    const split = `${splitRepo}:Q4_K_M`;
    const headPath = "MTP/mtp-Split-Q8_0.gguf";
    const file = modelFilePath(splitRepo, REV, headPath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, head);
    invalidateLocalModelCache();
    const { mtp: _drop, ...meta } = (await getLocalModelRow(split))?.meta as Record<string, unknown>;
    await db
      .update(localModels)
      .set({
        meta,
        loadSettings: { mtp: true },
        mtpHead: { path: headPath, size: head.length, sha256: sha256(head), revision: REV, status: "ready", bytesDone: head.length, error: null, layers: 1 },
      })
      .where(eq(localModels.id, split));
    invalidateLocalModelCache();
    const row = await getLocalModelRow(split);
    if (!row) throw new Error("row missing");
    await backfillHeaderFacts([row]);
    invalidateLocalModelCache();
    const after = await getLocalModelRow(split);
    expect(after?.meta).toMatchObject({ mtp: { layers: 1 } });
    expect(after?.mtpHead).toBeNull();
    expect(after?.loadSettings).toEqual({ mtp: true });
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a head for a model whose own file carries one", async () => {
    await db.update(localModels).set({ meta: { mtp: { layers: 1 } } }).where(eq(localModels.id, id));
    await expect(queueMtpHead(id, "MTP/mtp-Heady-Q8_0.gguf")).rejects.toThrow(/carries its own/);
  });
});

