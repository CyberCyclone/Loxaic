import { createHash, type Hash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, readFile, rename, rm, stat, truncate, writeFile, type FileHandle } from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { hfEndpoint, hfHeaders } from "./hf.ts";

/**
 * Moving one file's bytes from HuggingFace into `<file>.part`, and the sha256
 * of what landed there.
 *
 * Node's core `http`/`https`, not `fetch`: on the same machine and CDN edge,
 * `fetch` held a single download to about 1 MB/s where `https` and curl ran at
 * line speed. A large file is split into ranges fetched over several
 * connections at once, as HuggingFace's own client does: a fresh release is
 * throttled per connection, and an idle connection takes half of the largest
 * range still running, so one slow connection does not hold up the end.
 *
 * A parallel transfer records its ranges beside the `.part`
 * (`<file>.part.ranges`), so a pause or a restart resumes each range where it
 * stopped. A `.part` with no ranges file is a prefix, as a
 * single-stream transfer writes it (and as this module's own earlier versions
 * left them).
 */

/** Connections per file. Read at call time. */
export function downloadConnections(): number {
  const n = Number(process.env.LLAMA_DOWNLOAD_CONNECTIONS);
  return Number.isInteger(n) && n >= 1 && n <= 32 ? n : 8;
}

/** No range is made smaller than this, so a small file is one stream. Read at
 * call time; a test lowers it to split a few megabytes. */
export function minRangeBytes(): number {
  const n = Number(process.env.LLAMA_DOWNLOAD_MIN_RANGE_BYTES);
  return Number.isInteger(n) && n > 0 ? n : 32 * 1024 * 1024;
}

const MAX_REDIRECTS = 5;
const PERSIST_MS = 2000;
const HASH_READ_BYTES = 4 * 1024 * 1024;

// ── Ranges (pure) ───────────────────────────────────────────────────────────

/** `[start, end)` of the file, written up to `pos`. Together the ranges cover
 * the file exactly, in order. */
export interface Range {
  start: number;
  end: number;
  pos: number;
}

/** A prefix already on disk as one finished range, the rest in up to
 * `connections` ranges of at least `minBytes` each. */
export function planRanges(size: number, prefix: number, connections: number, minBytes: number): Range[] {
  const out: Range[] = prefix > 0 ? [{ start: 0, end: prefix, pos: prefix }] : [];
  const rest = size - prefix;
  if (rest <= 0) return out;
  const n = Math.max(1, Math.min(connections, Math.floor(rest / minBytes)));
  const each = Math.ceil(rest / n);
  for (let start = prefix; start < size; start += each) {
    const end = Math.min(size, start + each);
    out.push({ start, end, pos: start });
  }
  return out;
}

/**
 * Give an idle connection work: the half still to come of the running range
 * with the most left, if both halves would be at least `minBytes`. The range
 * keeps its first half (its connection stops at its new end); the second half
 * is returned and inserted after it, so the list stays in order.
 */
export function splitLargest(ranges: Range[], running: ReadonlySet<Range>, minBytes: number): Range | null {
  let victim: Range | null = null;
  for (const r of ranges) {
    if (!running.has(r)) continue;
    if (!victim || r.end - r.pos > victim.end - victim.pos) victim = r;
  }
  if (!victim) return null;
  const left = victim.end - victim.pos;
  if (left < 2 * minBytes) return null;
  const mid = victim.pos + Math.ceil(left / 2);
  const tail: Range = { start: mid, end: victim.end, pos: mid };
  victim.end = mid;
  ranges.splice(ranges.indexOf(victim) + 1, 0, tail);
  return tail;
}

/** Where the bytes written without a gap from the start of the file end. */
export function contiguousEnd(ranges: readonly Range[]): number {
  let at = 0;
  for (const r of ranges) {
    if (r.start !== at) return at;
    at = r.pos;
    if (r.pos < r.end) return at;
  }
  return at;
}

export function bytesWritten(ranges: readonly Range[]): number {
  return ranges.reduce((n, r) => n + (r.pos - r.start), 0);
}

/** A ranges file, if it describes this file and is well formed; null
 * otherwise. */
