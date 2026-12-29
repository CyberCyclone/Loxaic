import type { FileDiff, Workspace } from "./index";
import type { RunLimitChoices, TimeoutBasis } from "./waits";
import type { McpOverrides } from "./mcp-state";
import type { ThinkingLevel } from "./thinking";
import type { ClientLocalTime } from "./local-time";
import type { DeviceAnswer, ToolDeviceInfo } from "./location";
import type { SubAgentEvent, SubAgentLive } from "./subagents";
import { parseProgressNote, type ReviewAction, type ReviewMode, type ReviewVerdict, type RunReview } from "./progress-review";

/** Duplicated (structurally, not nominally) from @loxaic/agent so this
 * package stays dependency-free — packages/agent is the authority for
 * agent-loop *logic* (toolRequiresApproval etc.), this is only the wire shape. */
export type PermissionMode = "planning" | "manual" | "auto";

/** The modes a chat (a routine's included) can be in: never Planning, which
 * is the agent's alone. */
export type ChatPermissionMode = Exclude<PermissionMode, "planning">;

/** Whether a value off the wire is a chat's mode. */
export function isChatPermissionMode(value: unknown): value is ChatPermissionMode {
  return value === "manual" || value === "auto";
}

/**
 * What a client needs to say truthfully what an approval's buttons do (#266).
 * Both are facts about the run that is asking, fixed when it started. A
 * client's own mode selector says only what its *next* message will use, and
 * resets on every reload.
 *
 * Absent from a server that predates them, which also ignores `always` on
 * `agent.approve`: a client offers no standing grant then.
 */
export interface ApprovalContext {
  /** The asking run's permission mode. */
  mode?: PermissionMode;
  /** The one user whose "Allow always" is recorded: whoever sent the run,
   * since the tools and the policies are theirs. Anyone else who may answer
   * (an editor on a shared conversation) approves the one call. */
  granter_user_id?: string;
  /**
   * For `bash`: the command rules "Allow always" records (apps/server/src/
   * permissions/bash/rules.ts), proposed by the server — a client shows them
   * and never names its own. Empty or absent: there is no rule that says
   * exactly this command, and "Allow always" is not offered.
   */
  rules?: string[];
  /** Why an auto-mode command is asking: the permission check said ASK, or
   * could not answer. Absent when the mode simply asks. */
  check?: PermissionCheckNote;
  /** For `bash`: why the command rules ask, in a sentence for the person (a
   * push always asks; an ask rule names it). Absent when the mode simply asks,
   * with `check`, and from a server that predates it. */
  ask_reason?: string;
}

/** How risky the auto-mode permission check judged an action. A HIGH risk is
 * always sent to a person. Absent when the check did not say: never read
 * absent as low. */
export type PermissionCheckRisk = "low" | "medium" | "high";

/** What the check tells the person to do. Advice only: it never decided
 * whether the call ran. */
export interface PermissionCheckRecommendation {
  action: "allow" | "deny";
  /** One sentence: what to do and why. */
  text?: string;
}

/** A script an action runs, as the check read it just before judging. */
export interface PermissionCheckScript {
  /** As the command names it; `package.json` for a project script. */
  path: string;
  /** What runs it: `node`, `bash`, `./`, `npm run`. */
  via: string;
  /** For `npm run x` and its kin: the script's name, whose line is `content`. */
  package_script?: string;
  /** "agent": one of the agent's tool calls in this conversation wrote it.
   * "unknown": none of its recent calls did. */
  written_by: "agent" | "unknown";
  /** The tool that wrote it, when the agent did. */
  written_with?: string;
  /** An earlier part of the same command changes it before it runs, or may
   * do (a branch switch). */
  modified_before: boolean;
  /** What is on disk now, cut at 8 KB; absent when missing, withheld or
   * unreadable. */
  content?: string;
  truncated: boolean;
  missing: boolean;
  /** Not read: its name or place says it may hold credentials or private
   * settings (`.env`, a key, `/proc`, a home dotfile). */
  withheld?: true;
  /** Not read: its path has a variable in it, or an earlier `cd` in the
   * command goes somewhere that cannot be worked out, so which file runs is
   * unknown. */
  unresolved?: true;
  /** Not read: the project's package.json is too large to look the script
   * up in. */
  too_large?: true;
}

/** The parts of the check's judgement shown with any call it judged. */
export interface PermissionCheckJudgement {
  /** The check's own one-sentence reason, when it gave one; for a timeout,
   * an unreadable reply or an error, what went wrong. */
  reason?: string;
  /** What the check predicts the action will do, in one sentence. */
  effect?: string;
  risk?: PermissionCheckRisk;
  /** Which of the person's requests it serves, in its words. */
  serves?: string;
  /** It said the action serves none of the person's requests. Absent is not
   * the same: it may simply not have said. */
  unrelated?: true;
  /** For an ASK: the one thing it could not establish. */
  unsure?: string;
  recommend?: PermissionCheckRecommendation;
  /** The model that was asked, and the thinking level it was asked for in
   * its own word ("Off", "On", "Low"). No model when none was asked; no
   * effort when the model takes no level. */
  model?: string;
  effort?: string;
}

/** How a permission check ended, as `check.end` reports it. */
export type CheckEndOutcome =
  | "allow"
  | "refused"
  | "ask"
  | "timeout"
  | "unparseable"
  | "error"
  | "stopped"
  /** A person allowed or denied the call while it was being checked. */
  | "answered"
  /** A person stopped the check, or asked for the call to be checked again. */
  | "cancelled";

/**
 * A call auto mode's permission check is judging. A person may answer it while
 * the check works (`agent.approve`, `agent.deny`), have it checked again
 * (`check.retry`) or stop the check, so it carries what an approval would.
 * Everything but the call and its tool is absent from an older server, which
 * takes no answer until the check has ended.
 */
export interface PermissionChecking {
  call_id: string;
  tool: string;
  args?: Record<string, unknown>;
  /** As `ApprovalContext`. */
  mode?: PermissionMode;
  granter_user_id?: string;
  /** The check's own conversation (`SubAgentInfo.role: "check"`), and what it
   * runs on. Absent until it can be opened. */
  conversation_id?: string;
  model?: string;
  effort?: string;
}

/** What the auto-mode permission check made of a command it sent to a person. */
export interface PermissionCheckNote extends PermissionCheckJudgement {
  by: "classifier";
  /** `cancelled`: a person stopped the check. `timeout` only on calls checked
   * before checks lost their time limit. */
  outcome: "ask" | "timeout" | "unparseable" | "error" | "cancelled";
  /** The scripts the action runs, as the check was shown them. */
  scripts?: PermissionCheckScript[];
  /** How many more it runs that were not read. */
  scripts_not_read?: number;
  /** How many of the agent's calls in a row the check had already sent back
   * to it before asking the person about this one. */
  refusals?: number;
}

/**
 * Why a tool call failed in a way a person can act on, beyond its output text.
 * `sandbox_allocation` (#254): the conversation's sandbox could not start or
 * wake because its owner's running sandboxes fill their allocation, so a
 * client offers the Sandboxes screen. `reason` is "too_big" when the sandbox
 * alone exceeds the whole allocation (only an admin can help), otherwise
 * "count", "memory" or "cpus". `sandbox_processes`: the sandbox is at its
 * process limit, so nothing can start in it and the model cannot help; pausing
 * it from the same screen ends every process.
 */
export type ToolNotice =
  | { kind: "sandbox_allocation"; reason: "too_big" | "count" | "memory" | "cpus" }
  | { kind: "sandbox_processes"; limit: number };

/**
 * Why a call ran or did not: a `bash` command's rule or read-only set, or the
 * auto-mode permission check's judgement, whichever way it went:
 * - `classifier`: the check allowed it;
 * - `checked-refused`: the check did not, and it went back to the agent;
 * - `asked`: the check sent it to a person, who answered (`answer`).
 * Absent on a call a person approved with no check involved, and from a
 * server that predates it. A client shows a `by` it does not know as nothing.
 */
export interface ToolPermission extends PermissionCheckJudgement {
  by: "readonly" | "rule" | "isolated" | "classifier" | "denied" | "refused" | "checked-refused" | "asked";
  /** The rule that allowed or denied it. */
  rule?: string;
  /** For `asked`: what the person did. `unanswered`: a routine's approval
   * window ran out. */
  answer?: "allowed" | "denied" | "unanswered";
  /** For `asked`: why the check sent it to the person; `answered` when they
   * answered before it had decided. */
  outcome?: PermissionCheckNote["outcome"] | "answered";
}

