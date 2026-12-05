import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { listLocalModelRows, rowFiles, rowMmproj, type LocalModelRow } from "./catalog.ts";
import { headerProblem, readHeaderSpan, type ByteSource } from "./gguf.ts";
import { hfFetchRange } from "./hf.ts";
import { fitCachePath, fitStubsDir, modelFilePath } from "./paths.ts";
import { fitSandboxNow, fitToolContext, probeFitSandbox, runFitTool, type FitToolContext } from "./router.ts";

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
  /** Measured for no device at all (a CPU host, or a sidecar that sees no
   * GPU): every byte is in RAM, whatever this server thinks it has. */
  allOnHost?: boolean;
}

/** Why a model's weights could not be measured. */
export type WeightReason =
  | "no-runtime"
  | "no-fit-tool"
  | "cannot-load"
  | "not-sandboxed"
  | "invalid-header"
  | "no-sparse-files"
  | "header-too-large"
  | "measure-failed";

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
/** The first ranged read of a header: most parts' headers (a split model's
 * later parts) are a few KB. Each read after asks for twice as much, up to
 * `MAX_READ_BYTES`. */
const FIRST_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 4 * MIB;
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
/** Each repo revision's vision projector size, as its quant list gave it: what
 * a search result adds, so it prices a quant as the details sheet does. */
const projectors = new Map<string, number>();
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
      const parsed = JSON.parse(await readFile(fitCachePath(), "utf8")) as { entries?: unknown; projectors?: unknown };
      if (parsed.projectors && typeof parsed.projectors === "object") {
        for (const [k, v] of Object.entries(parsed.projectors as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v)) projectors.set(k, v);
        }
      }
      if (!Array.isArray(parsed.entries)) return;
      for (const e of parsed.entries as Partial<Entry>[]) {
        if (
          typeof e.target === "string" &&
          typeof e.ctx === "string" &&
          Number.isFinite(e.deviceBytes) &&
          Number.isFinite(e.hostBytes) &&
          Number.isFinite(e.measuredAt)
        ) {
          // Older entries carry no `allOnHost`: their context says it.
          results.set(`${e.target}|${e.ctx}`, { ...(e as Entry), allOnHost: e.allOnHost ?? e.ctx.endsWith("|none") });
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
    await writeFile(tmp, JSON.stringify({ version: 1, entries, projectors: Object.fromEntries(projectors) }));
    await rename(tmp, file);
  }).catch(() => undefined);
  return saveChain;
}

/**
 * What is known about a target's weights in the current context, without
 * starting anything. `ctx` defaults to router.ts' current one; null there
 * means nothing can measure (`no-runtime`).
 */
export function weightStatus(
  target: Pick<MeasureTarget, "repo" | "revision" | "quant"> & { local?: boolean },
  ctx: FitToolContext | null = fitToolContext(),
): WeightStatus {
  if (!ctx) return { report: null, pending: false, reason: "no-runtime" };
  const key = entryKey(target, ctx);
  const hit = results.get(key);
  if (hit) return { report: reportOf(hit), pending: false, reason: null };
  if (inflight.has(key)) return { report: null, pending: true, reason: null };
  const failed = failures.get(key);
  if (failed) return { report: null, pending: false, reason: failed.reason, ...(failed.detail ? { detail: failed.detail } : {}) };
  // Not measured, and not to be without an admin asking: no sandbox here.
  if (target.local === false && fitSandboxNow() === null) return { report: null, pending: false, reason: "not-sandboxed" };
  return { report: null, pending: false, reason: null };
}

function reportOf(e: Entry): WeightReport {
  return { deviceBytes: e.deviceBytes, hostBytes: e.hostBytes, ...(e.allOnHost ? { allOnHost: true } : {}) };
}

/** Remember a repo revision's vision projector size (from its quant list). */
export function rememberProjector(repo: string, revision: string, bytes: number): void {
  if (projectors.get(`${repo}@${revision}`) === bytes) return;
  projectors.set(`${repo}@${revision}`, bytes);
  void saveCache();
}

/** Forget what is known about a target in every context: its files changed
 * (a download finished), so neither an answer nor a failure still holds. */
export function forgetWeights(target: Pick<MeasureTarget, "repo" | "revision" | "quant">): void {
  const prefix = `${targetKey(target)}|`;
  for (const k of [...failures.keys()]) if (k.startsWith(prefix)) failures.delete(k);
}

/** The measured quants of a repo in the current context, newest revision
 * first — what a search result is labelled by before its details are opened
 * again. */
