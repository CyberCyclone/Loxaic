import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { listLocalModelRows, rowFiles, rowMmproj, type LocalModelRow } from "./catalog.ts";
import { readHeaderSpan, type ByteSource } from "./gguf.ts";
import { hfFetchRange } from "./hf.ts";
import { fitCachePath, fitStubsDir, modelFilePath } from "./paths.ts";
import { fitToolContext, runFitTool, type FitToolContext } from "./router.ts";

/**
 * Where a model's weights go, as llama.cpp itself says.
 *
 * A GGUF's size is not what it needs on the GPU: llama.cpp keeps some tensors
 * on the host — always the input embeddings, and lookup tables it reads from
 * disk on demand (Qwen4's 10–20 GiB n-gram table). Which ones is llama.cpp's
 * decision, made per architecture and per build, so it is asked rather than
 * imitated: `llama-fit-params --fit-print on` (router.ts `runFitTool`) loads
 * the model in its no-alloc memory-fit pass and prints the weight bytes per
 * device.
 *
 * That pass reads the header and no tensor data; the one check on the data is
 * that every tensor lies inside the file's size. So a quant that has not been
 * downloaded is measured from a **sparse stub**: its real header bytes,
 * range-read from HuggingFace, then a hole up to the real file size, under the
 * file's own name (a split model's parts find each other by name). The stubs
 * are removed as soon as the tool has answered.
 *
 * Results are cached per file set (repo, revision, quant — files at a revision
 * never change) and per measuring context (the build and the devices), in
 * memory and in `fit-cache.json`. A result from another build or device set is
 * never shown as this one's; until one is measured, fit.ts shows the file size
 * as an estimate and says so.
 */

/** Bytes of weights per place, as llama.cpp reported them. */
export interface WeightReport {
  /** On the GPUs, summed. */
  deviceBytes: number;
  /** In host memory or read from disk: input embeddings, lazy-read tables,
   * and everything when the backend is the CPU. */
  hostBytes: number;
}

/** Why a model's weights could not be measured. */
export type WeightReason = "no-runtime" | "no-fit-tool" | "cannot-load" | "no-sparse-files" | "header-too-large" | "measure-failed";

export interface MeasureTarget {
  repo: string;
  revision: string;
  quant: string;
  /** Every part, in shard order, with HuggingFace's sizes. */
  files: { path: string; size: number }[];
  /** The files are downloaded and verified: measure them where they are. */
  local: boolean;
}

export interface WeightStatus {
  report: WeightReport | null;
  /** A measurement is queued or running; the estimate stands until it lands. */
  pending: boolean;
  /** Why the last attempt in this context failed, when it did. */
  reason: WeightReason | null;
  /** llama.cpp's own words for `cannot-load`. */
  detail?: string;
}

const MIB = 1024 * 1024;
/** The largest header read. Real ones are tens of MB (a tokenizer of a few
 * hundred thousand tokens is most of it); past this the file is not measured. */
export const MAX_HEADER_BYTES = 64 * MIB;
/** HuggingFace is asked for this much at a time. */
const CHUNK_BYTES = 4 * MIB;
/** At most this many measurements run at once (each one a header download and
 * a process). */
const CONCURRENCY = 2;
/** A failure that may be passing (the network, HuggingFace) is retried after
 * this long; one that is a property of the file or the machine is not, until
 * the context changes. */
const RETRY_AFTER_MS = 10 * 60_000;
/** The most results kept on disk. */
const MAX_ENTRIES = 5000;

// ── llama.cpp's output ──────────────────────────────────────────────────────

/**
 * `--fit-print on`'s table: one line per device and a final `Host` line, each
 * `<name> <model MiB> <context MiB> <compute MiB>`. Only the model column is
 * read. Null for anything that is not that table, never zeros: a cut-off or
 * garbled answer must not read as "needs nothing".
 */
export function parseFitPrint(stdout: string): WeightReport | null {
  let deviceMib = 0;
  let hostMib: number | null = null;
  let rows = 0;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\S+) (\d+) (\d+) (\d+)$/.exec(line);
    if (!m) continue;
    rows++;
    if (m[1] === "Host") hostMib = Number(m[2]);
    else deviceMib += Number(m[2]);
  }
  if (hostMib === null || rows === 0) return null;
  return { deviceBytes: deviceMib * MIB, hostBytes: hostMib * MIB };
}