export interface Todo { id?: string; text: string; status: "pending" | "in_progress" | "completed" }

/**
 * When a wait for a person runs out, carried on the event that starts the wait
 * and on the snapshot's pending entry — so a client can show a countdown, and
 * one that reconnects mid-wait still can.
 *
 * All optional: an older server sends none of them, and a client must then
 * show no countdown at all rather than guess one.
 */
export interface WaitDeadlineFields {
  /** How long the wait lasts, in ms — the value the server's timer uses. */
  timeout_ms?: number;
  /** When it runs out, in the *server's* epoch ms. A reconnecting client
   * corrects for its own clock with `stream.sync.server_now`. */
  expires_at?: number;
  /** Why it is that long: the user's setting, or stretched to fit this run's
   * slowest model request. */
  timeout_basis?: TimeoutBasis;
}

/**
 * What an answered step check-in wrote as a user row, before the progress
 * review replaced check-ins. Nothing writes it now; kept so stored rows are
 * still recognised as the server's (`isNudgeText`) and shown as notices.
 *
 * The nudges below are fixed text, never interpolated, for the reason this one
 * was: they become part of the conversation's replay, and the prompt prefix
 * only stays cacheable if the live push and the next turn's history load
 * produce the same bytes (see prompt-prefix.test.ts). Changing one leaves
 * stored rows with the old text, which `isNudgeText` and the client then no
 * longer recognise.
 */
export const CHECKIN_ANSWER_NUDGE =
  "Please stop using tools and give your best final answer now from what you have so far.";

/**
 * What a planning run's plan panel sends (#199). Each decision is an ordinary
 * message from the person who pressed the button — accepting starts a run in a
 * working mode, a suggestion or a rejection stays in planning — so the
 * decision is in the transcript for every device and every reload, and a
 * plan's status is read back from the reply that follows it.
 *
 * Fixed text, never interpolated, for that reading back: the client matches on
 * these exact strings. Rejecting costs one short model reply, deliberately —
 * without one, the next message would put two user rows in a row, which some
 * chat templates refuse. The rejection asks for that reply to be questions,
 * agreeing with the planning prompt: it used to say "wait for my next
 * message", which a model obeys with prose, and so every rejection also
 * earned the prose nudge and a second request before the questions came.
 */
export const PLAN_ACCEPTED_MESSAGE = "I accept this plan. Go ahead and implement it.";
export const PLAN_REJECTED_MESSAGE = "I'm rejecting this plan — don't implement it. Ask me what I'd like instead.";

/**
 * Persisted as a user row when a planning turn answers in prose (#199): the
 * server asks, once, for a plan or questions, and sends that one request with
 * `tool_choice: "required"`. Fixed text, never interpolated, for the reason
 * the check-in nudge was — the next turn has to replay it byte for byte —
 * and so the client can render it as a notice rather than as something the
 * user typed. Its row's author is null: nobody typed it.
 */
export const PLAN_REQUIRED_NUDGE =
  "Finish by calling propose_plan with your plan, or ask_questions if you need answers from me first.";

/**
 * Persisted as a user row straight after a summary that a run wrote in the
 * middle of its work, when the conversation filled the model's context
 * between two of its requests (compactWithinRun). The prompt then reads
 * system, summary, this — never ending on a system message, which several
 * chat templates refuse — and the model carries on with the task rather than
 * waiting for a turn that is not coming. Fixed text, never interpolated, for
 * the reason the others are, and so the client can show it as a
 * notice rather than as something the user typed. Its row's author is null.
 */
export const COMPACTION_CONTINUE_NUDGE =
  "The conversation above was compacted into the summary. Continue the task from where it left off.";

/**
 * Persisted as a user row when someone retries a reply that failed or was
 * stopped after its run had finished steps (`chat.retry` / `agent.retry`, or
 * an older client's `chat.continue` / `agent.continue`): those steps stay, the
 * unfinished one goes, and a new run picks the task up from them. Fixed text,
 * never interpolated, so the next turn replays it byte for byte and the client
 * can show it as a notice. Its row's author is null: nobody typed it.
 */
export const RUN_CONTINUE_NUDGE =
  "The previous reply was interrupted before it finished. Continue the task from where it left off.";

/**
 * Persisted as a user row when someone retries a reply that finished after
 * its run had done steps: the steps stay, only the final answer goes, and a
 * new run writes it again. Fixed and author-less, as `RUN_CONTINUE_NUDGE`.
 */
export const RUN_ANSWER_AGAIN_NUDGE = "Give your final answer again, from the work above.";

/**
 * Whether a user row's text is one the server wrote rather than a person:
 * a progress note, the plan and compaction nudges, or an old check-in's.
 * Rewind and retry target only what someone typed, and the author alone cannot
 * say so — an old answered check-in's nudge carries the id of the person who
 * pressed the button.
 */
export function isNudgeText(text: string): boolean {
  return (
    text === CHECKIN_ANSWER_NUDGE ||
    text === PLAN_REQUIRED_NUDGE ||
    text === COMPACTION_CONTINUE_NUDGE ||
    text === RUN_CONTINUE_NUDGE ||
    text === RUN_ANSWER_AGAIN_NUDGE ||
    parseProgressNote(text) !== null
  );
}

/**
 * Whether a user row is a note the server wrote, given who the row says wrote
 * it. Use this wherever the author is at hand; `isNudgeText` is for the places
 * that have only the words.
 *
 * A progress note and a retry's notes are only ever written with no author,
 * so their text under anyone's name is that person's message: typed by them,
 * shown as theirs, and theirs to rewind to. The older nudges are matched on
 * their text alone, because an answered check-in's carries the id of whoever
 * pressed the button.
 */
export function isServerNote(text: string, authorUserId: string | null | undefined): boolean {
  return parseProgressNote(text) !== null || isRetryNote(text) ? authorUserId === null : isNudgeText(text);
}

/** The words of a note a retry writes before its run (`RUN_CONTINUE_NUDGE`,
 * `RUN_ANSWER_AGAIN_NUDGE`). A note only with no author: see `isServerNote`. */
export function isRetryNote(text: string): boolean {
  return text === RUN_CONTINUE_NUDGE || text === RUN_ANSWER_AGAIN_NUDGE;
}

/**
 * The first line of the message the questions panel sends (#199). The rest is
 * one numbered line per question with its answer; the client builds it
 * (formatAnswers in apps/mobile/lib/plan.ts) and reads it back to render a
 * question set as answered.
 */
export const QUESTIONS_ANSWERED_PREFIX = "Answers to your questions:";

/** An uploaded file attached to a user message. `ref` is the id returned by
 * `POST /v1/files`; `mime` and `name` are advisory for rendering (the server's
 * DB row is the authority for both). */
export interface AttachmentRef { ref: string; mime: string; name?: string }

/** Shared client/server limits for attachments — one source so the composer's
 * caps and the upload route's rejections can't drift apart, and so no platform
 * can end up with a cap of its own. */
export const MAX_ATTACHMENTS = 4;

/** Images. Sniffable by magic bytes, sent to the model as `image_url` parts. */
export const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;

/** Text-ish formats: no parser, so no sandbox. These are read straight off
 * disk, validated as UTF-8, and inlined — which is why they stay available
 * when SANDBOX_MODE is "off" and DOCUMENT_MIMES do not. */
export const TEXT_MIMES = [
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/html",
  "text/xml",
  "application/xml",
  "text/yaml",
  "application/yaml",
  "application/json",
] as const;

/** Formats needing a real parser run over a file the server did not author.
 * Extraction happens inside the sandbox container, so these are rejected at
 * upload when no sandbox is configured.
 *
 * Everything here except PDF and RTF is a zip container, which is why the
 * in-sandbox extractor runs a decompression-bomb guard before reading one.
 * All of them are text-only: images embedded in a document are not read. */
export const DOCUMENT_MIMES = [
  "application/pdf",
  // Office Open XML (.docx/.xlsx/.pptx)
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  // OpenDocument (.odt)
  "application/vnd.oasis.opendocument.text",
  // Rich Text and EPUB
  "application/rtf",
  "text/rtf",
  "application/epub+zip",
] as const;

export const ATTACHMENT_MIMES = [...IMAGE_MIMES, ...TEXT_MIMES, ...DOCUMENT_MIMES] as const;

