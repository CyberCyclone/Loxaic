/**
 * The wire between the server and a local executor — the process the desktop
 * app runs on a user's own machine so an agent conversation can work in a
 * directory there (a `local` workspace).
 *
 * Shared by both ends: `executor/main.ts` (the executor process, bundled to
 * dist/executor.js) and `ws/executor.ts` + `executor/registry.ts` (the
 * server). Everything is JSON over one WebSocket, `/ws/executor?token=`,
 * opened by the executor. Only two shapes cross it after the greeting: the
 * server issues `call`s, the executor answers each with exactly one `result`.
 *
 * Trust runs one way. The executor authenticates to the server with a session
 * token, so the server knows whose machine it is talking to. The executor
 * does **not** trust the server: a host is not necessarily the user's own,
 * and a compromised or hostile one can send any `call` it likes — so every
 * path in every call is re-checked on the executor against the roots the
 * user chose through their own native folder dialog (executor/service.ts).
 * Nothing in this protocol lets the server *add* a root.
 */
import type { ExecResult, FileNode } from "../sandbox/provider.ts";

export const EXECUTOR_PROTOCOL_VERSION = 1;

export interface ExecutorCapabilities {
  /** Run commands directly in the chosen directory, no isolation. Always true. */
  direct: boolean;
  /** Run them in a container on that machine with the directory bind-mounted,
   * so the agent sees the folder and nothing else of the filesystem. False
   * when no container engine is running there. */
  container: boolean;
  /** Commands can run here: a bash the tools are written for. False on a
   * Windows machine without Git for Windows. Absent from an older executor,
   * which only ever ran where bash was (read as true). */
  shell?: boolean;
  /** Answers `readLines`, `grep` and `glob` itself, without awk or rg.
   * Only a Windows executor announces it (helloCapabilities); absent from an
   * older one and from macOS and Linux, whose files are read with those. */
  files?: boolean;
  /** `create` can make a new folder (`makeDir`) inside an approved one. */
  makeDir?: boolean;
  /** Answers `listRepos`: the git clones directly inside a folder. */
  repos?: boolean;
  /** Answers `listFolders` and `removeFolder`: what is in the Loxaic folder,
   * and removing what Loxaic made there (folders.ts). */
  storage?: boolean;
}

/**
 * What this executor announces. `files` only on Windows, which has no rg and
 * miscounts CRLF lines with awk: macOS and Linux keep the server's rg and awk,
 * with rg's regex dialect, .gitignore and linear-time matching.
 */
export function helloCapabilities(opts: { platform: string; container: boolean; shell: boolean }): ExecutorCapabilities {
  return { direct: true, container: opts.container, shell: opts.shell, files: opts.platform === "win32", makeDir: true, repos: true, storage: true };
}

/** First message on the socket, executor → server. Anything else first is a
 * protocol error and the server closes the socket. */
export interface HelloMessage {
  type: "hello";
  version: number;
  /** This machine's identity — the desktop's `instanceId` when it has one. */
  executorId: string;
  /** What the user calls the machine; shown in the workspace chooser. */
  name: string;
  platform: string;
  capabilities: ExecutorCapabilities;
  /** Directories the user has approved, absolute. Advisory to the server (the
   * chooser lists them); the executor re-checks every call against its own
   * current copy. */
  roots: string[];
  /** Which of `roots` is the desktop's own default folder (`~/Loxaic`), the
   * one work started from another device goes in. Absent when there is none
   * (removed, or an older executor). */
  defaultRoot?: string;
  /** This desktop's "Run models on this device" (#371), as its main process
   * last reported it. Absent from an executor too old to relay it, or before
   * the desktop has said; such a machine is never offered the remote switch. */
  node?: NodeControlState;
}

/**
 * Whether this desktop can run models for the server it is connected to
 * (`available`: a client of this very host) and whether it does (`enabled`).
 * The desktop's main process decides both; the executor only relays them.
 */
export interface NodeControlState {
  available: boolean;
  enabled: boolean;
}

/** The desktop's node switch changed, or it became (un)available. */
export interface NodeStateMessage extends NodeControlState {
  type: "node";
}

/**
 * The owner asked, from another of their devices, to turn this desktop's
 * "Run models on this device" on or off. A boolean and nothing else: the
 * desktop applies it only where its own switch would (client mode, this
 * host), and answers with a `node` message either way.
 */
export interface NodeSetMessage {
  type: "node.set";
  enabled: boolean;
}

/** A `NodeControlState` from the wire, or null when it is not one. */
export function parseNodeControl(raw: unknown): NodeControlState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { available, enabled } = raw as Partial<NodeControlState>;
  if (typeof available !== "boolean" || typeof enabled !== "boolean") return null;
  return { available, enabled };
}

/** The approved roots changed (the user picked or removed a folder). */
export interface RootsMessage {
  type: "roots";
  roots: string[];
  /** As in the hello; null when the default folder was removed. */
  defaultRoot?: string | null;
}

