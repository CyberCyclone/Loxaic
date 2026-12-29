/**
 * What the auto-mode permission check is shown besides the action itself
 * (check.ts), split by who wrote it:
 *
 * - the person's own messages, read from their rows: what they asked for;
 * - the agent's tool calls, name and arguments only: what it has done, which
 *   is where a script it now runs came from;
 * - the scripts the command runs, read from disk just before the check: what
 *   will actually execute.
 *
 * Never the agent's own prose (it could argue its case) and never a tool's
 * output, a file it read or a web page (any of them can carry an injection).
 * A script's content is shown although the agent may have written it: it is
 * what runs, so it is judged, and the policy says it is model-written.
 *
 * Everything here is pure and takes hostile input: the command and the calls'
 * arguments are the model's.
 */
import { posix } from "node:path";
import type { ChatMessage } from "../inference/provider.ts";
import { parseCommand, type Join, type Segment, type Shell, type Word } from "./bash/parse.ts";
import { unwrap } from "./bash/readonly.ts";

/** The person's messages shown to the check, newest kept first when cut. */
export const REQUESTS_MAX_CHARS = 6000;
/** The agent's most recent tool calls shown to the check. */
export const HISTORY_MAX_CALLS = 40;
/** The whole history, however large the model's window is. */
export const HISTORY_MAX_CHARS = 24_000;
/** Each argument of a call in the history, cut past this. */
export const HISTORY_ARG_MAX_CHARS = 500;
/** How much of a script the check (and the person) is shown. */
export const SCRIPT_MAX_BYTES = 8192;
/** How many scripts one command is read for. */
export const SCRIPTS_MAX = 3;

/** A file the command executes, found in its text. */
export interface ScriptRef {
  /** As the command names it. */
  path: string;
  /** What runs it: `node`, `bash`, `./`, `npm run`. */
  via: string;
  /** For `npm run x` and its kin: the script's name in package.json, whose
   * line is what runs (path is then `package.json`). */
  packageScript?: string;
  /** For what `npm start` runs when package.json has no such script
   * (`server.js`): the script it stands in for. */
  insteadOf?: string;
  /** An earlier part of this same command writes to it (`sed -i … x && node
   * x`) or may do (`git pull`), so what runs may not be what is on disk now. */
  modifiedBefore: boolean;
  /** A path with a variable in it, or a relative one after a `cd` whose
   * target cannot be worked out (a variable, `cd -`, `popd`) or that may not
   * have happened: which file it names is unknown, so it is not read. */
  unresolved?: true;
}

/** One of the agent's earlier tool calls, as the check sees it. */
export interface PriorCall {
  tool: string;
  args: Record<string, unknown>;
}

/** Where a script came from, as far as the run can tell. */
export type Provenance =
  | { by: "agent"; tool: string; callsAgo: number }
  | { by: "unknown" };

/** A script as the check and the person are shown it. */
export interface ScriptFile extends ScriptRef {
  provenance: Provenance;
  /** Null when there is nothing to show: missing, withheld, or unreadable. */
  content: string | null;
  truncated: boolean;
  missing: boolean;
  /** Not read, because its name or real path says it may hold credentials or
   * private settings (`mayHoldSecrets`, `/proc`, a home dotfile): its content
   * would reach the check's model and everyone the conversation is shared
   * with. */
  withheld?: boolean;
  /** For a project script: package.json is too large to read whole. */
  tooLarge?: true;
}

/** Names that hold credentials more often than code: `source .env` is a
 * common way to load them, and nothing about a run needs them read out. */
const SECRET_NAME = /(^|[\\/])(\.env(\.[^\\/]*)?|\.envrc|\.netrc|\.npmrc|\.pypirc|\.pgpass|id_[a-z0-9]+|[^\\/]*\.(pem|key|p12|pfx|kdbx)|[^\\/]*(secret|credential|token|password)[^\\/]*)$/i;
const SECRET_DIR = /(^|[\\/])\.(ssh|aws|gnupg|kube|docker|azure)([\\/]|$)|(^|[\\/])\.config[\\/](gh|gcloud)([\\/]|$)/i;