export type AttachmentClass = "image" | "text" | "document";

/** Which pipeline a mime takes. Returns null for anything not allowlisted —
 * callers treat that as "reject", never as a default class. */
export function attachmentClass(mime: string): AttachmentClass | null {
  const m = mime.toLowerCase();
  if ((IMAGE_MIMES as readonly string[]).includes(m)) return "image";
  if ((TEXT_MIMES as readonly string[]).includes(m)) return "text";
  if ((DOCUMENT_MIMES as readonly string[]).includes(m)) return "document";
  return null;
}

/** Images keep their own 10 MB cap; documents may be larger because what
 * bounds their prompt cost is MAX_EXTRACTED_BYTES, not the upload size. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

/** Ceiling on one attachment's extracted text. Deliberately far below what a
 * hosted assistant would allow: this text is inlined into a local model's
 * window, so the binding constraint is the window, not the disk. */
export const MAX_EXTRACTED_BYTES = 256 * 1024;

/** Ceiling on the cached `<ref>.txt` sidecar written at extraction time —
 * distinct from MAX_EXTRACTED_BYTES, which bounds what enters the *prompt*.
 * This is a disk/sandbox-paging ceiling: it exists so a big document still
 * has something for the agent to grep/fs_read through after the prompt-facing
 * copy has been truncated, without letting one attachment's cache grow
 * unbounded. Comfortably above MAX_EXTRACTED_BYTES; not meant to be tight. */
export const MAX_CACHED_EXTRACTION_BYTES = 4 * 1024 * 1024;

/** Pages `pdftotext` is allowed to walk. Bounds extraction time on a
 * pathological PDF independently of the byte cap. */
export const MAX_PDF_PAGES = 200;

/** The largest upload the route will accept, across all classes — what
 * @fastify/multipart's `limits.fileSize` is set to. Per-class caps are checked
 * after the bytes land, once the real size is known. */
export const MAX_UPLOAD_BYTES = Math.max(MAX_ATTACHMENT_BYTES, MAX_DOCUMENT_BYTES);

/** Per-class upload ceiling, for the size check after the bytes land. */
export function maxBytesForMime(mime: string): number {
  return attachmentClass(mime) === "image" ? MAX_ATTACHMENT_BYTES : MAX_DOCUMENT_BYTES;
}

/**
 * Browsers report `File.type` as "" for plenty of text formats — .md, .ts,
 * .yml, often .csv — so a strict mime allowlist alone would silently reject
 * exactly the source files a coding assistant is most likely to be handed.
 * Shared so the composer and the upload route agree on what an extension
 * means; the server still confirms the bytes independently.
 */
const EXTENSION_MIMES: Record<string, string> = {
  txt: "text/plain", text: "text/plain", log: "text/plain",
  md: "text/markdown", markdown: "text/markdown",
  csv: "text/csv", tsv: "text/tab-separated-values",
  json: "application/json", jsonl: "application/json",
  xml: "text/xml", html: "text/html", htm: "text/html",
  yaml: "text/yaml", yml: "text/yaml",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
  epub: "application/epub+zip",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", gif: "image/gif",
  // Source files. All plain text to us — the extension only has to get them
  // past the allowlist; nothing downstream cares which language it is.
  ts: "text/plain", tsx: "text/plain", js: "text/plain", jsx: "text/plain",
  py: "text/plain", rb: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", c: "text/plain", h: "text/plain", cpp: "text/plain",
  cs: "text/plain", php: "text/plain", swift: "text/plain", kt: "text/plain",
  sh: "text/plain", bash: "text/plain", zsh: "text/plain", sql: "text/plain",
  toml: "text/plain", ini: "text/plain", cfg: "text/plain", conf: "text/plain",
  env: "text/plain", diff: "text/plain", patch: "text/plain",
  // Extensionless dotfiles: ".gitignore".split(".") yields "gitignore",
  // so these key the same way any other extension does.
  gitignore: "text/plain", gitattributes: "text/plain", dockerignore: "text/plain",
  editorconfig: "text/plain", npmrc: "text/plain", nvmrc: "text/plain",
  bashrc: "text/plain", zshrc: "text/plain", profile: "text/plain",
};

/**
 * Best-effort mime for a picked file. A usable declared type always wins; the
 * extension is only consulted when the picker gave us nothing (or a generic
 * octet-stream). Returns null when neither yields an allowlisted mime, which
 * callers must treat as "reject".
 */
export function resolveAttachmentMime(declared: string | undefined, filename: string): string | null {
  const d = declared?.toLowerCase().trim();
  if (d && d !== "application/octet-stream" && attachmentClass(d)) return d;
  const ext = filename.toLowerCase().split(".").pop();
  if (!ext || ext === filename.toLowerCase()) return null;
  const byExt = EXTENSION_MIMES[ext];
  return byExt && attachmentClass(byExt) ? byExt : null;
}

/** Longest filename kept. Long enough for any real name, short enough that a
 * pathological one can't dominate the prompt or a response header. */
export const MAX_FILENAME_LENGTH = 200;

/**
 * A filename safe to put in a `Content-Disposition` header, a prompt, and the
 * UI. Everything the client sends is a claim: this keeps the basename only
 * (so no path component can survive), drops control characters — which in a
 * header would be response splitting, and in a prompt would be an escape
 * attempt — and caps the length. Never returns "", so a caller always has
 * something to render.
 */
export function sanitizeFilename(raw: unknown): string {
  if (typeof raw !== "string") return "file";
  // Decode *before* splitting, and that order is load-bearing: a name
  // containing %2F decodes to a separator, and decoding after the split would
  // reintroduce one that the split had already removed. Android's document
  // picker returns percent-encoded names off the content:// URI — a real
  // upload arrived as
  // "SESSION%202%20Accountability%20BIBLE%20DISCOVERY%20%26%20DISCUSSION%20QUESTIONS.docx"
  // which is what the user then saw on the chip, what the model was told the
  // file was called, and what went into Content-Disposition.
  //
  // decodeURIComponent throws on a stray "%" (a legitimate "100% done.pdf"),
  // so a failed decode keeps the original rather than rejecting the name.
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded, or not validly so — the raw name is the best we have.
  }
  // Both separators, so a Windows-style path can't smuggle a component past a
  // POSIX-only split.
  const base = decoded.split(/[/\\]/).pop() ?? "";
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim();
  // A leading dot is kept: the path split above already removed every
  // directory component, so stripping it was never the traversal defence — it
  // just mangled dotfiles. It also broke them outright, because the upload
  // route resolves the mime from this name and `.env` arriving as `env` looks
  // extensionless to resolveAttachmentMime, which then 415s a file the client
  // had already accepted. A name that is *only* dots has nothing left to be a
  // filename, so it falls back.
  if (!cleaned || /^\.+$/.test(cleaned)) return "file";
  return cleaned.length > MAX_FILENAME_LENGTH ? cleaned.slice(0, MAX_FILENAME_LENGTH) : cleaned;
}

/**
 * The "is this send well-formed" gate shared word-for-word by `chat.send`
 * and `agent.send` — pure so it's testable without a live socket. An
 * attachment-only message is valid (empty text is only an error when nothing
 * is attached either); returns the error string to send back, or null to
 * proceed.
 */
export function validateSendAttachments(content: unknown, attachments: unknown): string | null {
  const atts: unknown = attachments ?? [];
  if (!Array.isArray(atts) || atts.length > MAX_ATTACHMENTS) {
    return `Attach at most ${String(MAX_ATTACHMENTS)} files`;
  }
  // Elements too, not just the array. TypeScript's `string[]` on the wire type
  // is a claim about a JSON payload, not a fact, and the downstream ref check
  // is a regex — `RegExp.test` stringifies, so `[["<uuid>"]]` would otherwise
  // read as a valid uuid and reach a uuid-typed query.
  if (!atts.every((a: unknown) => typeof a === "string")) {
    return `Attach at most ${String(MAX_ATTACHMENTS)} files`;
  }
  if (typeof content !== "string" || (!content.trim() && atts.length === 0)) {
    return "Content required";
  }
  return null;
}

/**
 * What a turn's prompt was made of. Attribution has to happen server-side:
 * the agent ships its tool schemas in `body.tools`, which never appears in
 * `messages` at all, so no client-side estimate can ever account for it —
 * and on a small window that's the single largest slice.
 */