// ── Cache ───────────────────────────────────────────────────────────────────

interface Entry extends WeightReport {
  target: string;
  ctx: string;
  measuredAt: number;
}

const results = new Map<string, Entry>();
const failures = new Map<string, { reason: WeightReason; at: number; detail?: string }>();
const inflight = new Map<string, Promise<WeightStatus>>();
let loaded: Promise<void> | null = null;

function targetKey(t: Pick<MeasureTarget, "repo" | "revision" | "quant">): string {
  return `${t.repo}@${t.revision}:${t.quant}`;
}

function ctxKey(ctx: FitToolContext): string {
  return `${ctx.key}|${ctx.devices === "none" ? "none" : ctx.devices.join(",")}`;
}

function entryKey(t: Pick<MeasureTarget, "repo" | "revision" | "quant">, ctx: FitToolContext): string {
  return `${targetKey(t)}|${ctxKey(ctx)}`;
}

/** Read `fit-cache.json` once. A missing or unreadable file is an empty cache. */
export function loadWeightCache(): Promise<void> {
  loaded ??= (async () => {
    try {
      const parsed = JSON.parse(await readFile(fitCachePath(), "utf8")) as { entries?: unknown };
      if (!Array.isArray(parsed.entries)) return;
      for (const e of parsed.entries as Partial<Entry>[]) {
        if (
          typeof e.target === "string" &&
          typeof e.ctx === "string" &&
          Number.isFinite(e.deviceBytes) &&
          Number.isFinite(e.hostBytes) &&
          Number.isFinite(e.measuredAt)
        ) {
          results.set(`${e.target}|${e.ctx}`, e as Entry);
        }
      }
    } catch {
      // First run, or a file this version cannot read: measured again.
    }
  })();
  return loaded;
}

let saveChain: Promise<void> = Promise.resolve();

/** Write the cache, newest `MAX_ENTRIES`, through a temporary file so a crash
 * mid-write leaves the previous one. Writes are chained, never interleaved. */
function saveCache(): Promise<void> {
  saveChain = saveChain.then(async () => {
    const entries = [...results.values()].sort((a, b) => b.measuredAt - a.measuredAt).slice(0, MAX_ENTRIES);
    const file = fitCachePath();
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, entries }));
    await rename(tmp, file);
  }).catch(() => undefined);
  return saveChain;
}

/**
 * What is known about a target's weights in the current context, without
 * starting anything. `ctx` defaults to router.ts' current one; null there
 * means nothing can measure (`no-runtime`).
 */
export function weightStatus(target: Pick<MeasureTarget, "repo" | "revision" | "quant">, ctx: FitToolContext | null = fitToolContext()): WeightStatus {
  if (!ctx) return { report: null, pending: false, reason: "no-runtime" };
  const key = entryKey(target, ctx);
  const hit = results.get(key);
  if (hit) return { report: { deviceBytes: hit.deviceBytes, hostBytes: hit.hostBytes }, pending: false, reason: null };
  const failed = failures.get(key);
  return { report: null, pending: inflight.has(key), reason: failed?.reason ?? null, ...(failed?.detail ? { detail: failed.detail } : {}) };
}

/** The measured quants of a repo in the current context, newest revision
 * first — what a search result is labelled by before its details are opened
 * again. */
export function cachedReportsForRepo(repo: string, ctx: FitToolContext | null = fitToolContext()): { revision: string; quant: string; report: WeightReport }[] {
  if (!ctx) return [];
  const suffix = `|${ctxKey(ctx)}`;
  const out: { revision: string; quant: string; report: WeightReport; at: number }[] = [];
  for (const e of results.values()) {
    if (!`${e.target}|${e.ctx}`.endsWith(suffix)) continue;
    const m = /^(.+)@([0-9a-f]+):(.+)$/.exec(e.target);
    if (m?.[1] !== repo) continue;
    out.push({ revision: m[2], quant: m[3], report: { deviceBytes: e.deviceBytes, hostBytes: e.hostBytes }, at: e.measuredAt });
  }
  const newest = out.reduce<{ revision: string; at: number } | null>((best, e) => (!best || e.at > best.at ? e : best), null);
  return newest ? out.filter((e) => e.revision === newest.revision).map(({ revision, quant, report }) => ({ revision, quant, report })) : [];
}

