/**
 * The shell an agent's commands run in on this machine.
 *
 * Everywhere but Windows that is `bash` from the PATH, as it always was. On
 * Windows the only bash the tools are written for is Git for Windows' MSYS
 * bash: every builtin, checkpoint and instructions script is a bash script,
 * and `find`, `awk`, `rg`'s callers and `git` must be the MSYS ones. Two traps
 * this avoids:
 *
 * - `C:\Windows\System32\bash.exe` is the WSL launcher. It runs commands in a
 *   Linux VM that sees `C:` as `/mnt/c`, so every path the server sends would
 *   be wrong, if WSL is even installed.
 * - Git's `bin\bash.exe` is a launcher too; killing it leaves the real bash it
 *   started running. `usr\bin\bash.exe` is the real one.
 *
 * Found once, when the executor starts. Everything it touches is injected, so
 * the search is tested on any OS.
 */
import path from "node:path";

export interface ShellProbe {
  platform: string;
  env: Record<string, string | undefined>;
  exists: (p: string) => boolean;
  realpath: (p: string) => string;
  /** Runs `bash -c 'uname -o'`, answering its stdout, or null if it failed. */
  run: (bash: string, env: Record<string, string>) => string | null;
}

export interface Shell {
  /** The bash to run a `bash`/`sh` command with. */
  path: string;
  /** Environment to add to every command and terminal, before its own. */
  env: Record<string, string>;
}

/** The value of `name` in `env`, whatever its case (Windows: `Path`). */
export function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function gitRoots(probe: ShellProbe): string[] {
  const p = path.win32;
  const roots: string[] = [];
  // Git on the PATH: its `cmd\git.exe` (the installer's default), or
  // `bin\git.exe` / `mingw64\bin\git.exe`, all under the install's root.
  for (const dir of (envValue(probe.env, "PATH") ?? "").split(";").filter(Boolean)) {
    if (!probe.exists(p.join(dir, "git.exe"))) continue;
    const up = p.dirname(dir);
    roots.push(p.basename(up).toLowerCase() === "mingw64" ? p.dirname(up) : up);
  }
  for (const base of [envValue(probe.env, "ProgramFiles"), envValue(probe.env, "ProgramFiles(x86)")]) {
    if (base) roots.push(p.join(base, "Git"));
  }
  const local = envValue(probe.env, "LOCALAPPDATA");
  if (local) roots.push(p.join(local, "Programs", "Git"));
  return roots;
}

/** Never the WSL launcher, nor the Store's execution aliases. */
function isRefused(real: string, probe: ShellProbe): boolean {
  const lower = real.toLowerCase();
  const systemRoot = (envValue(probe.env, "SystemRoot") ?? "C:\\Windows").toLowerCase();
  return lower.startsWith(`${systemRoot}\\`) || lower.includes("\\windowsapps\\");
}

/** PATH, MSYSTEM and HOME for a Git Bash rooted at `gitRoot`. */
export function shellEnv(gitRoot: string, base: Record<string, string | undefined>): Record<string, string> {
  const p = path.win32;
  const prefix = [p.join(gitRoot, "mingw64", "bin"), p.join(gitRoot, "usr", "bin")].join(";");
  const current = envValue(base, "PATH");
  const env: Record<string, string> = {
    // MSYS tools first, so `find` is GNU find and not Windows' find.exe.
    PATH: current ? `${prefix};${current}` : prefix,
    MSYSTEM: "MINGW64",
    // `bash -l` otherwise starts in $HOME, not the directory it was given.
    CHERE_INVOKING: "1",
  };
  const home = envValue(base, "HOME") ?? envValue(base, "USERPROFILE");
  if (home) env.HOME = home;
  return env;
}

/**
 * This machine's shell: undefined where commands simply run `bash` from the
 * PATH (not Windows), null on Windows with no usable Git Bash.
 */
export function findShell(probe: ShellProbe): Shell | null | undefined {
  if (probe.platform !== "win32") return undefined;
  const p = path.win32;
  const candidates: { bash: string; root: string }[] = [];
  const explicit = envValue(probe.env, "LOXAIC_BASH");
  if (explicit) candidates.push({ bash: explicit, root: p.dirname(p.dirname(p.dirname(explicit))) });
  for (const root of gitRoots(probe)) candidates.push({ bash: p.join(root, "usr", "bin", "bash.exe"), root });

  for (const { bash, root } of candidates) {
    if (!probe.exists(bash)) continue;
    let real: string;
    try {
      real = probe.realpath(bash);
    } catch {
      continue;
    }
    if (isRefused(real, probe)) continue;
    const env = shellEnv(root, probe.env);
    // MSYS, and nothing else that happens to be called bash.exe.
    if (probe.run(real, env)?.trim() !== "Msys") continue;
    return { path: real, env };
  }
  return null;
}

/** What a command on Windows needs when no Git Bash was found. */
export const NO_SHELL_MESSAGE = "Install Git for Windows (git-scm.com) to run commands on this machine, then restart Loxaic.";

/**
 * `base` with `layers` over it, matching keys without regard to case on
 * Windows, where `Path` and `PATH` are one variable: setting `PATH` beside an
 * inherited `Path` gives the child two, and which one wins is not defined.
 */
export function mergeEnv(
  base: Record<string, string | undefined>,
  layers: (Record<string, string> | undefined)[],
  platform: string = process.platform,
): Record<string, string> {
  // Keyed by the name as the OS compares it; the spelling kept is the last set.
  const byName = new Map<string, [string, string]>();
  const nameOf = (k: string) => (platform === "win32" ? k.toLowerCase() : k);
  for (const [k, v] of Object.entries(base)) if (v !== undefined) byName.set(nameOf(k), [k, v]);
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) byName.set(nameOf(k), [k, v]);
  }
  return Object.fromEntries(byName.values());
}