export type ContextCategory =
  | "system" /** System prompt. */
  | "tools" /** JSON tool schemas, sent out-of-band in `body.tools`. */
  | "summary" /** The newest compaction summary, replayed in place of everything before it. */
  | "history" /** Prior user + assistant turns replayed into the prompt. */
  | "reasoning" /** Prior thinking blocks re-fed. Legacy category — always 0 now. */
  | "tool_io" /** tool_call args + tool_result output. Unbounded; the runaway one. */
  | "current" /** The user message that triggered this turn. */
  | "response"; /** The reply just generated — measured, never apportioned. */

export interface ContextPart { category: ContextCategory; tokens: number }

/** One source's share of the `tools` part: the builtins together, or one MCP
 * server. `tokens` across every entry sum to exactly that part's tokens. */
export interface ContextToolSource {
  /** `"builtin"`, or the MCP server's id. */
  key: string;
  kind: "builtin" | "mcp";
  /**
   * "Built-in tools" for builtins, and **absent for an MCP server**. A server's
   * name is free text its owner typed, and this breakdown reaches everyone on
   * the conversation — shared viewers and the admin transcript included — on
   * every request, whether or not any of the server's tools was called. The
   * client names a server from its own server list, keyed on `key`.
   */
  name?: string;
  /** How many tool schemas this source put in the request. */
  tools: number;
  tokens: number;
}

export interface ContextBreakdown {
  /** `parts` sum to exactly this. Includes the response: it's in the window
   * now and will be in the next prompt, so the bar and the ring agree. */
  used_tokens: number;
  parts: ContextPart[];
  /** How many prior messages were replayed — everything since the newest summary. */
  history_messages: number;
  /**
   * From older servers only, which replayed the newest 50–74 rows and dropped
   * the rest: the cap, and whether it had dropped anything. A current server
   * drops nothing — a full conversation is compacted or its context extended —
   * and omits both, which an older client reads as "nothing dropped".
   */
  history_limit?: number;
  history_truncated?: boolean;
  /** The window the prompt was actually assembled against. Belt-and-braces on
   * top of the client's model-list refresh: it closes the races refresh can't
   * (refresh in flight, model changed mid-conversation, MOCK_INFERENCE). */
  window_tokens?: number | null;
  /** The `tools` part split by where each schema came from. Absent from a
   * breakdown written before it existed, and whenever no tools were offered —
   * "we were not told", never "nothing was offered". */
  tool_sources?: ContextToolSource[];
}

export interface TurnUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /**
   * Prompt-evaluation rate over the tokens actually evaluated. **Null when
   * the backend does not report how many that was** (LM Studio reports
   * nothing about caching anywhere), in which case there is no honest rate to
   * show — render `prompt_tokens` against `ttft_ms` instead. It must never be
   * derived as `prompt_tokens / ttft_ms`: a cached 30k-token prompt returns
   * its first token in ~400 ms, which that formula turns into "47,742 tok/s".
   */
  prompt_tps: number | null;
  gen_tps: number | null;
  total_ms: number;
  /** Wall-clock time to the first token — the prompt-evaluation cost, and the
   * honest thing to show beside `prompt_tokens` when `prompt_tps` is null. */
  ttft_ms?: number | null;
  /** Tokens the backend reported reusing from its KV cache. Null = the
   * backend does not report it, which is not the same as zero. */
  cached_tokens?: number | null;
  /** Tokens of this prompt that were a token-identical prefix of the previous
   * request — what we offered the backend to reuse. Computed by us, so it is
   * present on every backend; null only when there was no previous request.
   * Evidence about our own prompt, not proof the backend reused it. */
  reusable_tokens?: number | null;
  /** Speculative decoding (an MTP head): tokens the head drafted, and how
   * many the model accepted. Absent when the request was not speculated —
   * which is not the same as every guess being wrong. */
  draft_tokens?: number;
  draft_accepted_tokens?: number;
  /**
   * Attachments this turn's prompt left out because their class's budget was
   * full. Absent when nothing was dropped — and absence must be read as "this
   * turn dropped nothing", never as "nothing is ever dropped", since a turn
   * that reported no usage at all carries no answer either way.
   *
   * A fact about this turn, deliberately, rather than a prediction about the
   * next one: it is exactly what was sent, so it cannot be wrong, and it
   * appears next to the answer it explains.
   */
  omitted_attachments?: AttachmentRef[];
  context?: ContextBreakdown;
}

export type StreamStatus = "active" | "complete" | "error" | "cancelled";

/**
 * What a `/compact` did. `saved_tokens = before - after` (floored at 0):
 * `after` is the backend's own `completion_tokens` for the summary — exact —
 * and `before` is the previous turn's `prompt + completion`, i.e. exactly what
 * the next prompt would have replayed. When no prior usage record existed to
 * measure `before` from, it's estimated and `before_estimated` says so — the
 * UI renders a `~` rather than passing an estimate off as a measurement.
 */
export interface CompactionStats {
  messages_compacted: number;
  before_tokens: number;
  after_tokens: number;
  saved_tokens: number;
  before_estimated: boolean;
  /** Set when the run refused without calling the model: a summary with
   * nothing after it, or a thread too short to bother. Costs zero tokens. */
  skipped?: "already_compacted" | "too_short";
  /** The user's steering text ("make sure to include …"), verbatim. */
  guidance?: string;
  /** True when the server started this compaction itself, because the prompt
   * crossed AUTO_COMPACT_THRESHOLD of the model's window. Surfaced so the card
   * can say so: a summary nobody asked for, appearing mid-conversation, is
   * confusing unless it explains itself. */
  auto?: boolean;
}

/**
 * Payload kinds appended to a stream's durable log. Chat and agent share one
 * envelope, and both surfaces are tool-capable — every kind can appear on
 * either stream. Every event that names a message carries `message_id`
 * (including tool calls/results — the client used to have to infer this via
 * a placeholder-promotion hack; it doesn't need to anymore).
 */