// ── Measuring ───────────────────────────────────────────────────────────────

const queue: (() => void)[] = [];
let running = 0;

function slot<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      running++;
      fn().then(resolve, reject).finally(() => {
        running--;
        queue.shift()?.();
      });
    };
    if (running < CONCURRENCY) start();
    else queue.push(start);
  });
}

/** Whether a failure in this context is still the answer, or worth trying
 * again. Only `measure-failed` can pass on its own. */
function failureStands(key: string): boolean {
  const f = failures.get(key);
  if (!f) return false;
  return f.reason !== "measure-failed" || Date.now() - f.at < RETRY_AFTER_MS;
}

/**
 * Measure a target in the current context, once: a second caller while it
 * runs shares the first one's promise, a cached result answers at once, and a
 * standing failure is not retried. Resolves to the status after the attempt;
 * never rejects.
 */
export function measureWeights(target: MeasureTarget): Promise<WeightStatus> {
  const ctx = fitToolContext();
  if (!ctx) return Promise.resolve({ report: null, pending: false, reason: "no-runtime" });
  const key = entryKey(target, ctx);
  const current = weightStatus(target, ctx);
  if (current.report || failureStands(key)) return Promise.resolve(current);
  const existing = inflight.get(key);
  if (existing) return existing;
  const job: Promise<WeightStatus> = loadWeightCache()
    .then(() => {
      const after = weightStatus(target, ctx);
      return after.report
        ? after
        : slot(() => {
            // The build or devices changed while this waited its turn (an
            // admin switched versions with a quant list open): the answer is
            // no longer this context's, and the tool that would run is the
            // new build. Dropped, not failed; the new context asks for itself.
            const now = fitToolContext();
            if (!now || ctxKey(now) !== ctxKey(ctx)) return Promise.resolve<WeightStatus>({ report: null, pending: false, reason: null });
            return measureOnce(target, ctx);
          });
    })
    .catch((): WeightStatus => ({ report: null, pending: false, reason: "measure-failed" }))
    .finally(() => {
      // Only the promise stored under this key clears it.
      if (inflight.get(key) === job) inflight.delete(key);
    });
  inflight.set(key, job);
  return job;
}

/** Start measuring without waiting for it. */
export function requestWeights(target: MeasureTarget): void {
  void measureWeights(target);
}

/** As `measureWeights`, but gives up waiting (not measuring) after `ms`. */
export async function measureWeightsWithin(target: MeasureTarget, ms: number): Promise<WeightStatus> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, ms); });
  try {
    return (await Promise.race([measureWeights(target), timeout])) ?? weightStatus(target);
  } finally {
    clearTimeout(timer);
  }
}

