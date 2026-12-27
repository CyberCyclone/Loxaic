import { describe, expect, it } from "vitest";
import { findShell, mergeEnv, shellEnv, type ShellProbe } from "../shell.ts";

const GIT = "C:\\Program Files\\Git";
const GIT_BASH = `${GIT}\\usr\\bin\\bash.exe`;

/** A Windows machine with these files, where each listed bash says `uname`. */
function probe(files: string[], opts: { env?: Record<string, string>; uname?: Record<string, string>; links?: Record<string, string> } = {}): ShellProbe & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", ...opts.env },
    exists: (p) => files.includes(p),
    realpath: (p) => opts.links?.[p] ?? p,
    run: (bash) => {
      ran.push(bash);
      return opts.uname?.[bash] ?? "Msys\n";
    },
  };
}

describe("finding the shell", () => {
  it("is not a question off Windows: commands run bash from the PATH", () => {
    expect(findShell({ ...probe([]), platform: "linux" })).toBeUndefined();
  });

  it("finds Git Bash's real bash, never its launcher in bin", () => {
    const shell = findShell(probe([`${GIT}\\bin\\bash.exe`, GIT_BASH]));
    expect(shell?.path).toBe(GIT_BASH);
  });

  it("prefers LOXAIC_BASH, then the Git on the PATH, then the usual installs", () => {
    const custom = "D:\\Tools\\Git\\usr\\bin\\bash.exe";
    const onPath = "E:\\PortableGit\\usr\\bin\\bash.exe";
    const files = [custom, onPath, "E:\\PortableGit\\cmd\\git.exe", GIT_BASH];
    expect(findShell(probe(files, { env: { LOXAIC_BASH: custom, PATH: "E:\\PortableGit\\cmd" } }))?.path).toBe(custom);
    expect(findShell(probe(files, { env: { PATH: "E:\\PortableGit\\cmd" } }))?.path).toBe(onPath);
    expect(findShell(probe([GIT_BASH], { env: { Path: "C:\\Windows" } }))?.path).toBe(GIT_BASH);
  });

  it("finds a per-user install too", () => {
    const user = "C:\\Users\\me\\AppData\\Local\\Programs\\Git\\usr\\bin\\bash.exe";
    expect(findShell(probe([user]))?.path).toBe(user);
  });

  it("refuses the WSL launcher, and a Store alias, whatever points at them", () => {
    const wsl = "C:\\Windows\\System32\\bash.exe";
    const alias = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
    expect(findShell(probe([wsl], { env: { LOXAIC_BASH: wsl } }))).toBeNull();
    expect(findShell(probe([alias], { env: { LOXAIC_BASH: alias } }))).toBeNull();
    // A link from somewhere harmless-looking is judged by where it leads.
    expect(findShell(probe([GIT_BASH], { links: { [GIT_BASH]: wsl } }))).toBeNull();
  });

  it("refuses a bash.exe that is not MSYS", () => {
    expect(findShell(probe([GIT_BASH], { uname: { [GIT_BASH]: "GNU/Linux\n" } }))).toBeNull();
  });

  it("is null on Windows with no Git Bash, so commands can be refused with what to install", () => {
    expect(findShell(probe([]))).toBeNull();
  });

  it("puts the MSYS tools first and keeps bash -l in the directory it was given", () => {
    const env = shellEnv(GIT, { Path: "C:\\Windows", USERPROFILE: "C:\\Users\\me" });
    expect(env.PATH.split(";").slice(0, 3)).toEqual([`${GIT}\\mingw64\\bin`, `${GIT}\\usr\\bin`, "C:\\Windows"]);
    expect(env).toMatchObject({ MSYSTEM: "MINGW64", CHERE_INVOKING: "1", HOME: "C:\\Users\\me" });
  });
});

describe("merging environments on Windows", () => {
  it("replaces Path when PATH is set, rather than giving the child both", () => {
    const out = mergeEnv({ Path: "C:\\Windows", Other: "x" }, [{ PATH: "C:\\Git;C:\\Windows" }], "win32");
    expect(out).toEqual({ PATH: "C:\\Git;C:\\Windows", Other: "x" });
  });

  it("keeps both spellings apart where case matters", () => {
    expect(mergeEnv({ Path: "a" }, [{ PATH: "b" }], "linux")).toEqual({ Path: "a", PATH: "b" });
  });

  it("lets a later layer win", () => {
    expect(mergeEnv({}, [{ A: "1" }, undefined, { A: "2" }], "win32")).toEqual({ A: "2" });
  });

  it("keeps both spellings when one layer sets them together", () => {
    // egressEnv sets HTTPS_PROXY and https_proxy in one object; MSYS2's bash
    // reads them as different variables, so folding them into one drops the
    // other and the sandbox loses its proxy.
    const out = mergeEnv(
      { https_proxy: "http://inherited" },
      [{ HTTPS_PROXY: "http://sbx", https_proxy: "http://sbx" }],
      "win32",
    );
    expect(out).toEqual({ HTTPS_PROXY: "http://sbx", https_proxy: "http://sbx" });
  });
});
