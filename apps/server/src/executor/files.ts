/**
 * `fs_read`, `grep` and `glob` on the user's own Windows machine, done here in
 * Node rather than by shelling out to `awk` and `rg`.
 *
 * Git Bash has awk but no rg, and a line count read through a Windows file's
 * CRLFs comes out wrong anyway. Doing it here also keeps each answer to one
 * round trip, and lets the walk refuse what a shell would follow. On macOS and
 * Linux the executor does not announce `files` (main.ts), so the server keeps
 * using rg and awk there.
 *
 * - The caller hands in a path already resolved inside an approved folder
 *   (service.ts `resolveInside`); the walk then never follows a symlink, file
 *   or directory, so it cannot be led out of that folder by one.
 * - `.git` and `node_modules` are skipped, and hidden files by grep (as `rg`
 *   does by default); glob lists hidden files, as the old `rg --files --hidden`
 *   did. Unlike `rg`, nothing reads `.gitignore`.
 * - Binary files (a NUL in the first 8 KB) and files over 2 MB are not
 *   searched, and every answer is capped: in matches, in bytes, and each line
 *   in length.
 * - A grep pattern is the model's, and a JavaScript RegExp can backtrack
 *   without bound, so it is tested in a worker thread (GREP_WORKER) that is
 *   terminated at GREP_DEADLINE_MS or on abort. This thread, which answers
 *   every other call, never runs the pattern itself.
 *
 * Lines are split on `\n` with a trailing `\r` dropped, as rg and awk count
 * them (a lone `\r` is not a line break). Paths in answers are on the wire
 * form (paths.ts).
 */
import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { toWirePath } from "./paths.ts";

export const MAX_MATCHES = 500;
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
/** Bound on the files one walk looks at, so a huge tree costs a known amount. */
export const MAX_WALK_FILES = 50_000;
/** Same cap as a command's output (sandbox/exec-common.ts). */
export const MAX_READ_BYTES = 256 * 1024;
/** A grep match longer than this is cut, as `rg --max-columns` does. */
export const MAX_MATCH_CHARS = 500;
/** An fs_read line longer than this is cut, so one line can never fill a page. */
export const MAX_LINE_BYTES = 64 * 1024;
/**
 * Under the server's own 35 s wait for a grep (sandbox/executor-provider.ts),
 * so the model gets this answer rather than a bare timeout.
 */
export const GREP_DEADLINE_MS = 30_000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

export interface FileVerbOptions {
  signal?: AbortSignal;
  /** Tests only: a shorter deadline than GREP_DEADLINE_MS. */
  deadlineMs?: number;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("cancelled");
}

async function* walk(start: string, opts: { hidden: boolean; signal?: AbortSignal }): AsyncGenerator<string> {
  let seen = 0;
  const stack = [start];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    throwIfAborted(opts.signal);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // Unreadable or vanished: skip it, as rg does.
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (!opts.hidden && entry.name.startsWith(".")) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(abs);
      } else if (entry.isFile()) {
        if (++seen > MAX_WALK_FILES) return;
        yield abs;
      }
    }
  }
}

/** The files to look in: `target` itself when it is a file, else its tree. */
async function* filesUnder(target: string, opts: { hidden: boolean; signal?: AbortSignal }): AsyncGenerator<string> {
  const info = await lstat(target);
  if (info.isSymbolicLink()) return;
  if (info.isFile()) {
    yield target;
    return;
  }
  if (info.isDirectory()) yield* walk(target, opts);
}

/**
 * `rg --smart-case`: case-insensitive unless the pattern has an uppercase
 * letter. Escapes (`\S`, `\W`, `\p{Lu}`) are not letters of the text, so they
 * do not count. A leading `(?i)`, which rg accepts and a JavaScript RegExp
 * does not, is taken as the `i` flag.
 */
export function smartCaseRegExp(pattern: string): RegExp {
  const inline = /^\(\?i\)/.exec(pattern);
  const source = inline ? pattern.slice(inline[0].length) : pattern;
  const literal = source.replace(/\\[pP]\{[^}]*\}|\\./g, "");
  return new RegExp(source, inline || !/[A-Z]/.test(literal) ? "i" : "");
}

/**
 * The grep worker: code with no imports, run from a string so it needs no
 * file of its own beside the bundled executor (tsup builds one file per entry,
 * and the desktop ships only dist/). It is plain JavaScript on purpose: a
 * function's `toString()` would carry whatever helpers the TypeScript
 * transform inserted. It answers each `{text, max}` with `[index, line]` for
 * each matching line, splitting lines as the comment at the top says.
 */