async function measureOnce(target: MeasureTarget, ctx: FitToolContext): Promise<WeightStatus> {
  const key = entryKey(target, ctx);
  const fail = (reason: WeightReason, detail: string): WeightStatus => {
    const shown = reason === "cannot-load" ? detail : undefined;
    failures.set(key, { reason, at: Date.now(), ...(shown ? { detail: shown } : {}) });
    log(`Could not measure ${targetKey(target)}'s weights (${reason}): ${detail}`);
    return { report: null, pending: false, reason, ...(shown ? { detail: shown } : {}) };
  };
  let stubRoot: string | null = null;
  try {
    let first: string;
    if (target.local) {
      first = modelFilePath(target.repo, target.revision, target.files[0].path);
    } else {
      if (!(await sparseFilesWork())) return fail("no-sparse-files", "this disk cannot hold sparse files");
      stubRoot = path.join(fitStubsDir(), randomBytes(8).toString("hex"));
      const built = await buildStubs(target, stubRoot);
      if (!built.ok) return fail(built.reason, built.detail);
      first = built.first;
    }
    const outcome = await runFitTool(first, ctx);
    // Switched while this ran: which build answered is not known, so the
    // answer is kept under neither context.
    const now = fitToolContext();
    if (!now || ctxKey(now) !== ctxKey(ctx)) return { report: null, pending: false, reason: null };
    if (!outcome.ok) return fail(outcome.reason, outcome.detail);
    const report = parseFitPrint(outcome.stdout);
    if (!report) return fail("measure-failed", "llama-fit-params printed no table");
    failures.delete(key);
    results.set(key, { ...report, target: targetKey(target), ctx: ctxKey(ctx), measuredAt: Date.now() });
    void saveCache();
    return { report, pending: false, reason: null };
  } catch (err) {
    return fail("measure-failed", err instanceof Error ? err.message : String(err));
  } finally {
    if (stubRoot) await rm(stubRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ── Stubs ───────────────────────────────────────────────────────────────────

class HeaderTooLarge extends Error {}

/**
 * A remote file read through ranged requests, `CHUNK_BYTES` at a time, each
 * chunk fetched once. Reads past `MAX_HEADER_BYTES` are refused: only a header
 * is ever wanted, and a file whose header runs past that is not measured.
 */
export function remoteSource(repo: string, revision: string, filePath: string, size: number): ByteSource & { bytes(end: number): Promise<Buffer> } {
  const chunks = new Map<number, Buffer>();
  const chunk = async (index: number): Promise<Buffer> => {
    const have = chunks.get(index);
    if (have) return have;
    const start = index * CHUNK_BYTES;
    const end = Math.min(size, start + CHUNK_BYTES) - 1;
    const got = await hfFetchRange(repo, revision, filePath, start, end);
    if (got.start !== start) {
      // The server ignored the range and sent the file from its start: keep
      // every whole chunk it covered.
      for (let i = 0; i * CHUNK_BYTES < got.bytes.length; i++) {
        chunks.set(i, got.bytes.subarray(i * CHUNK_BYTES, Math.min(got.bytes.length, (i + 1) * CHUNK_BYTES)));
      }
      const mine = chunks.get(index);
      if (!mine) throw new Error(`HuggingFace sent too little of ${filePath}`);
      return mine;
    }
    if (got.bytes.length !== end - start + 1) throw new Error(`HuggingFace sent too little of ${filePath}`);
    chunks.set(index, got.bytes);
    return got.bytes;
  };
  const read = async (buf: Buffer, off: number, len: number, pos: number): Promise<number> => {
    if (pos >= size) return 0;
    if (pos + len > MAX_HEADER_BYTES) {
      len = MAX_HEADER_BYTES - pos;
      if (len <= 0) throw new HeaderTooLarge();
    }
    let done = 0;
    while (done < len && pos + done < size) {
      const at = pos + done;
      const c = await chunk(Math.floor(at / CHUNK_BYTES));
      const from = at % CHUNK_BYTES;
      const n = Math.min(len - done, c.length - from);
      if (n <= 0) break;
      c.copy(buf, off + done, from, from + n);
      done += n;
    }
    return done;
  };
  return {
    size,
    read,
    async bytes(end: number): Promise<Buffer> {
      const out = Buffer.alloc(end);
      const n = await read(out, 0, end, 0);
      if (n !== end) throw new Error(`HuggingFace sent too little of ${filePath}`);
      return out;
    },
  };
}

type StubOutcome = { ok: true; first: string } | { ok: false; reason: WeightReason; detail: string };

/** Every part of a quant as a sparse stub under `root`, by its own relative
 * path. */
async function buildStubs(target: MeasureTarget, root: string): Promise<StubOutcome> {
  const paths: string[] = [];
  for (const file of target.files) {
    const dest = path.resolve(root, ...file.path.split("/"));
    if (!dest.startsWith(root + path.sep)) return { ok: false, reason: "measure-failed", detail: `refusing a file outside ${root}` };
    const src = remoteSource(target.repo, target.revision, file.path, file.size);
    let header: Buffer;
    try {
      const span = await readHeaderSpan(src);
      if (span.dataStart > MAX_HEADER_BYTES) throw new HeaderTooLarge();
      header = await src.bytes(span.dataStart);
    } catch (err) {
      if (err instanceof HeaderTooLarge) return { ok: false, reason: "header-too-large", detail: `${file.path}'s header is over ${String(MAX_HEADER_BYTES / MIB)} MiB` };
      throw err;
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await writeSparse(dest, header, file.size);
    paths.push(dest);
  }
  return { ok: true, first: paths[0] };
}

/** `header`, then a hole to `size`. On Windows a file is only sparse when
 * flagged so, before it grows. */
async function writeSparse(dest: string, header: Buffer, size: number): Promise<void> {
  const fh = await open(dest, "w", 0o600);
  try {
    await fh.write(header, 0, header.length, 0);
  } finally {
    await fh.close();
  }
  if (process.platform === "win32") await setSparseFlag(dest);
  const grow = await open(dest, "r+");
  try {
    await grow.truncate(size);
  } finally {
    await grow.close();
  }
}

function setSparseFlag(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("fsutil", ["sparse", "setflag", file], { windowsHide: true, timeout: 10_000 }, (err) => {
      if (err) reject(new Error("fsutil could not mark the file sparse"));
      else resolve();
    });
  });
}

let sparseProbe: Promise<boolean> | null = null;
/** How large the probe file is made. */
const PROBE_BYTES = 64 * MIB;

/**
 * Whether the stubs' disk keeps holes as holes. Asked once, with a small file,
 * before any stub is made: on a disk that does not (FAT, exFAT), growing a
 * stub to a model's size would write that many zeros. Windows reports no
 * block counts; there, the flag set before growing is what makes it sparse,
 * and a failure to set it fails that measurement.
 */
export function sparseFilesWork(): Promise<boolean> {
  sparseProbe ??= (async () => {
    if (process.env.LOXAIC_TEST_NO_SPARSE === "1") return false;
    const dir = fitStubsDir();
    await mkdir(dir, { recursive: true });
    const probe = path.join(dir, `probe-${randomBytes(4).toString("hex")}`);
    try {
      if (process.platform === "win32") {
        await writeSparse(probe, Buffer.alloc(0), PROBE_BYTES);
        return true;
      }
      await writeSparse(probe, Buffer.from("probe"), PROBE_BYTES);
      const s = await stat(probe);
      return s.blocks * 512 < PROBE_BYTES / 2;
    } catch {
      return false;
    } finally {
      await rm(probe, { force: true }).catch(() => undefined);
    }
  })();
  return sparseProbe;
}

let log: (m: string) => void = () => undefined;

/**
 * Boot: remove stubs a crash left behind, read the cache, and log through the
 * server's logger from now on. Before anything measures.
 */
export async function startWeightReports(logger: (m: string) => void): Promise<void> {
  log = logger;
  await rm(fitStubsDir(), { recursive: true, force: true }).catch(() => undefined);
  await loadWeightCache();
}

/** Measure every downloaded model not yet measured in the current context —
 * after a runtime starts, which is when the context can change. */
export async function measureReadyRows(): Promise<void> {
  const rows = await listLocalModelRows().catch(() => [] as LocalModelRow[]);
  await Promise.all(rows.filter((r) => r.status === "ready").map((r) => measureWeights(rowTarget(r))));
}

/** What a fit is priced with: what is known about the weights, and the file
 * sizes that stand in for them until it is measured. */
export interface FitWeights {
  status: WeightStatus;
  /** The model's own files (every part). */
  fileBytes: number;
  /** The vision projector, when it is loaded. llama.cpp's fit pass does not
   * see it (mtmd loads it), and it goes to the GPU whole. */
  projectorBytes: number;
}

/** The bytes a fit counts as weights: llama.cpp's device figure on a GPU (or
 * its total on the CPU) once measured, the whole file size until then. */
export function weightBytesFor(w: FitWeights, cpu: boolean): number {
  const r = w.status.report;
  if (!r) return w.fileBytes + w.projectorBytes;
  return (cpu ? r.deviceBytes + r.hostBytes : r.deviceBytes) + w.projectorBytes;
}

/** A downloaded model's weights, its projector counted unless `vision` is off. */
export function rowWeights(row: Pick<LocalModelRow, "repo" | "revision" | "quant" | "files" | "mmproj">, opts: { vision?: unknown } = {}): FitWeights {
  return {
    status: weightStatus(rowTarget(row)),
    fileBytes: rowFiles(row).reduce((n, f) => n + f.size, 0),
    projectorBytes: opts.vision === false ? 0 : (rowMmproj(row)?.size ?? 0),
  };
}

/** A downloaded model as a measurement target. */
export function rowTarget(row: Pick<LocalModelRow, "repo" | "revision" | "quant" | "files">): MeasureTarget {
  return { repo: row.repo, revision: row.revision, quant: row.quant, files: rowFiles(row), local: true };
}

/** Test seam: forget everything measured, and the sparse probe. */
export function __resetWeightReportForTest(): void {
  results.clear();
  failures.clear();
  inflight.clear();
  loaded = null;
  sparseProbe = null;
}
