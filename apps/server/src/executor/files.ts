/**
 * `fs_read`, `grep` and `glob` on the user's own machine, done here in Node
 * rather than by shelling out to `awk` and `rg`.
 *
 * On macOS and Linux those tools are usually there; on Windows they are not
 * (Git Bash has awk but no rg), and a line count read through a Windows
 * file's CRLFs comes out wrong anyway. Doing it here also keeps each answer to
 * one round trip, and lets the walk refuse what a shell would follow:
 *
 * - The caller hands in a path already resolved inside an approved folder
 *   (service.ts `resolveInside`); the walk then never follows a symlink, file
 *   or directory, so it cannot be led out of that folder by one.
 * - `.git` and `node_modules` are skipped, and hidden files by grep (as `rg`
 *   does by default); glob lists hidden files, as the old `rg --files --hidden`
 *   did. Unlike `rg`, nothing reads `.gitignore`.
 * - Binary files (a NUL in the first 8 KB) and files over 2 MB are not
 *   searched, and every answer is capped.
 *
 * Paths in answers are on the wire form (paths.ts).
 */
import { createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { toWirePath } from "./paths.ts";

export const MAX_MATCHES = 500;
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
/** Bound on the files one walk looks at, so a huge tree costs a known amount. */
export const MAX_WALK_FILES = 50_000;
/** Same cap as a command's output (sandbox/exec-common.ts). */
export const MAX_READ_BYTES = 256 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);

async function* walk(start: string, opts: { hidden: boolean }): AsyncGenerator<string> {
  let seen = 0;
  const stack = [start];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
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
async function* filesUnder(target: string, opts: { hidden: boolean }): AsyncGenerator<string> {
  const info = await lstat(target);
  if (info.isSymbolicLink()) return;
  if (info.isFile()) {
    yield target;
    return;
  }
  if (info.isDirectory()) yield* walk(target, opts);
}

async function looksBinary(file: string): Promise<boolean> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

/** `rg --smart-case`: case-insensitive unless the pattern has an uppercase letter. */
export function smartCaseRegExp(pattern: string): RegExp {
  return new RegExp(pattern, /[A-Z]/.test(pattern) ? "" : "i");
}

/**
 * Lines matching `pattern` (a JavaScript regular expression, smart case), as
 * `path:line:text`, up to MAX_MATCHES.
 */
export async function grepFiles(target: string, pattern: string): Promise<string[]> {
  let re: RegExp;
  try {
    re = smartCaseRegExp(pattern);
  } catch (err) {
    throw new Error(`invalid pattern: ${(err as Error).message}`);
  }
  const out: string[] = [];
  for await (const file of filesUnder(target, { hidden: false })) {
    try {
      const info = await lstat(file);
      if (info.size > MAX_SEARCH_FILE_BYTES || (await looksBinary(file))) continue;
    } catch {
      continue;
    }
    const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    let n = 0;
    for await (const line of lines) {
      n++;
      if (!re.test(line)) continue;
      out.push(`${toWirePath(file)}:${String(n)}:${line}`);
      if (out.length >= MAX_MATCHES) {
        lines.close();
        return out;
      }
    }
  }
  return out;
}

/** Files under `target` whose path relative to it matches the glob, up to MAX_MATCHES. */
export async function globFiles(target: string, pattern: string): Promise<string[]> {
  const out: string[] = [];
  // A bare name ("*.ts") matches at any depth, as rg's --glob does.
  const patterns = pattern.includes("/") ? [pattern] : [pattern, `**/${pattern}`];
  for await (const file of filesUnder(target, { hidden: true })) {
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

/**
 * Lines `offset` to `offset + limit - 1`, numbered as `fs_read` shows them,
 * and the file's total line count. Stops adding lines at MAX_READ_BYTES, so a
 * long-lined file pages rather than overflowing; the caller reads the last
 * number printed to know where it stopped.
 */
export async function readLines(file: string, offset: number, limit: number): Promise<ReadLinesResult> {
  const end = offset + limit - 1;
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let total = 0;
  let bytes = 0;
  let full = false;
  const parts: string[] = [];
  for await (const line of lines) {
    total++;
    if (full || total < offset || total > end) continue;
    const row = `${String(total)}\t${line}\n`;
    bytes += Buffer.byteLength(row);
    if (bytes > MAX_READ_BYTES) {
      full = true;
      continue;
    }
    parts.push(row);
  }
  return { text: parts.join(""), total };
}