export type StreamEventKind =
  | {
      kind: "message.start";
      message_id: string;
      author_type: "user" | "assistant" | "tool" | "summary";
      parent_id: string | null;
      /**
       * The row's position in the engine's replay order — the same `lamport`
       * the history route sorts by. A thread now loads a page at a time
       * (#213), so a snapshot can describe a run older than everything a
       * client has loaded; this is what lets the client place it, or leave it
       * for scroll-back, instead of appending it after the newest message.
       * Absent from an older server.
       */
      lamport?: number;
      model?: string;
      /** User messages arrive already-complete and carry their full text here. */
      text?: string;
      /** User messages only — images ride here the same way `text` does. */
      attachments?: AttachmentRef[];
      /**
       * Who wrote a message the *server* inserted on someone's behalf — today
       * only the check-in "answer now" instruction. A user id when a person
       * pressed the button; **null when nobody did** (the check-in timed out).
       * Absent on every other message and from an older server, which a
       * client must read as "not told", never as either answer.
       */
      author_user_id?: string | null;
      /**
       * When this message began, on the server's clock (epoch ms). A live
       * counter times the message from here, not from the run's start: an
       * agent turn is many messages, and the run's age on the newest one read
       * "Thinking… 1955s" for a reply seconds old. A client reading a live
       * event has no server clock, so it times from arrival; a snapshot
       * converts it with the sync's `server_now`. Absent from an older server.
       */
      started_at?: number;
    }
  | { kind: "text.delta"; message_id: string; text: string }
  | { kind: "thinking.delta"; message_id: string; text: string }
  /**
   * The reply is writing a tool call: which tool, and how many characters of
   * its arguments so far. A call is announced only once it is whole
   * (`tool.call`), and a long file takes a slow model many minutes to write, in
   * which the run looked stopped. Sent at most once a second, and never for a
   * call written within one. A client that predates it ignores it.
   */
  | { kind: "tool.writing"; message_id: string; tool: string; chars: number }
  | {
      kind: "message.end";
      message_id: string;
      status: "complete" | "error" | "cancelled";
      usage?: TurnUsage;
      error?: string;
      /** Why it failed, when the client offers a way out — see StreamErrorCode. */
      error_code?: StreamErrorCode;
      /**
       * Set on a `cancelled` reply that a progress review cut short before
       * anything had been written: there is nothing to show, and nobody
       * pressed Stop, so a client drops the bubble rather than leave a blank
       * "Stopped" one above the review's note. A reload hides it anyway
       * (cancelled rows are not loaded). A client that predates this keeps it.
       */
      discard?: true;
    }
  /**
   * The model request behind `message_id` has finished and this is what it
   * cost. Emitted once per request, the moment it completes — so it can arrive
   * long before that message's `message.end`, which a tool-calling message
   * defers until its tool results (and any approval) have landed. Without it
   * the context meter had nothing to show until the whole turn ended (#193).
   */
  | { kind: "message.usage"; message_id: string; usage: TurnUsage }
  /**
   * The model is being loaded for this request. `reason: "context_stage"` when
   * it is loading because its context stage changed (someone extended or
   * stepped it down), with the new context — so a conversation whose next
   * reply starts with a reload is told why. Absent on an ordinary load.
   */
  | { kind: "model.loading"; message_id: string; reason?: "context_stage"; to_tokens?: number | null }
  /**
   * A context-stage switch, step by step (llama/context-stage-switch.ts): the
   * model is reloaded at a larger (YaRN) or smaller context for everyone using
   * it. Folded into the snapshot as the latest step, so a reconnecting device
   * sees where the switch is.
   */
  | ({ kind: "context.stage" } & ContextStageStatus)
  /**
   * This conversation's KV cache, saved when its host model was reloaded, is
   * going back into the model before the request (apps/server/src/llama/
   * slot-store.ts) — the in-chat "Loading cached context" pill. Folded into
   * the snapshot as the latest step until the reply's first output.
   */
  | ({ kind: "prompt.cache" } & PromptCacheStatus)
  /**
   * This run is waiting for an inference slot, and is `position` places from
   * the front (1 = next to run).
   *
   * Re-emitted as the queue moves, so a waiting client counts down rather than
   * showing one number that goes stale. One number, not a place plus a
   * separate "runs ahead" count: with more than one slot those two differ, and
   * a client only ever renders the place.
   */
  | { kind: "run.queued"; position: number }
  /**
   * The run's permission mode (#311): written once as the run starts, and
   * again whenever someone who may act on the run switches it between Manual
   * and Auto mid-run (`agent.mode` with a `conversation_id`). The next tool
   * call, and any approval still waiting, is decided in this mode. Like
   * `subagent.*`, it says nothing about where the run is, so it never clears a
   * queue position.
   */
  | { kind: "run.mode"; mode: PermissionMode }
  | {
      kind: "iteration";
      n: number;
      /** Only from an older server, which had a step limit. */
      max?: number;
      /** As `max`. */
      unlimited?: true;
    }
  /**
   * A progress review started (progress-review.ts). `alongside`: on a free
   * inference slot, while the run carries on. `paused`: the run stopped at a
   * step boundary to lend the review its own slot. `review` is its card, still
   * under way; absent from an older server.
   */
  | { kind: "run.review.start"; mode: ReviewMode; review?: RunReview }
  /**
   * A progress review ended. `verdict` is null when the reviewer gave none in
   * time or could not be read. `action` is what the run did: a `steer` or an
   * `answer` also leaves a persisted user row (a progress note) whose
   * `message.start` follows this. `review` is its card, finished, by which
   * time its record can be read (`GET /v1/conversations/:id/reviews/:id`);
   * absent from an older server. The working-time ceiling of an unattended
   * run sends this with no start before it (`review.trigger: "limit"`).
   */
  | { kind: "run.review.end"; verdict: ReviewVerdict | null; reason?: string; action: ReviewAction; review?: RunReview }
  | { kind: "tool.call"; message_id: string; call_id: string; tool: string; args: Record<string, unknown> }
  | ({ kind: "approval.request"; call_id: string; tool: string; args: Record<string, unknown> } & ApprovalContext &
      WaitDeadlineFields)
  /**
   * A person answered the call's `approval.request`. Sent the moment the
   * answer lands, before the run re-takes its inference slot, so every device
   * stops offering the buttons at once rather than when the command's
   * `tool.result` arrives (an allowed command can run for minutes). A device
   * that answered keeps its request until this, `tool.result` or the end:
   * the server's word, never the send, is what says an answer arrived. An
   * unanswered request that times out, is withdrawn by a mode switch or ends
   * with a stop sends none.
   */
  | { kind: "approval.resolved"; call_id: string; answer: "allowed" | "denied" }
  /**
   * Auto mode's permission check started judging this call
   * (permissions/check.ts). It has no time limit. Said twice for one check:
   * at once, then again with its conversation and model when it can be opened.
   * Withdraws an approval pending for the same call: someone asked for it to
   * be checked again. Always followed by one `check.end` for the same call.
   */
  | ({ kind: "check.start" } & PermissionChecking)
  /**
   * The check ended. `outcome` is what happened next: `allow` (the call runs),
   * `refused` (sent back to the model), `ask` (a person is asked, an
   * `approval.request` follows), the check failing (`unparseable`, `error`,
   * which also ask), `answered` (a person decided the call meanwhile),
   * `cancelled` (a person stopped the check, and is asked, or a new check
   * follows), `timeout` (a routine's wait ran out, and the call does not run)
   * or `stopped` (the run was).
   */
  | { kind: "check.end"; call_id: string; outcome: CheckEndOutcome }
  /**
   * The run needs something only the sender's device has: its location, for
   * `get_location`. `ask`: the device shows "Share your location?"; false:
   * the person chose "Always allow", and the device answers without asking.
   * Only `user_id` (the run's sender) answers, with `device.answer`; anyone
   * else following the run is shown that the run waits on them. Ends with the
   * call's `tool.result`.
   */
  | ({ kind: "device.request"; call_id: string; request: "location"; ask: boolean; user_id: string; reason?: string } &
      WaitDeadlineFields)
  | {
      kind: "tool.result";
      message_id: string;
      call_id: string;
      tool: string;
      output: string;
      ok: boolean;
      diff?: FileDiff[];
      permission?: ToolPermission;
      /** A screenshot web_fetch took (#281), stored as an attachment. */
      images?: AttachmentRef[];
      /** web_fetch used the conversation's browser (#281). */
      browser?: true;
      notice?: ToolNotice;
      /** A `get_location` call: how it ended. */
      device?: ToolDeviceInfo;
    }
  /** Kept for app builds that read the live list from it; a current client
   * reads the list from the `todo_write` call (apps/mobile/lib/todos.ts). */
  | { kind: "todos"; todos: Todo[] }
  /** The project's instructions changed before this run, and the user message
   * `message_id` now carries a notice about it (an `instructions_update`
   * block). Sent separately because that message's own `message.start` went
   * out before the check ran. */
  | { kind: "instructions.update"; message_id: string; path: string; summary: string }
  /** The user message `message_id` invoked a skill ("/name …") and now
   * carries its instructions (a `skill` block). Sent separately for the same
   * reason as `instructions.update`. */
  | { kind: "skill.invoked"; message_id: string; name: string; source: "builtin" | "user" | "workspace" }
  /** The conversation's skills changed since the model was last told, and the
   * user message `message_id` now carries a notice about it (a
   * `skills_update` block). */
  | { kind: "skills.update"; message_id: string; summary: string }
  /** Emitted once by a compact run, before its message.end — the stats the
   * card renders, attached to the summary message. */
  | ({ kind: "compaction"; message_id: string } & CompactionStats)
  | ({ kind: "prompt.stats" } & PromptStats)
  /** A sub-agent this run spawned: its start, what changed about it, its end.
   * On the *parent's* stream, so a thread's cards, its Sub-agents list and a
   * child's approval need no subscription to the child — see ./subagents. */
  | SubAgentEvent;

export interface StreamSnapshotMessage {
  message_id: string;
  author_type: "user" | "assistant" | "tool" | "summary";
  parent_id: string | null;
  /** Folded from `message.start` — see its doc. Absent from an older server. */
  lamport?: number;
  /** Folded from `message.start` — see its doc. Absent from an older server. */
  started_at?: number;
  model?: string;
  text: string;
  thinking: string;
  /** Present on user messages that carried images (folded from `message.start`). */
  attachments?: AttachmentRef[];
  /** Present on summary messages once their compaction event has landed. */
  compaction?: CompactionStats;
  /** Folded from `instructions.update`: user messages only. */
  instructions_update?: { path: string; summary: string };
  /** Folded from `skill.invoked`: user messages only. */
  skill?: { name: string; source: "builtin" | "user" | "workspace" };
  /** Folded from `skills.update`: user messages only. */
  skills_update?: { summary: string };
  tool_calls: {
    call_id: string;
    tool: string;
    args: Record<string, unknown>;
    output?: string;
    ok?: boolean;
    diff?: FileDiff[];
    permission?: ToolPermission;
    images?: AttachmentRef[];
    browser?: true;
    notice?: ToolNotice;
    device?: ToolDeviceInfo;
  }[];
  /** The call being written right now (`tool.writing`); gone once it is whole
   * or the message ends. */
  writing?: { tool: string; chars: number };
  status: "streaming" | "complete" | "error" | "cancelled";
  usage?: TurnUsage;
  error?: string;
  error_code?: StreamErrorCode;
  /** Folded from `message.start` when present — see its doc. */
  author_user_id?: string | null;
}

