/**
 * Which GitHub repository a clone's `origin` is, as `owner/name`, from any
 * of the spellings git leaves there: `https://github.com/o/n(.git)`, with or
 * without credentials or a trailing slash, `git@github.com:o/n.git` and
 * `ssh://git@github.com/o/n.git`. Null for anything else (another host, a
 * local path), which then matches no repository.
 *
 * Pure, and shared by the server's listing of a device's folders and its check
 * of a folder chosen from it (agent/workspace.ts).
 */
export function repoOfOrigin(origin: string, host = "github.com"): string | null {
  const url = origin.trim();
  const escaped = host.replace(/\./g, "\\.");
  const patterns = [
    new RegExp(`^https?://(?:[^@/]+@)?${escaped}/([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"),
    new RegExp(`^ssh://(?:[^@/]+@)?${escaped}(?::\\d+)?/([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"),
    new RegExp(`^[^@\\s]+@${escaped}:([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(url);
    if (m) return `${m[1]}/${m[2]}`;
  }
  return null;
}

/** Whether two `owner/name` slugs are the same repository (GitHub ignores case). */
export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