export type ResultMessage =
  | { type: "result"; id: string; ok: true; value: unknown }
  | {
      type: "result";
      id: string;
      ok: false;
      error: string;
      /** "gone": the sandbox this call named no longer exists on the machine
       * (sandbox/errors.ts). The one failure the server may record as
       * destroyed; every other error is "could not do it", not "it is gone". */
      code?: "gone";
    };

// ── Terminals ──────────────────────────────────────────────
// A terminal is the one thing here that is not request/response: it is a
// long-lived stream in both directions, so it rides the same socket keyed by
// its own `terminalId` rather than through `call`/`result`. Opening one is
// still gated on the directory being approved (executor/terminal.ts); what
// happens *inside* the shell afterwards is the user's own, exactly as `exec`
// already is — direct mode is not isolation, and says so everywhere.

export interface TerminalOpenMessage {
  type: "terminal.open";
  terminalId: string;
  /** The sandbox's ref — the approved directory the shell starts in. */
  ref: string;
}
export interface TerminalInputMessage {
  type: "terminal.input";
  terminalId: string;
  data: string;
}
export interface TerminalResizeMessage {
  type: "terminal.resize";
  terminalId: string;
  cols: number;
  rows: number;
}
export interface TerminalCloseMessage {
  type: "terminal.close";
  terminalId: string;
}

/**
 * Cancel an in-flight `call` — in practice an `exec`, since nothing else runs
 * long enough to be worth interrupting.
 *
 * Deliberately *not* a field on the original call: an AbortSignal cannot be
 * serialised (JSON renders it as `{}`), so cancellation has to be its own
 * message arriving later. The executor answers the original call as normal
 * afterwards — with whatever output the command produced and a cancelled exit
 * code — rather than the server abandoning it, so partial output survives and
 * the pending request settles through the path it already had.
 */
export interface ExecCancelMessage {
  type: "exec.cancel";
  /** The `call` id being cancelled. */
  id: string;
}

export interface TerminalDataMessage {
  type: "terminal.data";
  terminalId: string;
  data: string;
}
/** The shell ended, or never started. `error` distinguishes the two. */
export interface TerminalExitMessage {
  type: "terminal.exit";
  terminalId: string;
  error?: string;
}

export type ExecutorToServer =
  | HelloMessage
  | RootsMessage
  | NodeStateMessage
  | ResultMessage
  | TerminalDataMessage
  | TerminalExitMessage;

/** Sent once the hello was accepted and the executor is registered. */
export interface WelcomeMessage {
  type: "welcome";
}

export interface CallMessage {
  type: "call";
  id: string;
  method: ExecutorMethod;
  params: unknown;
}

export type ServerToExecutor =
  | WelcomeMessage
  | CallMessage
  | ExecCancelMessage
  | NodeSetMessage
  | TerminalOpenMessage
  | TerminalInputMessage
  | TerminalResizeMessage
  | TerminalCloseMessage;

export type ExecutorMethod =
  | "ping"
  | "create"
  | "attach"
  | "exec"
  | "readFile"
  | "writeFile"
  | "writeFileBinary"
  | "fileTree"
  | "readLines"
  | "grep"
  | "glob"
  | "listRepos"
  | "listFolders"
  | "removeFolder"
  | "isRunning"
  | "exists"
  | "start"
  | "stop"
  | "destroy";

// ── Per-method params and results ──────────────────────────
// `ref` is the sandbox's identity on the executor: for direct mode it is the
// real (symlink-resolved) path of the approved directory itself. A
// container-isolated one is `container:<id>` instead.
/**
 * How a container-isolated local sandbox's ref is spelled, so both ends agree
 * without a round trip: `container:<id>` rather than a bare directory. The
 * server needs to tell the two apart to know a handle's root and workdir —
 * a direct sandbox *is* the folder, a container one has the image's layout
 * with that folder mounted inside it.
 */
export const LOCAL_CONTAINER_PREFIX = "container:";


export interface CreateParams {
  path: string;
  isolation: "direct" | "container";
  /** Make `path` first: one new folder, named by the server, directly inside
   * an approved one. Only sent to an executor that announced `makeDir`. */
  makeDir?: boolean;
}

export interface CreateResult {
  ref: string;
}

export interface RefParams {
  ref: string;
}
export interface AttachResult {
  ref: string;
  root: string;
  workdir: string;
}

export interface ExecParams extends RefParams {
  command: string[];
  options?: {
    workdir?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
  };
}
export type ExecCallResult = ExecResult;

export interface ReadFileParams extends RefParams {
  path: string;
}
export interface WriteFileParams extends RefParams {
  path: string;
  content: string;
}
/** Bytes ride as base64: the transport is JSON text. */
export interface WriteFileBinaryParams extends RefParams {
  path: string;
  dataBase64: string;
}
export interface FileTreeParams extends RefParams {
  path?: string;
}
export type FileTreeResult = FileNode[];