const GREP_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const re = new RegExp(workerData.source, workerData.flags);
parentPort.on("message", ({ text, max }) => {
  const hits = [];
  let start = 0;
  for (let i = 0; start < text.length && hits.length < max; i++) {
    let end = text.indexOf("\\n", start);
    if (end === -1) end = text.length;
    let line = text.slice(start, end);
    if (line.endsWith("\\r")) line = line.slice(0, -1);
    if (re.test(line)) hits.push([i, line]);
    start = end + 1;
  }
  parentPort.postMessage(hits);
});
`;

type Hit = [index: number, line: string];

/** A pattern tested off this thread, with one deadline for every file. */
class GrepWorker {
  private readonly worker: Worker;
  private readonly timer: ReturnType<typeof setTimeout>;
  private failed: Error | null = null;
  private pending: { resolve: (hits: Hit[]) => void; reject: (err: Error) => void } | null = null;
  private readonly signal: AbortSignal | undefined;
  private readonly onAbort = () => { this.fail(new Error("cancelled")); };

  constructor(re: RegExp, deadlineMs: number, signal: AbortSignal | undefined) {
    this.signal = signal;
    this.worker = new Worker(GREP_WORKER, { eval: true, workerData: { source: re.source, flags: re.flags } });
    this.worker.on("message", (hits: Hit[]) => {
      const p = this.pending;
      this.pending = null;
      p?.resolve(hits);
    });
    this.worker.on("error", (err) => { this.fail(err); });
    this.timer = setTimeout(() => {
      this.fail(new Error(
        `the pattern took longer than ${String(Math.round(deadlineMs / 1000))} s to search, so it was stopped; `
        + "try a simpler one (a nested repeat such as (a+)+ can run for ever)",
      ));
    }, deadlineMs);
    signal?.addEventListener("abort", this.onAbort, { once: true });
    // Re-checked after attaching: a listener on an already-aborted signal never fires.
    if (signal?.aborted) this.onAbort();
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = err;
    void this.worker.terminate();
    const p = this.pending;
    this.pending = null;
    p?.reject(err);
  }

  match(text: string, max: number): Promise<Hit[]> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.worker.postMessage({ text, max });
    });
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.signal?.removeEventListener("abort", this.onAbort);
    await this.worker.terminate();
  }
}

/** A matched line as rg prints it with `--max-columns`. */
function clip(line: string): string {
  if (line.length <= MAX_MATCH_CHARS) return line;
  return `${line.slice(0, MAX_MATCH_CHARS)} … [line cut: ${String(line.length)} characters]`;
}

/**
 * Lines matching `pattern` (a JavaScript regular expression, smart case), as
 * `path:line:text`, up to MAX_MATCHES and MAX_READ_BYTES; when the byte cap
 * cuts the list short, its last entry says so.
 */
export async function grepFiles(target: string, pattern: string, opts: FileVerbOptions = {}): Promise<string[]> {
  let re: RegExp;
  try {
    re = smartCaseRegExp(pattern);
  } catch (err) {
    throw new Error(`invalid pattern: ${(err as Error).message}`);
  }
  throwIfAborted(opts.signal);
  const worker = new GrepWorker(re, opts.deadlineMs ?? GREP_DEADLINE_MS, opts.signal);
  const out: string[] = [];
  let bytes = 0;
  try {
    for await (const file of filesUnder(target, { hidden: false, ...(opts.signal ? { signal: opts.signal } : {}) })) {
      let buf: Buffer;
      try {
        const info = await lstat(file);
        if (info.size > MAX_SEARCH_FILE_BYTES) continue;
        // Read whole (it is at most 2 MB) rather than streamed: nothing is
        // left open when the caps below stop the search early.
        buf = await readFile(file);
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue; // Binary.
      const hits = await worker.match(buf.toString("utf8"), MAX_MATCHES - out.length);
      for (const [index, line] of hits) {
        const entry = `${toWirePath(file)}:${String(index + 1)}:${clip(line)}`;
        bytes += Buffer.byteLength(entry) + 1;
        if (bytes > MAX_READ_BYTES) {
          out.push(`[stopped at ${String(MAX_READ_BYTES / 1024)} KB of matches: narrow the pattern or the path]`);
          return out;
        }
        out.push(entry);
      }
      if (out.length >= MAX_MATCHES) return out;
    }
    return out;
  } finally {
    await worker.close();
  }
}

/** Files under `target` whose path relative to it matches the glob, up to MAX_MATCHES. */
export async function globFiles(target: string, pattern: string, opts: FileVerbOptions = {}): Promise<string[]> {
  const out: string[] = [];
  // A bare name ("*.ts") matches at any depth, as rg's --glob does.
  const patterns = pattern.includes("/") ? [pattern] : [pattern, `**/${pattern}`];
  for await (const file of filesUnder(target, { hidden: true, ...(opts.signal ? { signal: opts.signal } : {}) })) {
    const rel = path.relative(target, file).split(path.sep).join("/");
    // A glob's `*` skips a leading dot; rg's --hidden does not. So a hidden
    // name is also tried without its dot: `*.ts` lists `.eslintrc.ts`.
    const undotted = rel.replace(/(^|\/)\./g, "$1");
    if (patterns.some((p) => path.posix.matchesGlob(rel, p) || path.posix.matchesGlob(undotted, p))) {
      out.push(toWirePath(file));
      if (out.length >= MAX_MATCHES) break;
    }
  }
  return out;
}

export interface ReadLinesResult {
  /** `N\tline` per line from `offset`, each ending in `\n`. */
  text: string;
  /** Lines in the whole file. */
  total: number;
}

const READ_CHUNK = 64 * 1024;
const CR = 0x0d;
const LF = 0x0a;

/**
 * Lines `offset` to `offset + limit - 1`, numbered as `fs_read` shows them,
 * and the file's total line count. Read in chunks: each line keeps at most
 * MAX_LINE_BYTES (the rest is counted, not held), and lines stop being added
 * at MAX_READ_BYTES, so a long-lined file pages rather than overflowing; the
 * caller reads the last number printed to know where it stopped. The first
 * line asked for is always printed, cut if need be, so a page is never empty.
 */
export async function readLines(file: string, offset: number, limit: number, opts: FileVerbOptions = {}): Promise<ReadLinesResult> {
  const end = offset + limit - 1;
  let total = 0;
  let bytes = 0;
  let full = false;
  const parts: string[] = [];
  // The line being read: its first MAX_LINE_BYTES, and its whole length.
  let kept: Buffer[] = [];
  let keptBytes = 0;
  let lineBytes = 0;
  // A CR at the end of a chunk: text, or half of a CRLF, by the next byte.
  let heldCR = false;

  const take = (seg: Buffer) => {
    lineBytes += seg.length;
    const room = MAX_LINE_BYTES - keptBytes;
    if (room <= 0 || seg.length === 0) return;
    const part = seg.length > room ? seg.subarray(0, room) : seg;
    kept.push(Buffer.from(part));
    keptBytes += part.length;
  };

  const finishLine = () => {
    total++;
    if (!full && total >= offset && total <= end) {
      let text = Buffer.concat(kept, keptBytes).toString("utf8");
      if (lineBytes > MAX_LINE_BYTES) text = `${text} … [line cut: ${String(lineBytes)} bytes]`;
      const row = `${String(total)}\t${text}\n`;
      const size = Buffer.byteLength(row);
      if (parts.length > 0 && bytes + size > MAX_READ_BYTES) {
        full = true;
      } else {
        bytes += size;
        parts.push(row);
      }
    }
    kept = [];
    keptBytes = 0;
    lineBytes = 0;
  };

  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    for (;;) {
      throwIfAborted(opts.signal);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      let start = 0;
      while (start <= bytesRead) {
        const nl = buf.indexOf(LF, start);
        const endsLine = nl !== -1 && nl < bytesRead;
        const stop = endsLine ? nl : bytesRead;
        let seg = buf.subarray(start, stop);
        if (heldCR) {
          // Text after all, unless the line ends right here.
          if (!(endsLine && seg.length === 0)) take(Buffer.from([CR]));
          heldCR = false;
        }
        if (seg.length > 0 && seg[seg.length - 1] === CR) {
          seg = seg.subarray(0, seg.length - 1);
          if (!endsLine) heldCR = true;
        }
        take(seg);
        if (!endsLine) break;
        finishLine();
        start = stop + 1;
      }
    }
    // A last line with no newline after it is still a line (a "\r" just
    // before the end is dropped, as for "\r\n"); a trailing newline does not
    // start an empty one.
    if (lineBytes > 0 || heldCR) finishLine();
  } finally {
    await fh.close();
  }
  return { text: parts.join(""), total };
}
