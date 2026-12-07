/**
 * How a path on a Windows machine crosses the wire: `C:/Users/me/work`, with
 * forward slashes and an uppercase drive letter.
 *
 * That one form is read correctly by Node on Windows, by every tool in Git
 * Bash, and by native Windows programs, and it keeps working with the
 * `posix.join` / `posix.relative` string handling the server already does on
 * a handle's workdir (checkpoints, project instructions, skills). Only the
 * checks that ask "is this absolute, and under which root?" need to know about
 * drives (`resolvePath`, `isUnderAnnouncedRoot`, `isSensitiveWrite`).
 *
 * Pure, and imported by the server as well as the executor: no Node path
 * module, whose behaviour depends on the OS it happens to run on.
 */

const DRIVE_RE = /^([A-Za-z]):[\\/]/;

/** `C:\x`, `c:/x`: a path that starts at a drive. */
export function isDrivePath(p: string): boolean {
  return DRIVE_RE.test(p);
}

/**
 * A path as this machine sends it. On win32, separators become `/` and the
 * drive letter is uppercased; elsewhere it is returned as given.
 */
export function toWirePath(p: string, platform: string = process.platform): string {
  if (platform !== "win32") return p;
  const slashed = p.replace(/\\/g, "/");
  return DRIVE_RE.test(slashed) ? `${slashed[0].toUpperCase()}${slashed.slice(1)}` : slashed;
}

/**
 * Git Bash's spelling of a drive path (`/c/Users/me`) as the wire form
 * (`C:/Users/me`), or null when it is not one. What a model that learnt its
 * shell on Git Bash will sometimes write.
 */
export function msysToDrive(p: string): string | null {
  const m = /^\/([A-Za-z])(\/.*|)$/.exec(p);
  if (!m) return null;
  return `${m[1].toUpperCase()}:${m[2] === "" ? "/" : m[2]}`;
}

/** A path segment as NTFS resolves it: no stream suffix, no trailing dots or spaces, any case. */
function ntfsName(segment: string): string {
  // A drive (`C:`) is the one segment a colon belongs to.
  const named = /^[A-Za-z]:$/.test(segment) ? segment : segment.replace(/:.*$/, "");
  return named.replace(/[. ]+$/, "").toLowerCase();
}

/**
 * Whether a path segment reaches a `.git` directory on some machine:
 * `.git`, and on Windows also `.GIT`, `.git.`, `.git::$INDEX_ALLOCATION` and
 * the 8.3 short name `GIT~1`. Used where a write into `.git` must be asked
 * about (permissions/isolation.ts, permissions/bash/rules.ts); a stricter
 * reading on macOS or Linux only asks more often.
 */
export function isGitSegment(segment: string): boolean {
  const name = ntfsName(segment);
  return name === ".git" || /^git~\d+$/.test(name);
}

/** `..`, and any run of two or more dots (Windows drops trailing dots, so `...` climbs too). */
export function isParentSegment(segment: string): boolean {
  return /^\.{2,}[. ]*$/.test(segment.replace(/:.*$/, ""));
}