export function parseRanges(text: string, size: number, sha256: string): Range[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as { v?: unknown; size?: unknown; sha256?: unknown; ranges?: unknown };
  if (o.v !== 1 || o.size !== size || o.sha256 !== sha256 || !Array.isArray(o.ranges) || o.ranges.length === 0) return null;
  const out: Range[] = [];
  let at = 0;
  for (const item of o.ranges as unknown[]) {
    if (!Array.isArray(item) || item.length !== 3 || !item.every((x) => Number.isSafeInteger(x))) return null;
    const [start, end, pos] = item as [number, number, number];
    if (start !== at || pos < start || pos > end || end <= start) return null;
    out.push({ start, end, pos });
    at = end;
  }
  return at === size ? out : null;
}

export function serializeRanges(ranges: readonly Range[], size: number, sha256: string): string {
  return JSON.stringify({ v: 1, size, sha256, ranges: ranges.map((r) => [r.start, r.end, r.pos]) });
}

// ── Requests ────────────────────────────────────────────────────────────────

export class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${String(status)}`);
    this.status = status;
  }
}
export class StallError extends Error {}
/** The server sent more than the file is said to hold, or than was asked for. */
export class OversizeError extends Error {}
/** A response that stopped before the bytes asked for. */
export class ShortError extends Error {}
class RangeIgnored extends Error {}

/** The token goes only to the HuggingFace endpoint itself, never to the CDN
 * it redirects to. A redirect to plain http is followed only when the
 * endpoint is plain http itself (a local mirror, the tests' mock): from
 * huggingface.co every hop stays https. */
function requestHeaders(url: URL, range: string | null): Record<string, string> {
  const base = hfHeaders();
  const endpoint = new URL(hfEndpoint());
  const headers: Record<string, string> = { "User-Agent": base["User-Agent"] };
  if (url.origin === endpoint.origin && base.Authorization) headers.Authorization = base.Authorization;
  if (range) headers.Range = range;
  return headers;
}

function allowedHop(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && new URL(hfEndpoint()).protocol === "http:");
}

/**
 * GET `url` with `range`, following HuggingFace's redirect to its CDN. The
 * stall timer covers the wait for headers; the caller keeps it running over
 * the body. Destroying the returned body ends the request.
 */
function get(url: string, range: string | null, signal: AbortSignal, stall: Stall): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    let hops = 0;
    const go = (target: URL) => {
      if (!allowedHop(target)) {
        reject(new Error(`HuggingFace redirected the download to a non-https address (${target.host}); it was not followed.`));
        return;
      }
      const mod = target.protocol === "https:" ? https : http;
      const req = mod.get(target, { headers: requestHeaders(target, range), signal }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (++hops > MAX_REDIRECTS) {
            reject(new Error("HuggingFace redirected the download too many times."));
            return;
          }
          go(new URL(res.headers.location, target));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new HttpStatusError(status));
          return;
        }
        stall.watch(res);
        resolve(res);
      });
      stall.watch(req);
      req.on("error", reject);
    };
    go(new URL(url));
  });
}

/** An idle timer for one request: armed while waiting on the network, held
 * while the disk is written (a first write far into an NTFS file zero-fills
 * the gap, which can take a while and says nothing about the connection). */
class Stall {
  readonly ms: number;
  private timer: NodeJS.Timeout | null = null;
  private target: { destroy(err: Error): void } | null = null;
  constructor(ms: number) {
    this.ms = ms;
  }
  watch(target: { destroy(err: Error): void }): void {
    this.target = target;
    this.arm();
  }
  arm(): void {
    this.hold();
    this.timer = setTimeout(() => {
      this.target?.destroy(new StallError("stalled"));
    }, this.ms);
  }
  hold(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** Where a 206's bytes start and how large the server says the file is. A
 * missing `Content-Range` is taken at its word (the start asked for). */
function contentRange(res: IncomingMessage): { start: number; total: number | null } | null {
  const raw = res.headers["content-range"];
  if (!raw) return null;
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(raw);
  if (!m) return null;
  return { start: Number(m[1]), total: m[3] === "*" ? null : Number(m[3]) };
}

// ── The transfer ────────────────────────────────────────────────────────────

export interface TransferInput {
  url: string;
  part: string;
  size: number;
  sha256: string;
  signal: AbortSignal;
  stallMs: number;
  onBytes: (bytes: number) => void;
}

export function rangesPath(part: string): string {
  return `${part}.ranges`;
}

/**
 * Fill `part` with the file's bytes and return their sha256. Throws
 * `StallError`, `OversizeError` (the `.part` is then removed), `ShortError`,
 * `HttpStatusError`, or the abort; otherwise what is on disk is kept for a
 * resume.
 */
export async function transfer(input: TransferInput): Promise<string> {
  const { part, size, sha256 } = input;
  const recorded = await readFile(rangesPath(part), "utf8").then(
    (t) => parseRanges(t, size, sha256),
    () => undefined,
  );
  const onDisk = (await stat(part).catch(() => null))?.size ?? null;
  let ranges: Range[] | null = null;
  let prefix = 0;
  if (recorded && onDisk !== null && recorded.every((r) => r.pos <= onDisk)) {
    ranges = recorded;
  } else {
    // A ranges file without its `.part`, one claiming bytes the `.part` does
    // not hold, or one that does not describe this file is no record of
    // anything: start over. No ranges file means the `.part` is a prefix.
    if (recorded !== undefined) await rm(rangesPath(part), { force: true });
    prefix = recorded === undefined && onDisk !== null && onDisk <= size ? onDisk : 0;
    if (onDisk !== null && prefix === 0) await truncate(part, 0);
  }
  const min = minRangeBytes();
  if (!ranges && downloadConnections() > 1 && size - prefix >= 2 * min) {
    ranges = planRanges(size, prefix, downloadConnections(), min);
  }
  try {
    if (ranges) return await parallel(input, ranges);
  } catch (err) {
    if (!(err instanceof RangeIgnored)) throw err;
    await rm(rangesPath(part), { force: true });
    prefix = 0;
  }
  return single(input, prefix);
}

/** One stream from `offset`, appended to the `.part`: the path for a small
 * file, one connection, or a server that ignores `Range`. */
async function single(input: TransferInput, offsetIn: number): Promise<string> {
  const { part, size } = input;
  let offset = offsetIn;
  const stall = new Stall(input.stallMs);
  let res: IncomingMessage;
  try {
    res = await get(input.url, offset > 0 ? `bytes=${String(offset)}-` : null, input.signal, stall);
  } finally {
    stall.hold();
  }
  // A server that ignores Range answers 200 with the whole file: start over
  // rather than appending the beginning to the middle.
  if (offset > 0 && res.statusCode !== 206) offset = 0;
  const hash = createHash("sha256");
  if (offset > 0) await hashFile(part, hash);
  let written = offset;
  input.onBytes(written);
  stall.arm();
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      stall.arm();
      written += chunk.length;
      // Stopped here, before it writes past the disk margin reserved for the
      // declared size — not after the pipeline has finished.
      if (written > size) {
        cb(new OversizeError("oversize"));
        return;
      }
      hash.update(chunk);
      input.onBytes(written);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(res, counter, createWriteStream(part, { flags: offset > 0 ? "a" : "w" }), { signal: input.signal });
  } catch (err) {
    if (err instanceof OversizeError) await rm(part, { force: true });
    throw err;
  } finally {
    stall.hold();
  }
  if (written !== size) throw new ShortError(String(written));
  return hash.digest("hex");
}

async function hashFile(file: string, hash: Hash): Promise<void> {
  await pipeline(createReadStream(file), new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      cb();
    },
  }));
}

async function parallel(input: TransferInput, ranges: Range[]): Promise<string> {
  const { part, size, sha256 } = input;
  const connections = downloadConnections();
  const min = minRangeBytes();
  const ctl = new AbortController();
  const signal = AbortSignal.any([input.signal, ctl.signal]);
  const running = new Set<Range>();
  // The first error ends every connection; set from inside the workers.
  const state: { failure: Error | null } = { failure: null };
  const fail = (err: unknown) => {
    state.failure ??= err instanceof Error ? err : new Error(String(err));
    ctl.abort();
  };

  // The record goes down before any byte lands outside the prefix, so a
  // `.part` with gaps in it is never taken for a prefix. One failed write
  // (a full disk) does not stop the next from being tried.
  let persisting: Promise<void> = Promise.resolve();
  const persist = () => {
    const text = serializeRanges(ranges, size, sha256);
    persisting = persisting.catch(() => undefined).then(async () => {
      const tmp = `${rangesPath(part)}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, rangesPath(part));
    });
    return persisting;
  };
  await persist();
  const fh = await open(part, (await stat(part).catch(() => null)) ? "r+" : "w+");

  // Hashed in file order as the start of the file fills in, read back from the
  // page cache, so the end of a download is not a full re-read of the file.
  const hash = createHash("sha256");
  let hashed = 0;
  let hashing: Promise<void> = Promise.resolve();
  const advanceHash = () => {
    hashing = hashing.then(async () => {
      const to = contiguousEnd(ranges);
      if (to > hashed) {
        await hashRange(fh, hash, hashed, to);
        hashed = to;
      }
    });
    return hashing;
  };

  input.onBytes(bytesWritten(ranges));
  const timer = setInterval(() => {
    void persist().catch(() => undefined);
    void advanceHash().catch(fail);
  }, PERSIST_MS);

  const next = (): Range | null => {
    const waiting = ranges.find((r) => r.pos < r.end && !running.has(r));
    return waiting ?? splitLargest(ranges, running, min);
  };
  const worker = async () => {
    for (;;) {
      if (state.failure) return;
      const r = next();
      if (!r) return;
      running.add(r);
      try {
        await pull(input, fh, r, signal, () => { input.onBytes(bytesWritten(ranges)); });
      } catch (err) {
        fail(err);
      } finally {
        running.delete(r);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: connections }, worker));
  } finally {
    clearInterval(timer);
  }
  try {
    await persist();
    if (state.failure) {
      if (state.failure instanceof OversizeError) {
        await fh.close();
        await rm(part, { force: true });
        await rm(rangesPath(part), { force: true });
      }
      throw state.failure;
    }
    await advanceHash();
    return hash.digest("hex");
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function hashRange(fh: FileHandle, hash: Hash, from: number, to: number): Promise<void> {
  const buf = Buffer.allocUnsafe(Math.min(HASH_READ_BYTES, to - from));
  for (let at = from; at < to; ) {
    const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, to - at), at);
    if (bytesRead === 0) throw new ShortError(String(at));
    hash.update(buf.subarray(0, bytesRead));
    at += bytesRead;
  }
}