/**
 * What a model request is about to cost, sent before the request goes out —
 * the only evidence a person has, for the minutes a big prompt can take to
 * evaluate, that "Processing prompt…" is work and not a hang.
 *
 * Emit-only: computed from what the engine already measures before every
 * request, so nothing about the prompt itself changes. Every figure is an
 * estimate and is labelled as one; `null` always means "not known", never 0.
 */
export interface PromptStats {
  message_id: string;
  /** Estimated prompt size in tokens. */
  prompt_tokens_est: number;
  /** `measured_prefix`: the previous request's measured size plus an estimate
   * of what was appended — the usual case, and close. `estimate`: characters
   * over a per-kind ratio, for a first request or a broken prefix. */
  est_basis: "measured_prefix" | "estimate";
  /** Tokens repeated exactly from the previous request — what the backend was
   * offered to reuse. 0 is a real measurement (the prefix broke); null is
   * "no previous request to compare with". */
  reusable_tokens: number | null;
  window_tokens: number | null;
  /** Estimated time to evaluate the part not reusable, from this deployment's
   * recent prompt-processing rate for the model. Null when there is no rate
   * yet (a fresh server, a new model) or the model is loading first. */
  eta_ms: number | null;
  /** Server epoch ms the request was sent. */
  started_at: number;
  /** The one measured part: what the backend itself reports about this
   * request while evaluating it (llama.cpp's `return_progress`). `prompt.stats`
   * is re-emitted, throttled, as it moves. **Absent** when the backend reports
   * nothing — LM Studio and every hosted API today — and absence means "we
   * were not told": the estimates above stand. Never null- or zero-filled. */
  progress?: PromptProgress;
}

export type PromptCacheStep = "restoring" | "restored" | "failed";

export interface PromptCacheStatus {
  message_id: string;
  step: PromptCacheStep;
  /** Tokens of the conversation the saved cache holds. */
  tokens: number;
  bytes_total: number;
  bytes_done: number;
  /** `bytes_done` is elapsed time against how long the save took, not what
   * was read: say "about". */
  estimated: boolean;
  /** Server epoch ms the restore began. */
  started_at: number;
}

/** Why a host model's process went, taking the conversations' caches in it. */
export type PromptCacheLossReason =
  | "settings"
  | "context_stage"
  | "restart"
  | "unload"
  | "evicted"
  | "crash"
  | "device_lost"
  /** Reloaded, and the save that would have kept it was skipped for lack of
   * disk space on the server. */
  | "no_disk";

/**
 * What a conversation's next turn on a model will find
 * (`GET /v1/conversations/:id/prompt-cache?model=`):
 * - `none`: not a host model, no turn yet, or the last turn used another model.
 * - `warm`: the process that read it is still up — a claim of nothing more.
 * - `saved`: kept across a reload; it goes back in at the next turn.
 * - `lost`: the process that held it is gone, so the next turn re-reads all of
 *   it. `reread_seconds` from this model's recent prompt rate, or null.
 */
export type PromptCacheView =
  | { state: "none" }
  | { state: "warm" }
  | { state: "saved"; tokens: number }
  | {
      state: "lost";
      reason: PromptCacheLossReason;
      tokens: number;
      reread_seconds: number | null;
      /** `no_disk` only: what the save needed and what was free, in bytes. */
      need_bytes?: number;
      free_bytes?: number;
    };

/** A backend's own account of how far prompt evaluation has got. */
export type ContextStageStep = "waiting" | "reloading" | "rereading" | "applied" | "failed";
/**
 * Why a stage is changing:
 * - `full`: the conversation filled its window and the model is set to extend.
 * - `chosen`: someone chose it (the modal, Context settings, the popup).
 * - `new-conversation`: a new conversation stepping the model back down.
 * - `compact-first`: a switch to a smaller stage after compacting to fit it.
 */
export type ContextStageReason = "full" | "chosen" | "new-conversation" | "compact-first";

export interface ContextStageStatus {
  step: ContextStageStep;
  reason: ContextStageReason;
  /** Nobody pressed anything: the model's `whenFull` or a new conversation. */
  auto: boolean;
  model: string;
  from_stage: number;
  to_stage: number;
  /** The window one conversation gets at each stage (per slot), not the
   * whole load's `ctx-size`. */
  from_tokens: number | null;
  to_tokens: number | null;
  /** The YaRN factor the target stage loads with; null for standard. */
  yarn_factor: number | null;
  /** `waiting`: place in line, 1 = next. */
  position?: number;
  /** `waiting`: other conversations replying on this model right now. */
  running?: number;
  /** `reloading`: how long this model last took to load at this context. */
  eta_ms?: number | null;
  /** `rereading`: the backend's own progress through this conversation. */
  progress?: PromptProgress;
  /** `failed`, or an `applied` that stopped short of the target (another
   * conversation still needs a larger stage). */
  message?: string;
}

export interface PromptProgress {
  /** The prompt as the backend tokenised it — not an estimate. */
  total_tokens: number;
  /** What the backend actually reused from its cache — ground truth, unlike
   * `reusable_tokens`, which is what we offered. */
  cached_tokens: number;
  /** Evaluated so far, cached tokens included. */
  processed_tokens: number;
  /** The backend's own clock since it started on this request. */
  elapsed_ms: number;
  /** Time left at the rate measured so far on this request. Null until enough
   * has been evaluated to call it a rate. */
  remaining_ms: number | null;
}

/** Everything-so-far, folded server-side from the durable log. The client
 * renders this instantly on subscribe, then applies live `stream.event`s
 * with `seq` greater than this snapshot's `seq`. */
export interface StreamSnapshot {
  messages: StreamSnapshotMessage[];
  /** Present while the run is still waiting for an inference slot. Cleared as
   * soon as it starts, so a client that reconnects mid-queue sees the wait and
   * one that reconnects mid-answer does not. */
  queued?: { position: number };
  /** The latest step of a context-stage switch this run made. Kept once it
   * ends too, so the card reads the same after a reconnect. */
  context_stage?: ContextStageStatus;
  // agent-only:
  iteration?: { n: number; max?: number; unlimited?: true };
  /** For older app builds only, like the `todos` event. */
  todos?: Todo[];
  pending_approval?: { call_id: string; tool: string; args: Record<string, unknown> } & ApprovalContext &
    WaitDeadlineFields;
  /** The call auto mode's permission check is judging right now, between its
   * `check.start` and `check.end`. Absent from a finished run's snapshot, and
   * from an older server. */
  checking?: PermissionChecking;
  /** A `device.request` still waiting for the sender's device. Absent from a
   * finished run's snapshot, and from an older server. */
  pending_device_request?: { call_id: string; request: "location"; ask: boolean; user_id: string; reason?: string } &
    WaitDeadlineFields;
  /** Present from just before a model request until its first output — so a
   * client reconnecting fifteen minutes into prompt evaluation is told what
   * is being evaluated, not just that something is. */
  prompt_stats?: PromptStats;
  /** The latest step of this run's saved-cache restore, if it made one. */
  prompt_cache?: PromptCacheStatus;
  /** Present while a progress review of this run is under way, so a client
   * that reconnects mid-review still says so. */
  reviewing?: { mode: ReviewMode };
  /** This run's progress reviews so far, in thread order, folded from
   * `run.review.*` (`withRunReview`); one without `ended_at` is under way.
   * Absent when it has had none, and from an older server. */
  reviews?: RunReview[];
  /** The sub-agents this run spawned, folded from its `subagent.*` events.
   * Absent when it spawned none. */
  subagents?: SubAgentLive[];
  /** The run's permission mode now, folded from `run.mode` (#311). Absent from
   * an older server, and for a run that never had one (compaction). */
  mode?: PermissionMode;
}