/** Only sent to an executor that announced `files`. */
export interface ReadLinesParams extends RefParams {
  path: string;
  offset: number;
  limit: number;
}
export interface ReadLinesResult {
  text: string;
  total: number;
}
export interface SearchParams extends RefParams {
  /** A file or directory to search; the ref's own directory when absent. */
  path?: string;
  pattern: string;
}
export type SearchResult = string[];

/** A git clone directly inside the folder `listRepos` was asked about. */
export interface LocalRepo {
  /** On the wire form (`C:/…` from Windows). */
  path: string;
  /** `remote.origin.url` as its config file spells it, with any credentials
   * removed; null without one. Read as a file, never by running git. */
  origin: string | null;
  /** The checked-out branch, or null (detached, or unreadable). */
  branch: string | null;
}

/**
 * The name of every folder Loxaic makes in a machine's Loxaic folder, and of
 * every worktree it makes inside a clone there (agent/workspace.ts
 * `newFolderName`): the day, then eight random letters or digits. What the
 * executor's `removeFolder` will remove, and nothing else.
 */
export const LOXAIC_FOLDER_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{8}$/;

/** Where Loxaic keeps a clone's worktrees, relative to the clone. */
export const WORKTREES_SUBDIR = ".loxaic/worktrees";

/** One folder `listFolders` found, or a worktree Loxaic made inside one. */
export interface LocalFolder {
  name: string;
  /** On the wire form (`C:/…` from Windows). */
  path: string;
  /** Has a `.git` (a clone, or a worktree of one). */
  git: boolean;
  /** Its `remote.origin.url`, credentials removed; null without one or not git. */
  origin: string | null;
  /** The branch checked out there; null when detached, unreadable or not git. */
  branch: string | null;
  /** Last modified, ms since the epoch. */
  mtimeMs: number;
  /** Bytes on disk, not following links; null when it was too big to count
   * in time. A clone's excludes its worktrees, which are counted apiece. */
  sizeBytes: number | null;
  /** Folders named like Loxaic's in `<folder>/.loxaic/worktrees`. */
  worktrees: LocalFolder[];
}

/** `listFolders`' answer. `root` is the folder's real path, which the paths
 * in `folders` start with: it can differ from the path the server asked
 * about (a link on the way, `/var` → `/private/var`). */
export interface LocalFolderList {
  root: string;
  folders: LocalFolder[];
}

export interface RemoveFolderParams {
  path: string;
}

/** How long the server waits for a `result` before giving up on a call.
 * `exec` gets the command's own timeout plus this margin, so the executor's
 * own timeout — which produces a real exit code and captured output — is the
 * one that fires first; everything else is a quick filesystem operation. */
export const DEFAULT_CALL_TIMEOUT_MS = 15_000;
export const EXEC_TIMEOUT_MARGIN_MS = 5_000;
/**
 * `create` gets far longer than everything else: the first container-isolated
 * workspace on a machine has to build the sandbox image, which is an apt and
 * pip install measured in minutes. Every other call is a filesystem operation.
 * A machine that has actually gone away fails immediately either way —
 * `callExecutor` refuses up front when nothing is connected — so this only
 * bounds a machine that is answering but slow.
 */
export const CREATE_TIMEOUT_MS = 10 * 60_000;

/** The default `exec` timeout when the caller sets none — mirrors the host
 * provider's own, since that is what runs the command on the far side. */
export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

/** Lines the executor prints to stdout for the desktop supervisor, which
 * reads them the way it reads the server's `LOXAIC_LISTENING` handshake. */
export const EXECUTOR_STDOUT = {
  connected: "LOXAIC_EXECUTOR_CONNECTED",
  disconnected: "LOXAIC_EXECUTOR_DISCONNECTED",
  /** The session was rejected — the executor exits rather than retrying a
   * token that will never work; the desktop restarts it with a fresh one. */
  unauthorized: "LOXAIC_EXECUTOR_UNAUTHORIZED",
  /** The server relayed the owner's `node.set`; the desktop decides. */
  runModelsOn: "LOXAIC_EXECUTOR_RUN_MODELS on",
  runModelsOff: "LOXAIC_EXECUTOR_RUN_MODELS off",
} as const;

/** Control lines the desktop writes to the executor's stdin after the first
 * line (which is the session token and nothing else): `roots` means "re-read
 * the roots file"; `node` is the desktop's node switch, to relay. */
export type ExecutorStdinCommand = { type: "roots" } | ({ type: "node" } & NodeControlState);

/** What a run is told when the machine a local workspace lives on is not
 * connected. The one message for every executor method, so the model — and
 * the user reading the tool result — see the same thing wherever it fails. */
export function executorOfflineMessage(name: string | null): string {
  const machine = name ? `Your machine ${name}` : "The machine this workspace lives on";
  return `${machine} is offline — open the Loxaic desktop app there and try again.`;
}