/** One connection filling one range from its `pos`, until it reaches the
 * range's end — which a split may move closer while it runs. */
async function pull(input: TransferInput, fh: FileHandle, r: Range, signal: AbortSignal, progress: () => void): Promise<void> {
  const from = r.pos;
  const asked = r.end;
  const stall = new Stall(input.stallMs);
  let res: IncomingMessage;
  try {
    // Armed on the body from here: headers followed by silence is a stall too.
    res = await get(input.url, `bytes=${String(from)}-${String(asked - 1)}`, signal, stall);
  } catch (err) {
    stall.hold();
    throw err;
  }
  try {
    if (res.statusCode !== 206) throw new RangeIgnored("200");
    const cr = contentRange(res);
    if (cr && cr.start !== from) throw new Error(`HuggingFace answered bytes from ${String(cr.start)} when asked for ${String(from)}.`);
    if (cr?.total != null && cr.total > input.size) throw new OversizeError("oversize");
    let received = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      // More than the range asked for is a server not sending the file that
      // was asked for: stopped before it is written.
      received += chunk.length;
      if (received > asked - from) throw new OversizeError("oversize");
      const take = Math.min(chunk.length, r.end - r.pos);
      if (take > 0) {
        stall.hold();
        await fh.write(chunk, 0, take, r.pos);
        // A split during the write may have moved the end inside what was just
        // written; the new range rewrites those same bytes.
        r.pos = Math.min(r.pos + take, r.end);
        progress();
        stall.arm();
      }
      if (r.pos >= r.end) break;
    }
  } finally {
    stall.hold();
    res.destroy();
  }
  if (r.pos < r.end) throw new ShortError(String(r.pos));
}
