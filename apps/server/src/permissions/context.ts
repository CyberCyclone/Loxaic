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
import type { ChatMessage } from "../inference/provider.ts";
import { parseCommand, type Segment, type Word } from "./bash/parse.ts";
import { unwrap } from "./bash/readonly.ts";

/** The person's messages shown to the check, newest kept first when cut. */
export const REQUESTS_MAX_CHARS = 6000;
/** The agent's most recent tool calls shown to the check. */
export const HISTORY_MAX_CALLS = 40;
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
  /** An earlier part of this same command writes to it (`sed -i … x && node
   * x`), so what runs is not exactly what is on disk now. */
  modifiedBefore: boolean;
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
  /** Not read, because its name says it may hold credentials
   * (`mayHoldSecrets`): its content would reach the check's model and
   * everyone the conversation is shared with. */
  withheld?: boolean;
}

/** Names that hold credentials more often than code: `source .env` is a
 * common way to load them, and nothing about a run needs them read out. */
const SECRET_NAME = /(^|[\\/])(\.env(\.[^\\/]*)?|\.envrc|\.netrc|\.npmrc|\.pypirc|\.pgpass|id_[a-z0-9]+|[^\\/]*\.(pem|key|p12|pfx|kdbx)|[^\\/]*(secret|credential|token|password)[^\\/]*)$/i;
const SECRET_DIR = /(^|[\\/])\.(ssh|aws|gnupg|kube|docker|azure)([\\/]|$)|(^|[\\/])\.config[\\/](gh|gcloud)([\\/]|$)/i;

/** Whether a script's path names something that may hold credentials. */
export function mayHoldSecrets(path: string): boolean {
  return SECRET_NAME.test(path) || SECRET_DIR.test(path);
}

const INTERPRETERS = new Set([
  "node", "nodejs", "python", "python2", "python3", "bash", "sh", "zsh", "dash", "ksh",
  "ruby", "perl", "php", "bun", "tsx", "ts-node", "deno", "pwsh", "powershell",
]);

/** Flags after which an interpreter runs inline code or a module, not a file:
 * the code is in the command already, so there is no script to read. */
const INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c", "-m", "-Command", "-command", "-EncodedCommand"]);

/** Flags that take the next word as their value, so it is not the script. */
const VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "-W", "-X", "--env-file", "-I", "-o", "--conditions"]);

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
  const operands = rest.filter((w) => !w.text.startsWith("-")).map((w) => w.text);
  if (name === "tee") out.push(...operands);
  else if ((name === "sed" || name === "perl") && rest.some((w) => /^-[a-zA-Z]*i/.test(w.text) || w.text.startsWith("--in-place"))) {
    // The expression is the first operand (unless given with -e); the files follow.
    out.push(...(rest.some((w) => w.text === "-e" || w.text === "--expression") ? operands : operands.slice(1)));
  } else if ((name === "cp" || name === "mv" || name === "install" || name === "ln") && operands.length >= 2) {
    out.push(operands[operands.length - 1]);
  } else if (name === "touch" || name === "truncate") {
    out.push(...operands);
  }
  return out;
}

function basename(text: string): string {
  return text.split(/[\\/]/).pop() ?? text;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** A cluster of short flags that runs inline code: `bash -lc`, `perl -pe`,
 * `python -Bc`. */
function inlineCluster(name: string, flag: string): boolean {
  if (!/^-[a-zA-Z]{2,}$/.test(flag)) return false;
  if (SHELLS.has(name)) return flag.includes("c");
  if (name.startsWith("python")) return /[cm]/.test(flag);
  if (name === "pwsh" || name === "powershell") return false;
  return /[ep]/.test(flag);
}

/** The script one simple command runs, if it is one of the shapes read here. */
function scriptOf(argv: readonly Word[]): Omit<ScriptRef, "modifiedBefore"> | null {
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
  for (; i < words.length; i++) {
    const w = words[i];
    if (w.dynamic) return null;
    if (INLINE_FLAGS.has(w.text) || inlineCluster(name, w.text)) return null;
    if (/^-File$/i.test(w.text)) {
      const target = words.at(i + 1);
      return target && !target.dynamic ? { path: target.text, via: name } : null;
    }
    if (VALUE_FLAGS.has(w.text)) {
      i++;
      continue;
    }
    if (w.text.startsWith("-")) continue;
    return { path: w.text, via: name };
  }
  return null;
}

/**
 * The scripts a command runs, in order, at most `SCRIPTS_MAX`, each once.
 * Empty for a command it cannot parse, and for one that runs nothing read
 * here: then the check judges the command alone, as before.
 */
export function scriptsRun(command: string): ScriptRef[] {
  const parsed = parseCommand(command);
  if (!parsed.ok) return [];
  const out: ScriptRef[] = [];
  const written: string[] = [];
  for (const seg of parsed.segments) {
    const found = scriptOf(seg.argv);
    if (found && !out.some((s) => s.path === found.path && s.packageScript === found.packageScript)) {
      out.push({ ...found, modifiedBefore: written.some((w) => samePath(w, found.path)) });
    }
    written.push(...writtenBy(seg));
  }
  return out.slice(0, SCRIPTS_MAX);
}

/**
 * The agent's tool calls in the messages being sent, oldest first, with their
 * arguments parsed. Never their results and never the assistant's text. The
 * call being checked is left out: it is the action.
 */
export function priorCalls(messages: readonly ChatMessage[], exceptCallId: string | null): PriorCall[] {
  const out: PriorCall[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !m.tool_calls) continue;
    for (const call of m.tool_calls) {
      if (call.id === exceptCallId) continue;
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

/**
 * The history as the check reads it: one line per call, newest last, each
 * argument cut. A write to one of `scripts` is shown up to the script cap, so
 * the check sees what the agent put there when the file itself could not be
 * read (a temp file since removed).
 */
export function historyText(calls: readonly PriorCall[], scripts: readonly string[]): string {
  const shown = calls.slice(-HISTORY_MAX_CALLS);
  const lines = shown.map((call, n) => {
    const max = scripts.some((s) => callWrites(call, s)) ? SCRIPT_MAX_BYTES : HISTORY_ARG_MAX_CHARS;
    const args = Object.entries(call.args)
      .map(([k, v]) => `${k}=${cut(typeof v === "string" ? v : JSON.stringify(v), max)}`)
      .join(" ");
    return `${String(n + 1)}. ${call.tool} ${args}`;
  });
  const dropped = calls.length - shown.length;
  return [...(dropped > 0 ? [`(${String(dropped)} earlier calls not shown)`] : []), ...lines].join("\n");
}

/** The person's own messages, oldest first, cut from the oldest end to fit. */
export function requestsText(requests: readonly string[], max: number = REQUESTS_MAX_CHARS): string {
  const kept: string[] = [];
  let used = 0;
  for (let n = requests.length - 1; n >= 0; n--) {
    const text = requests[n].trim();
    if (text === "") continue;
    if (used + text.length > max) {
      if (kept.length === 0) kept.unshift(`[…] ${text.slice(text.length - max)}`);
      break;
    }
    kept.unshift(text);
    used += text.length;
  }
  return kept.map((t, n) => `Message ${String(n + 1)}:\n${t}`).join("\n\n");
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

/** A package.json's line for `name`, or null when it has none. */
export function packageScriptLine(packageJson: string, name: string): string | null {
  try {
    const parsed = JSON.parse(packageJson) as { scripts?: Record<string, unknown> };
    const line = parsed.scripts?.[name];
    return typeof line === "string" ? `"${name}": ${JSON.stringify(line)}` : null;
  } catch {
    return null;
  }
}