/**
 * What a conversation's run is doing, as the thread list reports it (#282).
 *
 * The registry's view of a run — the same vocabulary the agent header uses —
 * stripped down to what a row can say in one line. Deliberately not the
 * stream log: a list of fifty conversations cannot subscribe to fifty streams
 * to learn a five-letter word (see `ws/delivery.ts`), and the registry is the
 * one place that already answers "is a run going here" (`active_run` on
 * `GET /v1/conversations/:id` is the same fact at one row).
 *
 * `stopping` is NOT here: it is a client-side acknowledgement with no server
 * counterpart (#113), overlaid locally on the conversation whose Stop was
 * pressed.
 */
export type RunActivity = "queued" | "running" | "awaiting_approval";

/**
 * Why somebody is being told about a conversation.
 *
 * Closed, and the same vocabulary the server's notifier uses
 * (apps/server/src/notifications/types.ts): a new trigger is a change on both
 * sides at once, not a string a client happens not to recognise yet.
 *
 * - `run_finished`: a chat or agent run finished answering.
 * - `needs_you`: a run stopped and is waiting for this person — a tool
 *   approval, a location question, or a plan/questions hand-over.
 */
export type NotificationTrigger = "run_finished" | "needs_you";

export const NOTIFICATION_TRIGGERS: readonly NotificationTrigger[] = ["run_finished", "needs_you"];

export function isNotificationTrigger(value: unknown): value is NotificationTrigger {
  return typeof value === "string" && (NOTIFICATION_TRIGGERS as readonly string[]).includes(value);
}

/** Unread counts per surface — the sidebar's numbers. Per surface rather than
 * one total because the badge sits on Chat, Agent and Routines separately, and
 * a total would have to be undone by hand on the one list someone opens. */
export interface NotificationCounts {
  chat: number;
  agent: number;
  routine: number;
}

export type ServerMessage =
  /** A watched conversation's run started, changed what it is doing, or ended
   * (`run: null`) — see `conversations.watch`. Replacement semantics per
   * conversation: this is the row's whole truth about liveness, not a delta.
   * `queue_position` rides only on `queued`. */
  | {
      type: "conversation.run";
      conversation_id: string;
      run: RunActivity | null;
      queue_position?: number;
    }
  | {
      type: "turn.started";
      stream_id: string;
      conversation_id: string;
      user_message_id: string;
      /** The send this started, when it named itself — always present on a
       * replay answering `send.status`. */
      client_ref?: string;
      /** A retry asked to put the agent's file edits back first: what was
       * restored and what could not be. */
      restored_files?: FileRestoreReport;
    }
  /** Answers `send.status` for a send this server never heard of, or no
   * longer remembers: the message may not have been sent. */
  | { type: "send.unknown"; client_ref: string }
  | {
      type: "conv.streams";
      conversation_id: string;
      streams: { stream_id: string; status: StreamStatus; last_seq: number }[];
    }
  | {
      type: "stream.sync";
      stream_id: string;
      conversation_id: string;
      seq: number;
      status: StreamStatus;
      snapshot: StreamSnapshot;
      /** The server's clock when this was sent, so a client can turn a
       * snapshot's `expires_at` into a countdown on its own clock. */
      server_now?: number;
      /** When the run began, on the server's clock (read with `server_now`). */
      started_at?: number;
    }
  | { type: "stream.event"; stream_id: string; conversation_id: string; seq: number; event: StreamEventKind }
  | {
      type: "stream.end";
      stream_id: string;
      conversation_id: string;
      seq: number;
      status: "complete" | "error" | "cancelled";
      usage?: TurnUsage;
      error?: string;
      /** A machine-readable reason alongside `error`, when the client should
       * handle it rather than just show it. Absent on an older server. */
      error_code?: StreamErrorCode;
    }
  | { type: "agent.mode_changed"; mode: PermissionMode }
  /**
   * An approve or deny reached a run that no longer holds that call: it was
   * answered elsewhere, withdrawn or timed out, or the run ended. Sent only to
   * someone who may act on the conversation (a refusal stays silent), so the
   * client can ask for a fresh snapshot rather than wait on an answer that
   * did nothing.
   */
  | { type: "approval.stale"; conversation_id: string; call_id: string; stream_id?: string }
  /**
   * Messages were removed from the end of a conversation: a rewind, or the
   * old reply a retry replaced. Sent to every socket watching it. The client
   * drops `removed_ids`, and every run whose `stream_id` is in
   * `removed_stream_ids` — their logs are deleted, so a snapshot of one
   * already on its way must not put the messages back.
   */
  | {
      type: "conversation.rewound";
      conversation_id: string;
      /** The first message removed, or for a retry the message kept and
       * answered again. */
      from_message_id: string;
      removed_ids: string[];
      removed_stream_ids: string[];
      /** "rewind" removed `from_message_id` too; "retry" kept it. */
      reason: "rewind" | "retry";
    }
  /**
   * The conversation's workspace changed: its owner moved it to another
   * image (#253). Sent to every socket watching it, so the Inspector and
   * pill on another device say which image the next run uses. Null is a
   * plain scratch workspace in Loxaic's own image.
   */
  | {
      type: "conversation.workspace";
      conversation_id: string;
      workspace: Workspace | null;
    }
  /**
   * The conversation's title changed: its owner renamed it. Sent to every
   * socket whose thread list shows the row, and to any socket following the
   * thread, so a rename is not a change only the device that made it sees.
   * It carries the new title rather than an instruction to re-fetch: the row
   * update is one field, and a refetch per rename would cost a list request
   * on every device for one word.
   */
  | { type: "conversation.renamed"; conversation_id: string; title: string }
  /**
   * The mode the conversation's owner last sent in or picked (#311), which
   * their selector opens the thread in. Sent to every socket watching it, so
   * the owner's other devices follow; only the owner's picks and sends set it.
   */
  | { type: "conversation.mode"; conversation_id: string; mode: PermissionMode }
  /** Its owner turned the progress review off or on, maybe on another device. */
  | { type: "conversation.limits"; conversation_id: string; progress_review_off: boolean }
  /**
   * Something happened in a conversation this device is not looking at: a run
   * finished answering, or a run stopped and is waiting on a person.
   *
   * The in-app half of a notification. A device with no socket gets the same
   * thing as a push instead (see apps/server/src/notifications/), which is why
   * this is not folded into `conversation.run`: that message is per-watched-
   * conversation and only reaches a socket that asked, while a notification is
   * about a thread nobody has open.
   *
   * `notification_id` is stable per event so a client can drop a repeat: the
   * same run finishing twice, or a client that reconnects and re-reads.
   */
  | {
      type: "notification.item";
      notification_id: string;
      conversation_id: string;
      conversation_title: string;
      trigger: NotificationTrigger;
      /** The sentence to show. Empty when the recipient has previews off, in
       * which case the client shows the title alone. */
      body: string;
      /** Which list this belongs on, so the badge lands on the right surface. */
      surface: "chat" | "agent" | "routine";
    }
  /**
   * Unread counts per surface, sent when they change. The thread list reads its
   * dots from the conversations list, which carries `unread` per row; this is
   * the sidebar's number, and a device that has not loaded a list yet.
   */
  | { type: "notification.summary"; counts: NotificationCounts }
  | {
      type: "error";
      error: string;
      code?: StreamErrorCode;
      /** The `client_ref` of the send this refuses, when it refuses one — so a
       * client with several sends in flight takes back the right bubble. */
      client_ref?: string;
      conversation_id?: string;
      stream_id?: string;
    };

/**
 * Errors a client handles specially rather than as a toast.
 * - `local_model_no_room`: a host model that pinned models leave no GPU memory
 *   for. Shown as a modal naming them.
 * - `context_cannot_fit`: Loxaic refused to send a request that cannot fit the
 *   model's context even after compacting — a message bigger than the window.
 * - `context_overflow`: the model's backend refused a request as longer than
 *   its context (a size Loxaic did not know, or got wrong).
 *
 * Both context codes are offered "Edit message" (a rewind to the message,
 * #166) and Retry on the failed reply.
 */
export type StreamErrorCode = "local_model_no_room" | "context_cannot_fit" | "context_overflow";

/** The codes a server sends; anything else off the wire is dropped. */
export const STREAM_ERROR_CODES: readonly StreamErrorCode[] = ["local_model_no_room", "context_cannot_fit", "context_overflow"];

/** Whether a code is one of `STREAM_ERROR_CODES` — for a value that came from
 * an error object or a stored column, which only claims to be one. */