export function cachedReportsForRepo(
  repo: string,
  ctx: FitToolContext | null = fitToolContext(),
): { revision: string; quant: string; report: WeightReport; projectorBytes: number }[] {
  if (!ctx) return [];
  const suffix = `|${ctxKey(ctx)}`;
  const out: { revision: string; quant: string; report: WeightReport; at: number }[] = [];
  for (const e of results.values()) {
    if (!`${e.target}|${e.ctx}`.endsWith(suffix)) continue;
    const m = /^(.+)@([0-9a-f]+):(.+)$/.exec(e.target);
    if (m?.[1] !== repo) continue;
    out.push({ revision: m[2], quant: m[3], report: reportOf(e), at: e.measuredAt });
  }
  const newest = out.reduce<{ revision: string; at: number } | null>((best, e) => (!best || e.at > best.at ? e : best), null);
  if (!newest) return [];
  const projectorBytes = projectors.get(`${repo}@${newest.revision}`) ?? 0;
  return out.filter((e) => e.revision === newest.revision).map(({ revision, quant, report }) => ({ revision, quant, report, projectorBytes }));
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
 *
 * A quant nobody has downloaded is measured from a header a stranger wrote,
 * so llama.cpp reads it only after this module's own reader has checked it
 * (`headerProblem`), and only in a sandbox (router.ts `sandboxedCommand`) —
 * or, on a machine without one, only when an admin asked (`consent`: the
 * Measure button, or a download they started). A downloaded model was chosen
 * and will be loaded anyway; it is measured in the sandbox where there is one.
 */
export function measureWeights(target: MeasureTarget, opts: { consent?: boolean } = {}): Promise<WeightStatus> {
  const ctx = fitToolContext();
  if (!ctx) return Promise.resolve({ report: null, pending: false, reason: "no-runtime" });
  const key = entryKey(target, ctx);
  const current = weightStatus(target, ctx);
  if (current.report || failureStands(key)) return Promise.resolve(current);
  const existing = inflight.get(key);
  if (existing) return existing;
  const unsandboxed = target.local || opts.consent === true ? "allowed" : "refused";
  if (unsandboxed === "refused" && fitSandboxNow() === null) return Promise.resolve(current);
  const job: Promise<WeightStatus> = Promise.all([startup, loadWeightCache()])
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
            return measureOnce(target, ctx, unsandboxed);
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
export function requestWeights(target: MeasureTarget, opts: { consent?: boolean } = {}): void {
  void measureWeights(target, opts);
}

/** As `measureWeights`, but gives up waiting (not measuring) after `ms`. */
export async function measureWeightsWithin(target: MeasureTarget, ms: number, opts: { consent?: boolean } = {}): Promise<WeightStatus> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => { resolve(null); }, ms); });
  try {
    return (await Promise.race([measureWeights(target, opts), timeout])) ?? weightStatus(target);
  } finally {
    clearTimeout(timer);
  }
}

async function measureOnce(target: MeasureTarget, ctx: FitToolContext, unsandboxed: "allowed" | "refused"): Promise<WeightStatus> {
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
      await probeFitSandbox();
      if (unsandboxed === "refused" && fitSandboxNow() === null) return { report: null, pending: false, reason: "not-sandboxed" };
      if (!(await sparseFilesWork())) return fail("no-sparse-files", "this disk cannot hold sparse files");
      stubRoot = path.join(fitStubsDir(), randomBytes(8).toString("hex"));
      const built = await buildStubs(target, stubRoot);
      if (!built.ok) return fail(built.reason, built.detail);
      first = built.first;
    }
    const outcome = await runFitTool(first, ctx, { readDirs: [path.dirname(first)], unsandboxed });
    // Switched while this ran: which build answered is not known, so the
    // answer is kept under neither context.
    const now = fitToolContext();
    if (!now || ctxKey(now) !== ctxKey(ctx)) return { report: null, pending: false, reason: null };
    if (!outcome.ok) {
      // Not a failure of the model: the admin's say-so is what is missing.
      if (outcome.reason === "not-sandboxed") return { report: null, pending: false, reason: "not-sandboxed" };
      return fail(outcome.reason, outcome.detail);
    }
    const parsed = parseFitPrint(outcome.stdout);
    if (!parsed) return fail("measure-failed", "llama-fit-params printed no table");
    const report: WeightReport = ctx.devices === "none" ? { ...parsed, allOnHost: true } : parsed;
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
 * A remote file read from its start through ranged requests: the first asks
 * for `FIRST_READ_BYTES`, each after for twice what is held (up to
 * `MAX_READ_BYTES`), so a part whose header is a few KB costs one small
 * request. A header is read front to back, so what is held is always one
 * prefix of the file. Reads past `MAX_HEADER_BYTES` are refused: only a header
 * is ever wanted, and a file whose header runs past that is not measured.
 */