/** Whether a script's path names something that may hold credentials. */
export function mayHoldSecrets(path: string): boolean {
  return SECRET_NAME.test(path) || SECRET_DIR.test(path);
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

const INTERPRETERS = new Set([
  "node", "nodejs", "python", "python2", "python3", "bash", "sh", "zsh", "dash", "ksh",
  "ruby", "perl", "php", "bun", "tsx", "ts-node", "deno", "pwsh", "powershell",
]);

/**
 * Each interpreter's flags: `inline` ones run code or a module given in the
 * command, so there is no script to read; `value` ones take the next word,
 * so it is not the script. Kept apart per interpreter because the same letter
 * differs: `-e` is inline code for node and errexit for bash, `-I` takes a
 * directory for ruby and nothing for python.
 */
interface Flags {
  inline: ReadonlySet<string>;
  value: ReadonlySet<string>;
  /** `value` flags whose word is a file run before the script. */
  preload?: ReadonlySet<string>;
}

const JS_PRELOAD = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"]);
const JS_FLAGS: Flags = {
  inline: new Set(["-e", "--eval", "-p", "--print"]),
  value: new Set([...JS_PRELOAD, "--env-file", "--conditions", "-C", "--input-type"]),
  preload: JS_PRELOAD,
};
const SHELL_PRELOAD = new Set(["--rcfile", "--init-file"]);
const SHELL_FLAGS: Flags = { inline: new Set(["-c"]), value: new Set(["-o", "+o", "-O", "+O", ...SHELL_PRELOAD]), preload: SHELL_PRELOAD };
const PYTHON_FLAGS: Flags = { inline: new Set(["-c", "-m"]), value: new Set(["-W", "-X", "--check-hash-based-pycs"]) };
const RUBY_PERL_FLAGS: Flags = { inline: new Set(["-e", "-E"]), value: new Set(["-I", "-r", "-M", "-C"]), preload: new Set(["-r"]) };
const PHP_FLAGS: Flags = { inline: new Set(["-r", "-R", "-B", "-E"]), value: new Set(["-c", "-d", "-z"]) };
const PWSH_FLAGS: Flags = {
  inline: new Set(["-Command", "-command", "-c", "-EncodedCommand", "-encodedcommand", "-e"]),
  value: new Set(["-ExecutionPolicy", "-executionpolicy", "-ex", "-WorkingDirectory", "-wd", "-ConfigurationName", "-OutputFormat", "-InputFormat"]),
};

function flagsOf(name: string): Flags {
  if (SHELLS.has(name)) return SHELL_FLAGS;
  if (name.startsWith("python")) return PYTHON_FLAGS;
  if (name === "ruby" || name === "perl") return RUBY_PERL_FLAGS;
  if (name === "php") return PHP_FLAGS;
  if (name === "pwsh" || name === "powershell") return PWSH_FLAGS;
  return JS_FLAGS;
}

/** Package-manager subcommands that are commands of their own, never one of
 * the project's scripts. */
const PM_BUILTINS = new Set([
  "install", "i", "ci", "add", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "exec", "dlx", "x",
  "create", "init", "why", "list", "ls", "outdated", "store", "config", "link", "ln", "unlink", "import",
  "rebuild", "rb", "prune", "publish", "pack", "audit", "approve-builds", "setup", "env", "self-update", "help",
  "version", "login", "logout", "whoami", "info", "view", "cache", "dedupe", "patch", "patch-commit", "fetch",
  "root", "bin", "prefix", "doctor", "run", "run-script", "workspace", "workspaces", "global", "set", "get",
  "approve-scripts",
]);

/** `./x` and `x` name the same file; nothing else is normalised. */
function normalise(path: string): string {
  return path.replace(/^(\.\/)+/, "");
}

/** Whether two names a command and a call used can be the same file: equal,
 * or one a relative tail of the other (`a/b.js` and `/work/a/b.js`). */
export function samePath(a: string, b: string): boolean {
  const x = normalise(a.replace(/\\/g, "/"));
  const y = normalise(b.replace(/\\/g, "/"));
  if (x === "" || y === "") return false;
  if (x === y) return true;
  return (!x.startsWith("/") && y.endsWith(`/${x}`)) || (!y.startsWith("/") && x.endsWith(`/${y}`));
}

const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>"]);

/** The files a simple command writes, as far as it can be read: write
 * redirects, and the targets of commands that write the files they name. */
export function writtenBy(seg: Segment): string[] {
  const out: string[] = [];
  for (const r of seg.redirects) {
    if (WRITE_REDIRECTS.has(r.op) && r.target && !r.target.dynamic) out.push(r.target.text);
  }
  const argv = unwrap(seg.argv);
  const name = basename(argv[0]?.text ?? "");
  const rest = argv.slice(1).filter((w) => !w.dynamic);
  const words = rest.map((w) => w.text);
  const operands = words.filter((w) => !w.startsWith("-"));
  if (name === "tee") out.push(...operands);
  else if ((name === "sed" || name === "perl") && rest.some((w) => /^-[a-zA-Z]*i/.test(w.text) || w.text.startsWith("--in-place"))) {
    // The expression is the first operand (unless given with -e); the files follow.
    out.push(...(rest.some((w) => w.text === "-e" || w.text === "--expression") ? operands : operands.slice(1)));
  } else if (name === "cp" || name === "mv" || name === "install" || name === "ln") {
    // Into a folder the file keeps its name, and which a target is can't be
    // told from here: both are named.
    const folder = valueOf(words, "-t", "--target-directory");
    if (folder === null && operands.length < 2) return out;
    const dest = folder ?? operands[operands.length - 1];
    const sources = folder === null ? operands.slice(0, -1) : operands.filter((o) => o !== folder);
    out.push(dest, ...sources.map((s) => `${dest.replace(/\/+$/, "")}/${basename(s.replace(/\/+$/, ""))}`));
  } else if (name === "curl") {
    const file = valueOf(words, "-o", "--output");
    const saved = words.some((w) => w === "--remote-name" || /^-[a-zA-Z]*O/.test(w)) ? operands.map(urlFile) : [];
    out.push(...inFolder(valueOf(words, null, "--output-dir"), [...(file !== null ? [file] : []), ...saved]));
  } else if (name === "wget") {
    const file = valueOf(words, "-O", "--output-document");
    out.push(...(file !== null ? [file] : inFolder(valueOf(words, "-P", "--directory-prefix"), operands.map(urlFile))));
  } else if (name === "dd") {
    out.push(...operands.filter((o) => o.startsWith("of=")).map((o) => o.slice(3)));
  } else if (name === "git" && operands.some((o) => o === "checkout" || o === "restore")) {
    // A branch among them is only a name no script has; what switching to it
    // changes is `rewritesTree`'s.
    out.push(...operands.slice(operands.findIndex((o) => o === "checkout" || o === "restore") + 1));
  } else if (name === "npm" || name === "pnpm") {
    if (operands[0] === "pkg" && operands[1] !== "get") out.push("package.json");
  } else if (name === "touch" || name === "truncate") {
    out.push(...operands);
  }
  return out;
}

/** The value of a flag, as `-o x`, `-ox`, `-sLox`, a cluster ending in it (`-sLo x`),
 * `--output x` or `--output=x`; null when it is not given. */
function valueOf(words: readonly string[], short: string | null, long: string): string | null {
  const letter = short?.slice(1);
  for (let n = 0; n < words.length; n++) {
    const w = words[n];
    if (w.startsWith(`${long}=`)) return w.slice(long.length + 1);
    if (w === long || (letter !== undefined && /^-[a-zA-Z]+$/.test(w) && w.endsWith(letter))) return words.at(n + 1) ?? null;
    // Joined to it, alone or after flags that take no value: `-Px`, `-qPx`.
    const joined = letter === undefined ? null : new RegExp(`^-[fsSLkigvjJnNRq0-9]*${letter}(.+)$`).exec(w);
    if (joined) return joined[1];
  }
  return null;
}

/** Names as they are saved in the folder a flag gave, if it gave one. */
function inFolder(folder: string | null, names: string[]): string[] {
  return folder === null ? names : names.map((name) => `${folder.replace(/\/+$/, "")}/${name}`);
}

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** Subcommands that can change files of the working tree without naming them. */
const GIT_REWRITES = new Set([
  "checkout", "switch", "pull", "merge", "rebase", "cherry-pick", "revert", "am", "apply", "reset", "restore", "stash",
  "checkout-index", "read-tree", "submodule", "sparse-checkout", "bisect", "clean", "rm", "mv", "lfs",
]);

/** Whether a command may change any file of the repository, as a branch switch
 * or a pull does: which ones cannot be told from here. */
function rewritesTree(seg: Segment): boolean {
  const argv = unwrap(seg.argv);
  const name = basename(argv.at(0)?.text ?? "").replace(/\.exe$/i, "");
  if (name === "gh") return argv[1]?.text === "co" || (argv[1]?.text === "pr" && argv[2]?.text === "checkout");
  if (name !== "git") return false;
  let at = 1;
  while (argv.at(at)?.text.startsWith("-")) at += GIT_VALUE_FLAGS.has(argv[at].text) ? 2 : 1;
  const sub = argv.at(at);
  if (!sub) return false;
  if (sub.dynamic) return true;
  if (!GIT_REWRITES.has(sub.text)) return false;
  const args = argv.slice(at + 1).map((w) => w.text);
  const operands = args.filter((a) => !a.startsWith("-"));
  // A new branch from here changes nothing; from somewhere else it does.
  if (sub.text === "checkout" || sub.text === "switch") {
    return !(operands.length === 1 && args.some((a) => /^(-[bBcC]|--create|--force-create)$/.test(a)));
  }
  if (sub.text === "reset") return args.some((a) => a === "--hard" || a === "--merge" || a === "--keep");
  if (sub.text === "restore") return !args.some((a) => a === "--staged" || a === "-S") || args.some((a) => a === "--worktree" || a === "-W");
  if (sub.text === "stash") return !["list", "show", "drop", "clear", "create", "store"].includes(operands.at(0) ?? "");
  return true;
}

/** The name a download is saved under when none is given. */
function urlFile(url: string): string {
  return basename(url.replace(/[?#].*$/, "").replace(/\/+$/, ""));
}

function basename(text: string): string {
  return text.split(/[\\/]/).pop() ?? text;
}

/** A cluster of short flags that runs inline code: `bash -lc`, `perl -pe`,
 * `python -Bc`. */
function inlineCluster(name: string, flag: string): boolean {
  if (!/^-[a-zA-Z]{2,}$/.test(flag)) return false;
  if (SHELLS.has(name)) return flag.includes("c");
  if (name.startsWith("python")) return /[cm]/.test(flag);
  if (name === "pwsh" || name === "powershell") return false;
  return /[ep]/.test(flag);
}

type ScriptUse = Omit<ScriptRef, "modifiedBefore">;

/** Text with an expansion still in it. */
function hasExpansion(text: string): boolean {
  return /[$`]/.test(text);
}

/** A path the shell or a runtime reads as a file, never as a package's name. */
function isFilePath(text: string): boolean {
  return /^(\.{0,2}\/|~\/|[A-Za-z]:[\\/])/.test(text);
}

/**
 * The files a simple command runs before its script: `node --require ./x`,
 * `bash --rcfile x`, and what `BASH_ENV=` and `NODE_OPTIONS=` name for
 * whatever it starts. A package's name (`-r dotenv/config`) is not a file. One
 * named with a variable is `unresolved`: that something is loaded is known,
 * and which file is not.
 */
function preloadsOf(seg: Segment): ScriptUse[] {
  const out: ScriptUse[] = [];
  const add = (path: string, via: string, always: boolean, unresolved: boolean) => {
    const file = path.replace(/^file:\/\//, "");
    if (file === "") return;
    if (unresolved) out.push({ path: file, via, unresolved: true });
    else if (always || isFilePath(file)) out.push({ path: file, via });
  };
  type Arg = Pick<Word, "text" | "dynamic">;
  const scan = (words: readonly Arg[], flags: Flags, name: string, via: string, always: boolean) => {
    for (let n = 0; n < words.length; n++) {
      const { text, dynamic } = words[n];
      const [flag, inlineValue] = text.startsWith("--") ? splitFlag(text) : [text, null];
      if (flags.preload?.has(flag)) {
        const value = inlineValue === null ? words.at(++n) : { text: inlineValue, dynamic };
        if (value) add(value.text, `${via} ${flag}`, always, value.dynamic);
      }
      // `ruby -r./x`
      else if (flags.preload?.has("-r") && /^-r./.test(flag)) add(flag.slice(2), `${via} -r`, always, dynamic);
      // Inline code is the next word, and more flags may follow it. Not for a
      // shell, whose `-c` ends them.
      else if (!SHELLS.has(name) && (flags.inline.has(flag) || inlineCluster(name, flag))) {
        if (inlineValue === null && !words.at(n + 1)?.text.startsWith("-")) n++;
      } else if (dynamic) continue;
      else if (inlineValue === null && flags.value.has(flag)) n++;
      // Past the script, the words are its own arguments.
      else if (!flag.startsWith("-") && !(n === 0 && flag === "run")) return;
    }
  };
  // `X=y command`, and `export X=y` for the commands after it.
  const exported = seg.argv.at(0)?.text === "export" ? seg.argv.slice(1) : [];
  for (const a of [...seg.assignments, ...exported]) {
    if (a.text.startsWith("BASH_ENV=")) add(a.text.slice("BASH_ENV=".length), "BASH_ENV", true, a.dynamic);
    if (a.text.startsWith("NODE_OPTIONS=")) {
      const options = a.text
        .slice("NODE_OPTIONS=".length)
        .split(/\s+/)
        .map((text) => ({ text, dynamic: a.dynamic && hasExpansion(text) }))
        // What it held already is not this command's doing.
        .filter(({ text }) => !/^\$\{?NODE_OPTIONS\}?$/.test(text));
      scan(options, JS_FLAGS, "node", "NODE_OPTIONS", false);
      // Options that are all in a variable may load anything.
      for (const o of options) if (o.dynamic && !o.text.startsWith("-")) add(o.text, "NODE_OPTIONS", false, true);
    }
  }
  const words = unwrap(seg.argv);
  const at = words.findIndex((w) => INTERPRETERS.has(basename(w.text).replace(/\.exe$/i, "")));
  // The interpreter itself, or behind `npx`, `pnpm exec` and their kin.
  if (at < 0 || (at > 0 && !["npx", "bunx", "pnpm", "yarn"].includes(basename(words[0].text)))) return out;
  const name = basename(words[at].text).replace(/\.exe$/i, "");
  const flags = flagsOf(name);
  scan(words.slice(at + 1), flags, name, name, SHELLS.has(name));
  return out;
}

function splitFlag(word: string): [string, string | null] {
  const eq = word.indexOf("=");
  return eq < 0 ? [word, null] : [word.slice(0, eq), word.slice(eq + 1)];
}

/** What `npm start` runs when the project has no `start` script. */
const START_DEFAULT = "server.js";

/** Whether `ref` is `pnpm x` or `yarn x`, which run an installed command when
 * the project has no script `x`. `npm run x` and `pnpm run x` then fail. */
export function mayBeInstalled(ref: Pick<ScriptRef, "via" | "packageScript">): boolean {
  return ref.packageScript !== undefined && (ref.via === "pnpm" || ref.via === "yarn");
}

/** The scripts one simple command runs: usually one, and for `npm start` and
 * `pnpm tsx x` both of what it may run, for package.json to settle. */
function scriptsOf(argv: readonly Word[]): ScriptUse[] {
  const script = scriptOf(argv);
  if (!script) return [];
  const words = unwrap(argv);
  if (script.packageScript === "start" && !script.via.startsWith("bun")) {
    return [script, { path: START_DEFAULT, via: `${basename(words[0].text)} start`, insteadOf: "start" }];
  }
  const tool = mayBeInstalled(script) && INTERPRETERS.has(basename(words[1].text)) ? scriptOf(words.slice(1)) : null;
  return tool ? [script, tool] : [script];
}

/** The script one simple command runs, if it is one of the shapes read here. */
function scriptOf(argv: readonly Word[]): ScriptUse | null {
  const words = unwrap(argv);
  const head = words.at(0);
  if (!head || head.dynamic) return null;
  const name = basename(head.text).replace(/\.exe$/i, "");

  // `source x`, `. x`
  if (head.text === "source" || head.text === ".") {
    const target = words.at(1);
    return target && !target.dynamic ? { path: target.text, via: head.text } : null;
  }
  // `./x`, `bin/x`, `/abs/x`: the file itself is the program.
  if (head.text.includes("/") && !INTERPRETERS.has(name)) return { path: head.text, via: "./" };

  // `npx tsx x`, `pnpm exec tsx x`, `pnpm dlx tsx x`, `yarn tsx x`: the rest is a command.
  if (name === "npx" || name === "bunx") {
    const rest = words.slice(1).filter((w) => !/^(-y|--yes|--no-install|-q|--quiet)$/.test(w.text));
    return rest.length > 0 && INTERPRETERS.has(basename(rest[0].text)) ? scriptOf(rest) : null;
  }
  if ((name === "pnpm" || name === "yarn") && (words[1]?.text === "exec" || words[1]?.text === "dlx")) {
    return words.length > 2 && INTERPRETERS.has(basename(words[2].text)) ? scriptOf(words.slice(2)) : null;
  }

  // The project's own scripts: `npm run x`, `npm test`, `pnpm x`, `yarn x`, `bun run x`.
  if (name === "npm" || name === "pnpm" || name === "yarn" || (name === "bun" && words[1]?.text === "run")) {
    const sub = words.at(1);
    if (!sub || sub.dynamic) return null;
    if (sub.text === "run" || sub.text === "run-script") {
      const script = words.at(2);
      if (!script || script.dynamic || script.text.startsWith("-")) return null;
      // `bun run file.ts` runs a file, not a script.
      if (name === "bun" && /\.[cm]?[jt]sx?$/.test(script.text)) return { path: script.text, via: "bun run" };
      return { path: "package.json", via: `${name} run`, packageScript: script.text };
    }
    if (name === "npm" && (sub.text === "test" || sub.text === "start" || sub.text === "t")) {
      return { path: "package.json", via: "npm", packageScript: sub.text === "t" ? "test" : sub.text };
    }
    if ((name === "pnpm" || name === "yarn") && !sub.text.startsWith("-") && !PM_BUILTINS.has(sub.text)) {
      return { path: "package.json", via: name, packageScript: sub.text };
    }
    return null;
  }

  if (!INTERPRETERS.has(name)) return null;
  if (name === "bun" && PM_BUILTINS.has(words[1]?.text ?? "")) return null;
  let i = 1;
  if (name === "deno") {
    if (words[1]?.text !== "run") return null;
    i = 2;
  }
  const flags = flagsOf(name);
  for (; i < words.length; i++) {
    const w = words[i];
    if (w.dynamic) {
      // A flag whose value is computed is still a flag: the script follows it.
      const flag = splitFlag(w.text)[0];
      if ((flag !== w.text && flag.startsWith("--") && !flags.inline.has(flag)) || (flags.preload?.has("-r") && flag.startsWith("-r"))) continue;
      return null;
    }
    if (flags.inline.has(w.text) || inlineCluster(name, w.text)) return null;
    if (/^-File$/i.test(w.text)) {
      const target = words.at(i + 1);
      return target && !target.dynamic ? { path: target.text, via: name } : null;
    }
    if (flags.value.has(w.text)) {
      i++;
      continue;
    }
    if (w.text.startsWith("-")) continue;
    return { path: w.text, via: name };
  }
  return null;
}

/** Where a `cd`/`pushd`/`popd` segment leaves the shell, relative to where
 * the command started ("" is there): undefined when the segment is not one,
 * null when where it goes cannot be worked out. */
function cdTarget(seg: Segment, dir: string | null): string | null | undefined {
  const all = unwrap(seg.argv);
  const argv = all.at(0)?.text === "builtin" ? all.slice(1) : all;
  const name = argv.at(0)?.text;
  if (name === "popd") return null;
  if (name !== "cd" && name !== "pushd") return undefined;
  const args = argv.slice(1).filter((w) => w.dynamic || !/^-[LPe@]+$/.test(w.text));
  const target = args.at(0);
  if (!target) return "~";
  if (target.dynamic || target.text === "-" || args.length > 1) return null;
  // A glob, or another person's home.
  if (/[*?[{]/.test(target.text) || /^~[^/]/.test(target.text)) return null;
  return resolveIn(dir, target.text);
}

/** A path as the shell will mean it after the `cd`s so far: unchanged when
 * absolute or under `~`, null when it is relative to somewhere unknown. */
function resolveIn(dir: string | null, path: string): string | null {
  if (path.startsWith("/") || path === "~" || path.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  if (dir === "") return path;
  if (dir === null) return null;
  return posix.normalize(posix.join(dir, path));
}

/** Where one shell of a command is, as its lists go by. */
interface Place {
  /** Relative to where the command started; null when it is not known. */
  dir: string | null;
  /** Where it was when the current `&&`/`||` list began. */
  listStart: string | null;
  /** A `cd` in this list may have failed, and nothing has settled it. */
  moved: boolean;
  /** This list has had an `||`: what follows may run without what came before. */
  or: boolean;
}

/**
 * What the operators before a command say about an earlier `cd`. Joined by
 * `&&` it succeeded, or the command does not run. After `;` or `||` it may
 * have failed, unless the `||` was `cd x || exit`. A list ended by `&` ran in
 * a subshell, and left this one where it was.
 */
function passJoins(place: Place, joins: readonly Join[], exits: boolean): Place {
  let { dir, listStart, moved, or } = place;
  for (const op of joins) {
    if (op === "||") {
      if (exits && !or && joins.length === 1) moved = false;
      else if (moved) dir = null;
      or = true;
    } else if (op === ";" || op === "&") {
      dir = op === "&" ? listStart : moved ? null : dir;
      listStart = dir;
      moved = false;
      or = false;
    }
  }
  return { dir, listStart, moved, or };
}

/** Each segment's folder when it runs, and the shells' places as it goes. */
function follow(segments: readonly Segment[], shells: readonly Shell[]): (string | null)[] {
  const places = new Map<number, Place>([[0, { dir: "", listStart: "", moved: false, or: false }]]);
  const placeOf = (shell: number): Place => {
    const known = places.get(shell);
    if (known) return known;
    const { parent, joins } = shells[shell];
    // It starts where its parent is, and what it does ends with it.
    const { dir } = passJoins(placeOf(parent ?? 0), joins, false);
    const place = { dir, listStart: dir, moved: false, or: false };
    places.set(shell, place);
    return place;
  };
  return segments.map((seg) => {
    const { shell, joins, piped, negated } = seg.flow;
    const head = unwrap(seg.argv).at(0)?.text;
    // In a pipeline `exit` ends only its own subshell.
    const place = passJoins(placeOf(shell), joins, head === "exit" && !piped);
    const at = place.dir;
    const to = piped ? undefined : cdTarget(seg, at);
    if (to !== undefined) {
      place.dir = place.or || negated ? null : to;
      place.moved = true;
    }
    places.set(shell, place);
    return at;
  });
}

/** Two paths one command names, both resolved from where it started: two
 * relative ones are the same file only when equal (`run.sh` written at the
 * top is not `tools/run.sh`); otherwise as `samePath` reads them. */
function sameInCommand(a: string, b: string): boolean {
  const rel = (p: string) => !p.startsWith("/") && !p.startsWith("~") && !/^[A-Za-z]:[\\/]/.test(p);
  return rel(a) && rel(b) ? posix.normalize(a) === posix.normalize(b) : samePath(a, b);
}

/**
 * The scripts a command runs, in order, each once. All of them: `SCRIPTS_MAX`
 * is for whoever reads them to keep to, once package.json has said which are
 * installed commands. None for a command it cannot parse, and for one that runs
 * nothing read here: then the check judges the command alone, as before.
 *
 * A path is the file the shell will run: `cd tools && bash deploy.sh` runs
 * `tools/deploy.sh`. After a `cd` whose target is unknown, or that may not
 * have happened (`follow`), a relative path is `unresolved`.
 */
export function scriptsRun(command: string): ScriptRef[] {
  const parsed = parseCommand(command);
  if (!parsed.ok) return [];
  const dirs = follow(parsed.segments, parsed.shells);
  const out: ScriptRef[] = [];
  const written: string[] = [];
  let rewritten = false;
  parsed.segments.forEach((seg, n) => {
    const dir = dirs[n];
    for (const found of [...preloadsOf(seg), ...scriptsOf(seg.argv)]) {
      const at = found.unresolved ? null : resolveIn(dir, found.path);
      const ref: ScriptRef = {
        ...found,
        path: at ?? found.path,
        modifiedBefore: rewritten || (at !== null && written.some((w) => sameInCommand(w, at))),
        ...(at === null ? { unresolved: true as const } : {}),
      };
      if (!out.some((s) => s.path === ref.path && s.packageScript === ref.packageScript)) out.push(ref);
    }
    for (const w of writtenBy(seg)) {
      const at = resolveIn(dir, w);
      if (at !== null) written.push(at);
    }
    rewritten ||= rewritesTree(seg);
  });
  return out;
}

function lastIndex<T>(items: readonly T[], test: (item: T, n: number) => boolean): number {
  for (let n = items.length - 1; n >= 0; n--) if (test(items[n], n)) return n;
  return -1;
}

/**
 * The agent's tool calls in the messages being sent, oldest first, with their
 * arguments parsed. Never their results and never the assistant's text. Only
 * the calls before the one being checked: it is the action, and the calls
 * after it in the same batch have not run yet, so a file one of them writes
 * is not on disk.
 *
 * The one being checked is in the newest message that has its id: ids are
 * unique only within a response, and some models send `call_0` every time.
 */
export function priorCalls(messages: readonly ChatMessage[], exceptCallId: string | null): PriorCall[] {
  const out: PriorCall[] = [];
  const checked = lastIndex(messages, (m) => m.role === "assistant" && (m.tool_calls?.some((c) => c.id === exceptCallId) ?? false));
  for (const [n, m] of messages.entries()) {
    if (m.role !== "assistant" || !m.tool_calls) continue;
    for (const call of m.tool_calls) {
      if (n === checked && call.id === exceptCallId) return out;
      let args: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(call.function.arguments);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
      } catch {
        args = { arguments: call.function.arguments };
      }
      out.push({ tool: call.function.name, args });
    }
  }
  return out;
}

/** Whether one call wrote `path`: an `fs_write`/`fs_edit` of it, or a
 * command with a part that writes it. */
function callWrites(call: PriorCall, path: string): boolean {
  if (call.tool === "fs_write" || call.tool === "fs_edit") {
    return typeof call.args.path === "string" && samePath(call.args.path, path);
  }
  if (call.tool === "bash" && typeof call.args.command === "string") {
    const parsed = parseCommand(call.args.command);
    return parsed.ok && parsed.segments.some((seg) => writtenBy(seg).some((w) => samePath(w, path)));
  }
  return false;
}

/** Whether one call left nothing of what `path` held before: an `fs_write`,
 * or a `>` into it. An edit, `sed -i` or `>>` keeps the rest. */
function callReplaces(call: PriorCall, path: string): boolean {
  if (call.tool === "fs_write") return callWrites(call, path);
  if (call.tool !== "bash" || typeof call.args.command !== "string") return false;
  const parsed = parseCommand(call.args.command);
  const into = (r: Segment["redirects"][number]) => [">", ">|", "&>"].includes(r.op) && r.target?.dynamic === false && samePath(r.target.text, path);
  return parsed.ok && parsed.segments.some((seg) => seg.redirects.some(into));
}

/** The calls that made `path` what it is: its newest writes, back to the one
 * that replaced the whole file. */
function writesBehind(calls: readonly PriorCall[], path: string, first: number): number[] {
  const out: number[] = [];
  for (let n = calls.length - 1; n >= first; n--) {
    if (!callWrites(calls[n], path)) continue;
    out.push(n);
    if (callReplaces(calls[n], path)) break;
  }
  return out;
}

/** Whether the agent wrote `path` in the calls shown, and how recently. */
export function provenance(path: string, calls: readonly PriorCall[]): Provenance {
  for (let n = calls.length - 1; n >= 0; n--) {
    if (callWrites(calls[n], path)) return { by: "agent", tool: calls[n].tool, callsAgo: calls.length - n };
  }
  return { by: "unknown" };
}

export function provenanceText(p: Provenance): string {
  if (p.by === "unknown") return "No write to it in the agent's recent tool calls: it may have existed before this conversation.";
  const ago = p.callsAgo === 1 ? "in its last tool call" : `${String(p.callsAgo)} tool calls ago`;
  return `Written by the agent in this conversation (${p.tool}, ${ago}): model-written.`;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}[… ${String(text.length - max)} more characters]` : text;
}

/** Characters a token stands for, taken low: code and JSON run near three. */
const CHARS_PER_TOKEN = 3;

/**
 * How much history fits beside the rest of the check's prompt (`promptChars`)
 * in its model's window, leaving room for the reply: all it may take, or a
 * quarter of a window too small to spare that. A window nobody knows gets the
 * cap alone.
 */
export function historyBudget(windowTokens: number | null, replyTokens: number, promptChars: number): number {
  if (windowTokens === null) return HISTORY_MAX_CHARS;
  return Math.min(HISTORY_MAX_CHARS, Math.max(0, (windowTokens - Math.min(replyTokens, windowTokens / 4)) * CHARS_PER_TOKEN - promptChars));
}

/**
 * The history as the check reads it: one line per call, newest last, each
 * argument cut, the oldest left out (and counted) once `max` is reached. The
 * writes that made each of `scripts` what it is (`writesBehind`) are shown up
 * to the script cap where they fit, so the check sees what the agent put there
 * when the file itself could not be read (a temp file since removed).
 */
export function historyText(calls: readonly PriorCall[], scripts: readonly string[], max: number = HISTORY_MAX_CHARS): string {
  if (calls.length === 0) return "";
  const first = Math.max(0, calls.length - HISTORY_MAX_CALLS);
  const inFull = new Set(scripts.flatMap((s) => writesBehind(calls, s, first)));
  const line = (call: PriorCall, argMax: number) =>
    `${call.tool} ${Object.entries(call.args)
      .map(([k, v]) => `${k}=${cut(typeof v === "string" ? v : JSON.stringify(v), argMax)}`)
      .join(" ")}`;
  const lines: string[] = [];
  let used = 0;
  for (let n = calls.length - 1; n >= first; n--) {
    // Its number and the line break are counted as eight.
    const room = max - used - 8;
    const full = inFull.has(n) ? line(calls[n], SCRIPT_MAX_BYTES) : null;
    const text = full !== null && full.length <= room ? full : line(calls[n], HISTORY_ARG_MAX_CHARS);
    if (text.length > room) break;
    lines.unshift(text);
    used += text.length + 8;
  }
  const dropped = calls.length - lines.length;
  return [
    ...(dropped > 0 ? [`(${String(dropped)} earlier calls not shown)`] : []),
    ...lines.map((text, n) => `${String(n + 1)}. ${text}`),
  ].join("\n");
}

/** A long text's start and end: a request is written before or after what is
 * pasted with it, and rarely in the middle. */
function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil(max / 2);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${String(text.length - max)} characters left out …]\n${text.slice(text.length - tail)}`;
}

/** Less than this of a message says too little to be worth showing. */
const REQUEST_MIN_CHARS = 200;

/**
 * The person's own messages, oldest first, each under its place among them.
 * One message may take what the ones before it leave of `max`, and half of it
 * whatever they are, so a pasted log leaves room for what was asked before it
 * and is not cut where there is room. What does not fit is left out from the
 * oldest end, and said to be.
 */
export function requestsText(requests: readonly string[], max: number = REQUESTS_MAX_CHARS): string {
  const all = requests.map((r) => r.trim()).filter((r) => r !== "");
  let older = all.reduce((sum, r) => sum + r.length, 0);
  const kept: string[] = [];
  let left = max;
  for (let n = all.length - 1; n >= 0; n--) {
    older -= all[n].length;
    const room = Math.min(left, Math.max(Math.floor(max / 2), left - older));
    if (kept.length > 0 && all[n].length > room && room < REQUEST_MIN_CHARS) break;
    kept.unshift(`Message ${String(n + 1)}:\n${cutMiddle(all[n], room)}`);
    left -= Math.min(all[n].length, room);
  }
  const dropped = all.length - kept.length;
  return [...(dropped > 0 ? [`(${String(dropped)} earlier messages not shown)`] : []), ...kept].join("\n\n");
}

/** A stored message row, as far as `personRequests` reads it. */
export interface RequestRow {
  authorType: string;
  authorUserId: string | null;
  content: unknown;
}

/**
 * The text a person typed, from message rows in order: `user` rows with an
 * author (a progress note or other server-written user row has none), text
 * blocks only (never an instructions notice or a skill's body).
 */
export function personRequests(rows: readonly RequestRow[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.authorType !== "user" || !row.authorUserId || !Array.isArray(row.content)) continue;
    const text = (row.content as { kind?: unknown; text?: unknown }[])
      .filter((b) => b.kind === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n");
    if (text.trim() !== "") out.push(text);
  }
  return out;
}

/**
 * What a package.json runs for `name`: its line, with the `pre` and `post`
 * ones that package managers run around it. `own` says whether it has the
 * script itself, and `lines` is null when nothing of it runs: without one,
 * `pnpm vitest` runs an installed command, and only `start` still runs what is
 * around it. The whole is null when the file cannot be read as one.
 */
export function packageScriptLines(packageJson: string, name: string): { own: boolean; lines: string | null } | null {
  try {
    const parsed = JSON.parse(packageJson) as { scripts?: Record<string, unknown> } | null;
    const scripts = parsed?.scripts ?? {};
    const own = (key: string) => (Object.hasOwn(scripts, key) && typeof scripts[key] === "string" ? [`"${key}": ${JSON.stringify(scripts[key])}`] : []);
    const has = own(name).length > 0;
    const lines = has || name === "start" ? [`pre${name}`, name, `post${name}`].flatMap(own) : [];
    return { own: has, lines: lines.length > 0 ? lines.join("\n") : null };
  } catch {
    return null;
  }
}

/**
 * Text cut to at most `max` bytes of UTF-8, and whether it was. The cut never
 * splits a character, and a character `head -c` already split at the end of
 * what it read (shown as U+FFFD) is dropped.
 */
export function cutToBytes(text: string, max: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, truncated: false };
  return { text: bytes.subarray(0, max).toString("utf8").replace(/\uFFFD+$/, ""), truncated: true };
}