export function isStreamErrorCode(value: unknown): value is StreamErrorCode {
  return typeof value === "string" && (STREAM_ERROR_CODES as readonly string[]).includes(value);
}

/** What a file-checkpoint restore did (a rewind or a retry, #166). Only the
 * agent's own edit tools are tracked; `skipped` says why a file was not put
 * back. */
export interface FileRestoreReport {
  restored: string[];
  skipped: { path: string; reason: string }[];
}

export type ClientMessage =
  | {
      type: "chat.send";
      content: string;
      model?: string;
      conversation_id?: string;
      parent_id?: string;
      /** Refs from `POST /v1/files`. The server re-validates ownership. */
      attachments?: string[];
      /** The client's own name for this send, echoed on an `error` that
       * refuses it. Opaque to the server. */
      client_ref?: string;
      /** MCP choices made before the conversation existed. Written only when
       * this send creates the conversation, so its first request already
       * leaves out what was switched off; ignored for an existing one, which
       * changes through `PATCH /v1/conversations/:id`. */
      mcp_overrides?: McpOverrides;
      /** The context stage chosen in Context settings before the conversation
       * existed; read only by the send that opens it. */
      context_stage?: number;
      /** How hard to think, from the composer's `+` menu. Every send carries
       * it; absent (an older client) means `DEFAULT_THINKING_LEVEL`. Ignored
       * for a model that takes no level. */
      thinking_level?: ThinkingLevel;
      /** Run limits turned off before the conversation existed. As with
       * `mcp_overrides`, written only when this send creates it. */
      run_limits?: RunLimitChoices;
      /** The sending device's time zone, so the model is told the person's
       * local date and time with this message. Absent (an older client) means
       * the message carries none. */
      local_time?: ClientLocalTime;
      /** The chat's mode for this run: Auto (the client's default) has auto
       * mode's permission check decide each command, Manual asks about every
       * one. Absent (an older client, which offers no switch) means Manual. */
      mode?: ChatPermissionMode;
    }
  | {
      type: "agent.send";
      content: string;
      model?: string;
      mode?: PermissionMode;
      conversation_id?: string;
      parent_id?: string;
      /** Refs from `POST /v1/files`. The server re-validates ownership. */
      attachments?: string[];
      /** As on `chat.send`. */
      client_ref?: string;
      /** As on `chat.send`. */
      mcp_overrides?: McpOverrides;
      /** The context stage chosen in Context settings before the conversation
       * existed; read only by the send that opens it. */
      context_stage?: number;
      /** As on `chat.send`. */
      thinking_level?: ThinkingLevel;
      /** As on `chat.send`. */
      run_limits?: RunLimitChoices;
      /** As on `chat.send`. */
      local_time?: ClientLocalTime;
    }
  /**
   * Retry the newest reply's last step, on `model` — the composer's choice, so
   * retrying on another model is a model switch and then Retry. A step the
   * run finished (a tool call that ran) is never removed. Once the reply has
   * one, only its unfinished last step or its final answer goes, a
   * `RUN_CONTINUE_NUDGE` or `RUN_ANSWER_AGAIN_NUDGE` row follows, and a new
   * run answers that row. Before then the reply goes and the newest message
   * someone typed is answered again. `client_ref` works as on a send
   * (`send.status` included).
   */
  | {
      type: "chat.retry";
      conversation_id: string;
      model?: string;
      client_ref?: string;
      thinking_level?: ThinkingLevel;
      /** Put back the files the reply's turn edited before answering again.
       * Ignored when the retry keeps the reply's steps, whose edits stay. */
      restore_files?: boolean;
      /** As on `chat.send`. */
      mode?: ChatPermissionMode;
    }
  | {
      type: "agent.retry";
      conversation_id: string;
      model?: string;
      mode?: PermissionMode;
      client_ref?: string;
      thinking_level?: ThinkingLevel;
      /** As on `chat.retry`. */
      restore_files?: boolean;
    }
  /**
   * What a client sent for Continue before Retry kept a reply's steps. Now
   * answered as a retry that puts no files back; kept for those clients.
   */
  | {
      type: "chat.continue";
      conversation_id: string;
      model?: string;
      client_ref?: string;
      thinking_level?: ThinkingLevel;
      /** As on `chat.send`. */
      mode?: ChatPermissionMode;
    }
  | {
      type: "agent.continue";
      conversation_id: string;
      model?: string;
      mode?: PermissionMode;
      client_ref?: string;
      thinking_level?: ThinkingLevel;
    }
  /** Run a built-in slash command against an existing conversation. The
   * surface is implied by which socket this arrives on (chat vs agent), which
   * decides whose history loader the command sees. */
  | { type: "command.run"; command: string; conversation_id: string; model?: string; args?: string }
  /** cursors = last seq the client has already applied, per stream_id it knows about. */
  | { type: "stream.subscribe"; conversation_id: string; cursors?: Record<string, number> }
  /**
   * "Tell me when a run starts, changes state, or ends on any of these
   * conversations" (#282) — the thread list's liveness watch, answered with
   * `conversation.run` notices.
   *
   * A *replacement* set, not an addition: the client re-sends its whole
   * visible list whenever it changes, and the server watches exactly that.
   * Deliberately not fifty `stream.subscribe`s: each of those answers with
   * catch-up snapshots of the conversation's last runs, which for a list is
   * megabytes of traffic to learn a five-letter word. Ids the caller cannot
   * see are dropped from the watch silently — like `stream.stop`, no answer
   * that could be probed for existence.
   */
  | { type: "conversations.watch"; conversation_ids: string[] }
  /** What became of a send whose answer this socket may have missed — its
   * socket was replaced before `turn.started` (or its refusal) arrived. The
   * server replays that answer, or says `send.unknown`. An older server
   * ignores it. */
  | { type: "send.status"; client_ref: string }
  | { type: "stream.stop"; stream_id: string }
  /**
   * The mode selector moved. With the `conversation_id` of an agent thread:
   * from its owner, the thread remembers the pick as the mode it opens in;
   * from the run's sender, a run going there (with its sub-agents) switches
   * between Manual and Auto at once, for its next tool call and any approval
   * still waiting (#311). Planning, in or out, applies from the next message:
   * its prompt and tools are fixed for the run. Anyone else, and a message
   * without an id (an older client, or a thread not yet created), is only
   * echoed back.
   */
  | { type: "agent.mode"; mode: PermissionMode; conversation_id?: string }
  /**
   * A chat's mode switch moved: `agent.mode`'s rules for a chat or a
   * routine's chat. From the run's sender, a run going there switches between
   * Manual and Auto at once; from the owner, the chat remembers it. Anyone
   * else, and a message without an id, changes nothing.
   */
  | { type: "chat.mode"; mode: ChatPermissionMode; conversation_id?: string }
  /** `stream_id` names the run being answered. Call ids are the model's own and
   * repeat (`call_0`), and a thread can now have a parent and its sub-agents
   * each waiting on one — so a client that knows the stream says so, and that
   * run alone is answered. Absent (an older client) means any run the caller
   * may act on that holds the call id, as before.
   *
   * `always` asks for the tool to stop asking from now on, as well as
   * approving this call. Honoured only from the approval's `granter_user_id`;
   * from anyone else it approves the one call. */
  | { type: "agent.approve"; call_id: string; stream_id?: string; always?: boolean }
  /** The sender's device answering a `device.request` of the run `stream_id`
   * (required: call ids repeat across runs). From anyone but the run's
   * sender, or for a request no longer waiting, it does nothing. */
  | ({ type: "device.answer"; stream_id: string; call_id: string } & DeviceAnswer)
  | { type: "agent.deny"; call_id: string; stream_id?: string }
  /** Judge a call again: the permission check under way is dropped, or the
   * question left by one that gave no verdict is withdrawn, and a new check
   * starts on whatever model is chosen now. From anyone who may answer the
   * call; answered with `approval.stale` when neither is waiting. */
  | { type: "check.retry"; stream_id: string; call_id: string }
  /**
   * This device is (or stopped) looking at a conversation.
   *
   * It is the only input to notification suppression: the server keeps it per
   * device, and a push is withheld from a device whose focus is the very
   * conversation the notification is about. Null means the app is open with no
   * thread — the list, a settings panel — which suppresses nothing.
   *
   * A device that goes away takes its focus with it: a socket that closes clears
   * it, because a phone that was shut while a run finished is exactly the device
   * that must be woken.
   */
  | { type: "notifications.focus"; conversation_id: string | null };
