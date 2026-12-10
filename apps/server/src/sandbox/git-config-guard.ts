/**
 * Which keys in a clone's own `.git/config` would make git run a command, or
 * fetch from somewhere else, when Loxaic runs `git fetch` and
 * `git worktree add` there on the person's machine (executor-provider.ts).
 *
 * That config is not the person's to vouch for: any agent that has worked in
 * the folder may have written it, a container-isolated one included, and git
 * obeys it on the host. `gitSafeArgs` turns off hooks and fsmonitor; these are
 * the rest. The person's global config is theirs and is not read here.
 *
 * Pure: it reads `git config --local --includes --null --list` output.
 */

/** git-lfs's own filter, as `git lfs install --local` writes it. */
const LFS_FILTER: Record<string, string> = {
  "filter.lfs.clean": "git-lfs clean -- %f",
  "filter.lfs.smudge": "git-lfs smudge -- %f",
  "filter.lfs.process": "git-lfs filter-process",
  "filter.lfs.required": "true",
};

/** A key git may run, or follow to another source, during a fetch or a checkout. */
function isUnsafe(key: string, value: string): boolean {
  if (key in LFS_FILTER) return LFS_FILTER[key] !== value;
  // Smudge, clean and process drivers run on checkout; `required` alone runs nothing.
  if (/^filter\..+\.(clean|smudge|process)$/.test(key)) return true;
  if (key.startsWith("credential.")) return true;
  if (["core.sshcommand", "core.askpass", "core.gitproxy", "core.fsmonitor", "core.hookspath", "core.alternaterefscommand"].includes(key)) return true;
  if (/^remote\..+\.(uploadpack|receivepack|proxy|lfsurl)$/.test(key)) return true;
  // Another source in place of GitHub, or a protocol that runs a command (`ext::`).
  if (key.startsWith("url.") || key.startsWith("protocol.") || key.startsWith("http.") || key === "lfs.url") return true;
  // Read with --includes, but a conditional include can change with the branch.
  if (key === "include.path" || key.startsWith("includeif.")) return true;
  return false;
}

/** The unsafe keys in `git config --local --includes --null --list` output,
 * lower-cased as git reports them, each once and in order. */
export function unsafeGitConfig(listNull: string): string[] {
  const out: string[] = [];
  for (const entry of listNull.split("\0")) {
    if (entry === "") continue;
    const nl = entry.indexOf("\n");
    const key = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    const value = nl === -1 ? "" : entry.slice(nl + 1);
    if (isUnsafe(key, value) && !out.includes(key)) out.push(key);
  }
  return out;
}