export function remoteSource(repo: string, revision: string, filePath: string, size: number): ByteSource & { bytes(end: number): Promise<Buffer> } {
  let held: Buffer = Buffer.alloc(0);
  const growTo = async (end: number): Promise<void> => {
    while (held.length < end) {
      const want = Math.min(size, MAX_HEADER_BYTES, Math.max(end, held.length + Math.min(MAX_READ_BYTES, Math.max(FIRST_READ_BYTES, held.length))));
      if (want <= held.length) throw new HeaderTooLarge();
      const got = await hfFetchRange(repo, revision, filePath, held.length, want - 1);
      // A server that ignores the range sends the file from its start.
      const next = got.start === held.length ? Buffer.concat([held, got.bytes]) : got.bytes;
      if (next.length <= held.length) throw new Error(`HuggingFace sent too little of ${filePath}`);
      held = next;
    }
  };
  const read = async (buf: Buffer, off: number, len: number, pos: number): Promise<number> => {
    if (pos >= size) return 0;
    if (pos >= MAX_HEADER_BYTES) throw new HeaderTooLarge();
    const end = Math.min(size, MAX_HEADER_BYTES, pos + len);
    await growTo(end);
    return held.copy(buf, off, pos, end);
  };
  return {
    size,
    read,
    async bytes(end: number): Promise<Buffer> {
      if (end > MAX_HEADER_BYTES) throw new HeaderTooLarge();
      await growTo(end);
      return held.subarray(0, end);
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
      // Checked here, in a memory-safe reader, before llama.cpp's parser sees
      // a byte of it.
      const problem = headerProblem(span, file.size);
      if (problem) return { ok: false, reason: "invalid-header", detail: `${file.path}: ${problem}` };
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

let sparseProbe: Promise<boolean | null> | null = null;
/** How large the probe file is made. */
const PROBE_BYTES = 64 * MIB;

/**
 * Whether the stubs' disk keeps holes as holes. Asked once, with a small file,
 * before any stub is made: on a disk that does not (FAT, exFAT), growing a
 * stub to a model's size would write that many zeros. Windows reports no
 * block counts; there, the flag set before growing is what makes it sparse,
 * and a failure to set it fails that measurement.
 */
export async function sparseFilesWork(): Promise<boolean> {
  if (process.env.LOXAIC_TEST_NO_SPARSE === "1") return false;
  // Only a definite answer is kept: a probe that could not be made (a full
  // disk, a permission, a directory removed under it) asks again next time.
  sparseProbe ??= (async (): Promise<boolean | null> => {
    const dir = fitStubsDir();
    const probe = path.join(dir, `probe-${randomBytes(4).toString("hex")}`);
    try {
      await mkdir(dir, { recursive: true });
      if (process.platform === "win32") {
        await writeSparse(probe, Buffer.alloc(0), PROBE_BYTES);
        return true;
      }
      await writeSparse(probe, Buffer.from("probe"), PROBE_BYTES);
      const s = await stat(probe);
      return s.blocks * 512 < PROBE_BYTES / 2;
    } catch {
      return null;
    } finally {
      await rm(probe, { force: true }).catch(() => undefined);
    }
  })();
  const answer = await sparseProbe;
  if (answer === null) {
    sparseProbe = null;
    throw new Error("could not test whether this disk holds sparse files");
  }
  return answer;
}

let log: (m: string) => void = () => undefined;
/** The boot cleanup; every measurement waits for it, so it never removes a
 * stub a measurement is making. */
let startup: Promise<void> = Promise.resolve();

/**
 * Boot: remove stubs a crash left behind, read the cache, find the sandbox,
 * and log through the server's logger from now on. Measurements wait for it.
 */
export function startWeightReports(logger: (m: string) => void): Promise<void> {
  log = logger;
  startup = (async () => {
    await rm(fitStubsDir(), { recursive: true, force: true }).catch(() => undefined);
    await loadWeightCache();
    await probeFitSandbox();
  })();
  return startup;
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
  return (cpu || r.allOnHost ? r.deviceBytes + r.hostBytes : r.deviceBytes) + w.projectorBytes;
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
/** Test seam: the cache writes queued so far, done. A write still under way
 * when a test removes the file would put the last test's results back. */
export function __weightCacheSavedForTest(): Promise<void> {
  return saveChain;
}

export function __resetWeightReportForTest(): void {
  results.clear();
  failures.clear();
  inflight.clear();
  projectors.clear();
  loaded = null;
  sparseProbe = null;
  startup = Promise.resolve();
}
