import { v4 as uuid } from "uuid";
import { and, asc, db, eq, gt, isNull } from "@loxaic/db";
import { conversations, messages, usageRecords, userPrefs } from "@loxaic/db/schema";
import {
  PLAN_REQUIRED_NUDGE,
  DEFAULT_PROVIDER_ID,
  type PromptProgress,
  type PromptStats,
  type StreamEventKind,
  progressNoteText,
  sanitizeFilename,
  isStreamErrorCode,
  type AttachmentRef,
  type ContentBlock,
  type ContextBreakdown,
  LIMITS_ON,
  type RunLimits,
  type TimeoutBasis,
  type TurnUsage,
  DEFAULT_THINKING_LEVEL,
  MAX_SUBAGENTS_PER_MESSAGE,
  parseTodoList,
  type ThinkingLevel,
  type CheckEndOutcome,
  type PermissionChecking,
  type PermissionCheckNote,
  type PermissionCheckScript,
  type ToolNotice,
  type ToolPermission,
  LOCATION_TOOL_NAME,
  type LocationOutcome,
  type ToolDeviceInfo,
} from "@loxaic/types";
import {
  countDocumentParts,
  countImageParts,
  streamCompletion,
  visionErrorMessage,
  type ChatMessage,
  type ToolCall,
  type CompletionResult,
  type StreamOptions,
} from "../../inference/provider.ts";
import {
  attachmentContentParts,
  DOCUMENT_SYSTEM_ADDENDUM,
  selectAffordableAttachments,
} from "../../files/storage.ts";
import { invalidateBackendModels, modelRunInfo, resolveWindow } from "../../inference/models.ts";
import { assertModelUsable, isOnOthersDevice, modelSupportsImages, resolveModelRef } from "../../inference/providers.ts";
import {
  apportion,
  estimateTallyTokens,
  promptFront,
  promptFrontLength,
  tallyChatMessages,
  tallyFrontedPrompt,
  tallyToolSources,
  type ContextTally,
} from "../../inference/context.ts";
import { prefillRate, recordPrefill } from "../../inference/prefill-rate.ts";
import { fingerprintPrompt, measureReuse, recordPrompt, type PromptReuse } from "../../inference/prompt-reuse.ts";
import type { PermissionMode, ResolvedTool, ToolName } from "@loxaic/agent";
import { HANDOVER_TOOL_NAMES, SKILL_TOOL_NAME, SUBAGENT_TOOL_NAME } from "@loxaic/agent";
import {
  REPLY_CUT_NOTE,
  SUBAGENT_SYSTEM_ADDENDUM,
  loadSubagentPolicy,
  offeredSubagentModels,
  offersModelChoice,
  subagentModelFor,
  tooManySubagentsText,
  type SubagentModelPolicy,
} from "./subagent-policy.ts";
import type { SubagentCall, SubagentOutcome, SubagentParent } from "./subagentRun.ts";
import { turnDraftUsage, usageRecordValues } from "./usage-record.ts";
import { recordRequestShape } from "./request-shape.ts";
import { jsonbSafe } from "./jsonb-safe.ts";
import { thinkingFields } from "../../inference/thinking.ts";
import { executeTool, resolvePath, toolNeedsSandbox, type ToolResult } from "../../agent/executor.ts";
import { extractDocumentBytes } from "../../files/extract.ts";
import { recordBeforeWrite, type CheckpointTurn } from "../../agent/checkpoints.ts";
import { withNestedInstructions } from "../../agent/instructions.ts";
import { answerSkillCall, prepareRunSkills, type RunSkills } from "../../skills/session.ts";
import { SKILL_SYSTEM_ADDENDUM } from "../../skills/catalog.ts";
import {
  attachActiveSandbox,
  getConversationSandbox,
  hasActiveSandbox,
  hasOverflowWrite,
  markOverflowWritten,
  SandboxLimitError,
} from "../../agent/sandbox-manager.ts";
import type { SandboxHandle } from "../../sandbox/provider.ts";
import { buildToolset, type Toolset } from "../../mcp/registry.ts";
import { decideBash } from "../../permissions/bash/policy.ts";
import type { CommandRule } from "../../permissions/bash/rules.ts";
import { isolationFor, isSensitiveWrite, WHERE_FETCH, WHERE_HOST, type Isolation } from "../../permissions/isolation.ts";
import { checkMaxTokens, permissionCheckPrompt, permissionCheckRequest, type CheckFacts, type CheckJudgement, type CheckOutcome } from "../../permissions/check.ts";
import { chooseReviewer, LEAST_EFFORT } from "../../permissions/reviewer-choice.ts";
import { chatCheckPick, loadReviewerPicks, reviewerTarget, type ReviewerTarget } from "../../permissions/reviewer-target.ts";
import { runCheck, watchCheck, type CheckEnding, type CheckWatch } from "./checkRun.ts";
import {
  historyBudget,
  historyText,
  cutToBytes,
  mayBeInstalled,
  mayHoldSecrets,
  packageScriptLines,
  personRequests,
  priorCalls,
  provenance,
  requestsText,
  SCRIPT_MAX_BYTES,
  SCRIPTS_MAX,
  scriptsRun,
  type PriorCall,
  type ScriptFile,
} from "../../permissions/context.ts";
import { addCommandRules, loadCommandRules } from "../../permissions/store.ts";
import { getBrowserSettings, getInferenceSettings } from "../../settings.ts";
import { renderPage } from "../../browser/render.ts";
import { countShownScreenshots, screenshotMessage, screenshotTurnsOf, SCREENSHOTS_SHOWN_LIMIT, storeScreenshot, type ScreenshotTurn } from "./screenshots.ts";
import { describeGithubPermissionFailure } from "../../github/permissions.ts";
import { AUTO_COMPACT_MIN_MESSAGES, fillDecision, type FillDecision } from "./auto-compact.ts";
import type { StreamProducer } from "../broker.ts";
import { answerLocationCall, type LocationMemo } from "./location.ts";
import { clearRunApproval, clearRunCheck, clearRunQueuePosition, getRun, onRunLimitsChange, onRunModeChange, seedRunLimits, setRunApproval, setRunCheck, setRunQueuePosition, unregisterRun } from "../registry.ts";
import { loadRunLimits } from "../../conversations/run-limits.ts";
import { notifyApproval, notifyHandover, rememberHandover } from "../../notifications/runEvents.ts";
import { acquireRunSlot, RunSlotAbortedError, type RunSlot } from "../../inference/scheduler.ts";
import { recentSwitch } from "../../llama/context-stage-switch.ts";
import { markBackendErrors, shownTurnError, TOOL_FAILED, turnErrorText } from "../error-text.ts";
import {
  ProgressReviewer,
  resolveReviewPrefs,
  reviewTask,
  taskEntries,
  liveChars,
  unattendedReplyChars,
  unattendedRunLimitMs,
  ANSWER_UNWRITTEN_REASON,
  answerOverdue,
  answerThinkingBudget,
  answerThinkingChars,
  answerWritten,
  carriedReply,
  toolLabel,
  gotAsFar,
  keepsThinkingLevel,
  type DigestStep,
  type ReviewDecision,
  type ReviewPrefs,
  type TypedMessage,
  type WritingCall,
  typedText,
} from "./progress-review.ts";
import { recordRunReview } from "./run-reviews.ts";
import { streamForcingTool } from "./forced-tool.ts";
import { repeatedReadNote } from "./repeat-read.ts";
import { newestTodos, TodoStaleness } from "./todo-staleness.ts";
import { clampWaitTimeoutMs, effectiveTimeoutMs, serverDefaultTimeoutMs } from "./timeouts.ts";

// How long an approval waits, and the adaptive window, live in timeouts.ts;
// when a run is reviewed, and what a review does, in progress-review.ts. The
// per-user choices for both come from `loadRunPrefs` below.

/**
 * The next lamport value a run's own messages should take, given the last one
 * it used. `Date.now()` alone collides whenever two of a run's inserts land in
 * the same millisecond — a real occurrence for an iteration whose tool call
 * does no genuine work (todo_write, or a mock scenario step) — and a tied
 * lamport is a coin flip in `loadHistory`'s `ORDER BY lamport, createdAt`,
 * which is a prompt-prefix break the moment it lands the wrong way. Exported
 * for the unit test; `runToolLoop` holds the running `previous` value itself.
 * Only for a run's own inserts: the starters' lamports and packages/sync's LWW
 * compare lamports from different, slower actors and must not take this.
 */
export function monotonicLamport(previous: number, now: number = Date.now()): number {
  return Math.max(now, previous + 1);
}

/**
 * The wire shapes for a tool exchange — built here and nowhere else.
 *
 * The live loop appends these to `chatMessages` as a run proceeds; `loadHistory`
 * rebuilds them from stored blocks on the next turn. If the two ever differ by
 * so much as a key, the next prompt is not a prefix of the last one, the
 * backend re-evaluates from the first tool call it replays, and
 * `reusable_tokens` records 0 for every turn after it — a stable front undone
 * by a serialisation mismatch.
 *
 * They *did* differ, in two ways. The loop sent the model's verbatim
 * `arguments` string and a `name` on the tool message; the replay sent
 * `JSON.stringify` of the parsed args and no `name`.
 *
 * Matching the code was not sufficient on its own: the replayed args come back
 * through Postgres **jsonb, which does not preserve key order** — it re-sorts
 * by key length and bytes — so `{"command":…,"cwd":…}` returns as
 * `{"cwd":…,"command":…}` and re-serialises to different bytes no matter how
 * carefully both call sites are written. Hence `canonicalJson`: order the keys
 * deterministically on both paths and the round-trip stops mattering. The JSON
 * is semantically identical either way, so the model is unaffected.
 */
function canonicalJson(value: unknown): string {
  // undefined can't reach here: object entries are filtered below, and the
  // top-level caller always passes an object.
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function toolCallsForPrompt(calls: { id: string; name: string; args: unknown }[]): ToolCall[] {
  // jsonbSafe for the reason toolResultMessageForPrompt's is: the stored row
  // went through it, so the live request must too.
  return calls.map((c) => ({
    id: jsonbSafe(c.id),
    type: "function" as const,
    function: { name: jsonbSafe(c.name), arguments: canonicalJson(jsonbSafe(c.args ?? {})) },
  }));
}

export function assistantMessageForPrompt(text: string, calls: ToolCall[]): ChatMessage {
  // Trimmed *here*, in the shared builder, rather than by one caller.
  // `loadHistory` reads assistant text through `textOf`, which trims; the live
  // loop passes the raw accumulated deltas, which do not. A model ending its
  // text with "\n" before a tool call — routine — therefore sent
  // `content: "Running it.\n"` during the run and `content: "Running it."` on
  // the next one, breaking the prefix at that message and recording
  // reusable_tokens: 0 for the turn after it. Whitespace-only text was worse:
  // live sent "\n" (truthy) where the replay sent null. jsonbSafe because the
  // stored text went through it: a NUL or half an emoji would differ too.
  const content = jsonbSafe(text.trim());
  // Key order matters as well as content: prompt fingerprints hash each
  // message with JSON.stringify, so two objects that differ only in key order
  // hash differently.
  return { role: "assistant", content: content || null, ...(calls.length ? { tool_calls: calls } : {}) };
}

/**
 * What a tool call that threw reads as, on its card and to the model.
 * `RunSlotAbortedError` is a stop at the call's approval, before it ran. Any
 * other throw after a stop came while the call was running, and it may already
 * have changed the workspace, so it never says the call didn't run.
 */
function toolThrowText(err: unknown, stopped: boolean, label: string): string {
  if (err instanceof RunSlotAbortedError) return STOPPED_BEFORE_RUN;
  if (stopped) {
    // An abort is the stop itself; anything else is worth a line.
    if ((err as Error).name !== "AbortError") console.warn(`${label} after a stop:`, err);
    return STOPPED_WHILE_RUNNING;
  }
  console.error(`${label}:`, err);
  return TOOL_FAILED;
}

/** `reminder` is the block's `todo_reminder`: only the model reads it, so this
 * is the one place it joins the output. */
export function toolResultMessageForPrompt(callId: string, name: string | undefined, output: string, reminder = ""): ChatMessage {
  // The live request and the replay both pass through here, so the prefix
  // stays the same whatever the tool produced.
  return {
    role: "tool",
    tool_call_id: jsonbSafe(callId),
    ...(name === undefined ? {} : { name: jsonbSafe(name) }),
    content: jsonbSafe(output + reminder),
  };
}

/**
 * How long this run waits for a person at a tool approval.
 *
 * The window is `null` when the user has not chosen one, and resolved against
 * the server default at the moment of the wait — not here — so an operator's
 * `APPROVAL_TIMEOUT_MS` read at call time keeps working for tests and
 * deployments alike.
 */
export interface RunWaitPrefs {
  approvalTimeoutMs: number | null;
  adaptive: boolean;
}

/** The `user_prefs` fields a run needs up front, in one read. */
async function loadRunPrefs(
  userId: string,
): Promise<{ allowlist: Set<string>; waits: RunWaitPrefs; review: ReviewPrefs }> {
  try {
    const row = await db.query.userPrefs.findFirst({
      where: eq(userPrefs.userId, userId),
      columns: {
        toolAllowlist: true,
        approvalTimeoutMs: true,
        adaptiveTimeout: true,
        progressReview: true,
        progressCheckMs: true,
        progressCheckSteps: true,
        progressReviewPrompt: true,
      },
    });
    return {
      allowlist: new Set(Array.isArray(row?.toolAllowlist) ? row.toolAllowlist.map(String) : []),
      waits: {
        approvalTimeoutMs: clampWaitTimeoutMs(row?.approvalTimeoutMs),
        adaptive: row?.adaptiveTimeout ?? true,
      },
      review: resolveReviewPrefs(row),
    };
  } catch {
    // Every part fails safe: an empty allowlist, which means every write tool
    // asks rather than none, and the review on at its defaults — a run whose
    // preferences could not be read is not left unwatched on a guess.
    return {
      allowlist: new Set(),
      waits: { approvalTimeoutMs: null, adaptive: true },
      review: resolveReviewPrefs(null),
    };
  }
}

/**
 * The deadline for one wait, as the event announces it and the timer enforces
 * it. Computed once and used for both, so the countdown a person sees cannot
 * disagree with when the run actually gives up.
 */
export interface WaitDeadline {
  ms: number;
  basis: TimeoutBasis;
  expiresAt: number;
}

/** True when `reuse` is an exact measurement: the previous request's whole
 * message list is a prefix of this one, so `tokens` is that request's measured
 * size. Any other figure is a floor or a guess. */
function isStrictExtension(reuse: PromptReuse): reuse is PromptReuse & { tokens: number } {
  return reuse.tokens != null && reuse.tokens > 0 && reuse.previousMessages > 0 && reuse.sharedMessages === reuse.previousMessages;
}

/**
 * The `prompt.stats` a request announces before it goes out. Reads only what
 * the engine has already measured for this request — nothing here may touch
 * the prompt itself.
 */
/**
 * How large a request is about to be. On a strict extension of the previous
 * request the front of the prompt has a measured size, so only what was
 * appended is estimated — far closer than estimating the whole thing from
 * characters. The appended messages carry no tool schemas (those are in the
 * measured prefix). One function for `prompt.stats` and for the run's check
 * that a request fits, so the figure on the wire is the one acted on.
 */
export function promptEstimate(input: { tally: ContextTally; chatMessages: ChatMessage[]; reuse: PromptReuse }): number {
  const { reuse } = input;
  return isStrictExtension(reuse)
    ? reuse.tokens + estimateTallyTokens(tallyChatMessages(input.chatMessages.slice(reuse.previousMessages)))
    : estimateTallyTokens(input.tally);
}

export function promptStatsFor(input: {
  messageId: string;
  model: string;
  tally: ContextTally;
  chatMessages: ChatMessage[];
  reuse: PromptReuse;
  windowTokens: number | null;
  loadingModel: boolean;
  startedAt: number;
}): PromptStats {
  const { reuse } = input;
  const extension = isStrictExtension(reuse);
  const estimate = promptEstimate(input);
  // Unknown reuse is treated as none, so the ETA is an upper bound ("up to
  // about") rather than an optimistic guess.
  const toEvaluate = Math.max(0, estimate - (extension ? reuse.tokens : 0));
  const rate = input.loadingModel ? null : prefillRate(input.model);
  return {
    message_id: input.messageId,
    prompt_tokens_est: estimate,
    est_basis: extension ? "measured_prefix" : "estimate",
    reusable_tokens: reuse.tokens,
    window_tokens: input.windowTokens,
    eta_ms: rate ? Math.round((toEvaluate / rate) * 1000) : null,
    started_at: input.startedAt,
  };
}

/**
 * What one finished model request cost, as the wire carries it. One builder
 * for every place that reports it — the per-request `message.usage`, the
 * deferred `message.end` of a tool-calling message, and the turn's final
 * `message.end` — so the context meter reads the same figure however it
 * arrived, and the same as a reload rebuilds from `usage_records`.
 *
 * `tally` and `result` must describe the same request, which is why this is
 * built per iteration and never carried across one.
 */
export function turnUsageFor(input: {
  result: CompletionResult;
  reuse: PromptReuse;
  tally: ContextTally;
  omittedAttachments: AttachmentRef[];
  meta: Parameters<typeof apportion>[3];
}): TurnUsage {
  const { result } = input;
  return {
    prompt_tokens: result.usage.prompt_tokens,
    completion_tokens: result.usage.completion_tokens,
    total_tokens: result.usage.total_tokens,
    prompt_tps: result.promptTps,
    gen_tps: result.genTps,
    total_ms: result.totalMs,
    ttft_ms: result.ttftMs,
    cached_tokens: result.cachedTokens,
    reusable_tokens: input.reuse.tokens,
    ...turnDraftUsage(result),
    ...(input.omittedAttachments.length ? { omitted_attachments: input.omittedAttachments } : {}),
    context: apportion(input.tally, result.usage.prompt_tokens, result.usage.completion_tokens, input.meta),
  };
}

/** At most one progress re-emit per this many ms. */
export const PROGRESS_EMIT_INTERVAL_MS = 1_000;

/**
 * Re-emits a request's `prompt.stats` with the backend's measured progress
 * merged in — throttled, because every non-delta event forces a stream-log
 * flush and is kept for `STREAM_TTL_SECONDS`, and llama.cpp reports once per
 * decoded batch, which with a small `n_batch` is many times a second. The
 * first report always goes (it is the proof the backend has started), and so
 * does the first to reach 100%, so the bar does not stall short of full —
 * the *first*, latched: a backend that finishes the prompt and then stalls
 * before its first token keeps reporting `processed == total`, and exempting
 * every one of those would remove the bound exactly when a request can run
 * to the hour-long ceiling. Emit-only: nothing here touches the prompt.
 */
export function promptProgressEmitter(
  stats: PromptStats,
  emit: (event: StreamEventKind) => void,
  now: () => number = Date.now,
): (progress: PromptProgress) => void {
  let lastAt: number | null = null;
  let sentComplete = false;
  return (progress) => {
    const t = now();
    const complete = progress.processed_tokens >= progress.total_tokens;
    const forced = complete && !sentComplete;
    if (lastAt !== null && !forced && t - lastAt < PROGRESS_EMIT_INTERVAL_MS) return;
    if (complete) sentComplete = true;
    lastAt = t;
    emit({ kind: "prompt.stats", ...stats, progress });
  };
}

function waitDeadline(chosenMs: number | null, adaptive: boolean, slowestTurnMs: number): WaitDeadline {
  const { ms, basis } = effectiveTimeoutMs({
    baseMs: chosenMs ?? serverDefaultTimeoutMs(),
    adaptive,
    slowestTurnMs,
  });
  return { ms, basis, expiresAt: Date.now() + ms };
}

/**
 * A plain function call rather than a direct `abort.signal.aborted` read:
 * the signal can flip true at any point during the awaits that follow an
 * earlier check in the same iteration, but the type checker doesn't model
 * that, so a direct re-read gets narrowed to a stale "still false" — this
 * indirection is what keeps that narrowing from applying.
 */
function isAborted(controller: AbortController): boolean {
  return controller.signal.aborted;
}

/** Skip cards are `summary`-authored but textless, and must never act as a
 * compaction cutoff — hence a bounded lookback rather than "the newest". */
const SUMMARY_LOOKBACK = 20;

/**
 * The run's system prompt: the surface's base prompt, plus whichever
 * untrusted-content addenda this turn actually needs.
 *
 * Pure and exported so the addenda can be asserted directly — the same reason
 * `stripImagesForCompaction` is extracted in compactRun.ts. Driving a whole
 * run through the mock cannot show what the system prompt contained, and that
 * blind spot is exactly how DOCUMENT_SYSTEM_ADDENDUM came to be defined,
 * documented as the document path's prompt-injection defence, and never once
 * appended to a prompt.
 */
export function assembleSystemPrompt(
  basePrompt: string | null,
  toolAddendum: string | null,
  hasDocuments: boolean,
  /** Whether this run is offered the `subagent` tool. */
  hasSubagents = false,
  /** Whether this run is offered the `skill` tool. */
  hasSkills = false,
): string | null {
  const parts = [
    basePrompt,
    toolAddendum,
    hasDocuments ? DOCUMENT_SYSTEM_ADDENDUM : null,
    hasSubagents ? SUBAGENT_SYSTEM_ADDENDUM : null,
    hasSkills ? SKILL_SYSTEM_ADDENDUM : null,
  ].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  return parts.length ? parts.join("\n\n") : null;
}

/**
 * The shared tool loop behind both surfaces. The starter (startChatRun /
 * startAgentRun) has already created the conversation, persisted the user
 * message, opened the producer, and registered the run; this drives the
 * model ↔ tool round-trips until the model answers without calling a tool.
 */
export async function runToolLoop(ctx: {
  streamId: string;
  convId: string;
  userId: string;
  userMsgId: string;
  /** The user message's lamport, so the run's own inserts are ordered
   * strictly after it — see `lastLamport` below. */
  userLamport?: number;
  model: string;
  mode: PermissionMode;
  /** Surface-appropriate system prompt, or null for none. The engine appends
   * the MCP untrusted-content addendum when MCP tools are offered. A function
   * when building it needs I/O (the agent's project instructions), so that
   * happens inside the run — after `turn.started`, under the run's error
   * handling — rather than in the starter. */
  basePrompt: string | null | (() => Promise<string | null>);
  /** Runs before the history is loaded. The agent uses it to attach a notice
   * to this run's user message when the project's instructions changed, so
   * the live request and every replay read the same stored row. Never fails
   * the run. */
  prepare?: () => Promise<void>;
  /** Which surface started this run — so an automatic compaction opens its
   * stream on the same one, and as the MCP defaults to fall back on should the
   * conversation row be unreadable (its own `kind` wins otherwise). */
  surface: "chat" | "agent";
  /** Whether a read inside a subdirectory brings that directory's own
   * instructions file along. Only an agent run on a project workspace: chat is
   * never given the project's instructions, and in a scratch workspace any such
   * file is one the model wrote, which the framing would present back to it as
   * the project's conventions. Absent means no. */
  nestedInstructions?: boolean;
  /** Set when this run's send created the conversation: its model is moved
   * to `chosenStage` (Context settings), or back to its standard context,
   * before the first request — see stageRun.ts. */
  newConversation?: { chosenStage?: number };
  /** How hard to think, from the send. Absent (an older client, a routine)
   * means `DEFAULT_THINKING_LEVEL`; ignored for a model that takes none. */
  thinkingLevel?: ThinkingLevel;
  /**
   * Offer the `subagent` tool, so this run can hand tasks to child runs
   * (subagentRun.ts). The agent surface and routines set it; plain chat does
   * not. `routine` is whether nobody is watching — which decides whether the
   * model may choose a child's model (subagent-policy.ts).
   */
  subagents?: { routine: boolean };
  /**
   * Set when this run *is* a sub-agent. It changes what a run with no user of
   * its own must not do:
   * - its tools run in `parentConvId`'s sandbox, and its MCP servers follow
   *   that conversation's kind and switches, not its own row's;
   * - it is never offered the sub-agent tool (one level deep) or the plan and
   *   questions tools, and a planning one is not nudged to hand over;
   * - a progress review that finds it anything but progressing has it
   *   answer at once, since its parent is parked waiting on it;
   * - it leaves no request shape and starts no compaction or context
   *   extension after its turn — it is one run long. Filling up inside that
   *   run, it compacts between its own requests like any run, but never
   *   extends: a stage is the whole model's, and moving it is for the
   *   conversation a person is in.
   */
  role?: { kind: "subagent"; parentConvId: string };
  /** A routine's scheduled run: nobody's device is there to answer
   * `get_location`, so it is told so at once (location.ts). A person typing
   * into a routine's conversation is not this. */
  scheduled?: boolean;
  /** The turn this run's file edits are checkpointed under
   * (agent/checkpoints.ts). Absent means this run's own: its workspace's
   * conversation and its user message. A sub-agent is given its parent's, so
   * its edits are undone with the turn that spawned it. */
  checkpointTurn?: CheckpointTurn;
  abort: AbortController;
  producer: StreamProducer;
}): Promise<void> {
  const { streamId, convId, userId, model, mode, abort, producer } = ctx;
  // The mode each tool call is decided in: `mode` until someone switches the
  // run between Manual and Auto (#311, `setRunMode`). `mode` itself stays the
  // one the run was built for — its system prompt, its tools and the planning
  // nudge — since Planning never changes mid-run (`liveModeAfter`).
  const liveMode = (): PermissionMode => getRun(streamId)?.mode ?? mode;
  // What the conversation's owner has turned off, as of now: either can change
  // mid-run, so never held in a local (`setRunLimits`).
  const liveLimits = (): RunLimits => getRun(streamId)?.limits ?? LIMITS_ON;
  // Whose workspace the tools run in, and whose MCP choices apply.
  const workspaceConvId = ctx.role?.parentConvId ?? convId;
  const checkpointTurn: CheckpointTurn = ctx.checkpointTurn ?? { conversationId: workspaceConvId, turnMessageId: ctx.userMsgId };

  // How full the conversation was when the turn ended (fillDecision), decided
  // inside the loop and acted on outside it: a compaction or stage run of its
  // own takes the per-conversation lock this run holds until `finally`
  // releases it, so starting one in place would refuse itself with "already
  // in progress". Read through a call: the type checker takes the value to be
  // the initial one for good, and cannot see the closure that sets it.
  let afterTurn: { decision: FillDecision; canCompact: boolean } = { decision: { action: "none" }, canCompact: false };
  const turnEndedFull = () => afterTurn;

  // Held from just before the first model call until the run ends, and handed
  // back only while waiting on a human — see acquireRunSlot.
  let slot: RunSlot | null = null;
  // Reviews this run's progress every so often (progress-review.ts). Out here
  // so the `finally` can drop a review still running beside it.
  let reviewer: ProgressReviewer | null = null;

  // Two messages persisted less than a millisecond apart both take
  // Date.now() as their lamport, and loadHistory's ORDER BY lamport (then
  // createdAt) breaks the tie arbitrarily rather than by insertion order.
  // Not hypothetical: an iteration whose tool call does no real work (e.g.
  // two todo_write calls back to back, as a mock scenario step can) reliably
  // lands that iteration's tool-result message and the next iteration's
  // assistant message in the same millisecond, and a swap there is a genuine
  // prompt-prefix break on the conversation's very next turn. Scoped to this
  // one run — only the two inserts below share this counter — so it changes
  // nothing about the cross-device LWW ordering packages/sync relies on.
  // Seeded from the user message rather than zero: with a zero seed the
  // first insert was a bare Date.now(), unguarded against the user message
  // that had just been written with one — the same tie, at the one
  // boundary the counter did not cover.
  let lastLamport = ctx.userLamport ?? 0;
  const nextLamport = (): number => {
    lastLamport = monotonicLamport(lastLamport);
    return lastLamport;
  };

  let parentId = ctx.userMsgId;
  // The assistant row a failure would leave saying "streaming" for good, and
  // what it has streamed so far, which the person watched arrive and keeps.
  let streamingMsgId: string | null = null;
  let streamedSoFar = (): ContentBlock[] => [];
  // A run that dies past the model's own failures has only the stream's end
  // to say so, which is a toast for whoever is watching and nothing after a
  // reload: the thread just stops. So it goes in the thread too.
  const recordFailure = async (err: unknown): Promise<void> => {
    const error = shownTurnError(err);
    if (streamingMsgId) {
      await db
        .update(messages)
        .set({ content: jsonbSafe(streamedSoFar()), status: "error", error })
        .where(eq(messages.id, streamingMsgId));
      producer.emit({ kind: "message.end", message_id: streamingMsgId, status: "error", error });
      return;
    }
    // Its steps ended complete and stay that way, so the failure is a reply
    // of its own, the same shape as a turn refused for being full.
    const id = uuid();
    const lamport = nextLamport();
    await db.insert(messages).values({
      id,
      conversationId: convId,
      parentId,
      authorType: "assistant",
      origin: "server",
      model,
      lamport,
      content: [] as ContentBlock[],
      status: "error",
      error,
      createdAt: new Date(),
    });
    producer.emit({ kind: "message.start", message_id: id, author_type: "assistant", parent_id: parentId, lamport, model });
    producer.emit({ kind: "message.end", message_id: id, status: "error", error });
  };
  // A stop that broke something on its way out: the reply it cut short ends
  // cancelled with what it had, as a stop mid-stream leaves it, never as an
  // error, and nothing else is added to the thread.
  const recordStop = async (): Promise<void> => {
    if (!streamingMsgId) return;
    await db
      .update(messages)
      .set({ content: jsonbSafe(streamedSoFar()), status: "cancelled" })
      .where(eq(messages.id, streamingMsgId));
    producer.emit({ kind: "message.end", message_id: streamingMsgId, status: "cancelled" });
  };

  try {
    // One read for all of them: the review settings and the builtin allowlist
    // live in the same `user_prefs` row, and buildToolset would otherwise fetch it
    // again on the next line.
    const { allowlist, waits, review: reviewPrefs } = await loadRunPrefs(userId);
    // A sub-agent is seeded with every limit on already. Re-read after the
    // await: the run may have been stopped meanwhile.
    const startingLimits = await loadRunLimits(convId);
    const limitsHandle = getRun(streamId);
    if (limitsHandle) seedRunLimits(limitsHandle, startingLimits);
    // The sender's command rules (permissions/bash/rules.ts), for the run:
    // "Allow always" adds to this list as well as the table, so the rest of
    // the run stops asking too.
    const commandRules: CommandRule[] = (await loadCommandRules(userId)).map((r) => ({ pattern: r.pattern, action: r.action }));
    // Whether the workspace contains its commands, asked once and only if an
    // auto-mode decision needs it.
    let isolation: Promise<Isolation> | null = null;
    const runIsolation = (): Promise<Isolation> =>
      (isolation ??= isolationFor(workspaceConvId).catch(() => ({ isolated: false, roots: [], where: WHERE_HOST })));
    // How many of the agent's calls in a row the permission check has sent
    // back to it (checkOrAsk): the third asks the person instead. A sub-agent
    // is a run of its own, with its own count.
    const checkRefusals = { consecutive: 0 };
    // Decided once, like the toolset it shapes: which model a child may run
    // on is part of the tool's schema, and so of the prompt's front.
    let subagents: {
      policy: SubagentModelPolicy;
      offered: string[] | null;
      labels: Record<string, string> | null;
      routine: boolean;
    } | null = null;
    if (ctx.subagents && !ctx.role) {
      const policy = await loadSubagentPolicy(userId);
      const routine = ctx.subagents.routine;
      const offer = offersModelChoice(policy, routine)
        ? await offeredSubagentModels({ conversationId: convId, userId, parentModel: model }).catch((err: unknown) => {
            // Unable to say what may be chosen: offer no choice, and children
            // run on this run's model.
            console.warn(`could not read the sub-agent models of ${convId}: ${(err as Error).message}`);
            return null;
          })
        : null;
      subagents = { policy, offered: offer?.models ?? null, labels: offer?.labels ?? null, routine };
    }
    // The conversation's skills, before the toolset: the `skill` tool lists
    // the frozen catalog, and a change since it was frozen — or a "/name" in
    // this run's message — goes onto the user row before the history loads
    // (skills/session.ts).
    const skills = await prepareRunSkills({
      convId,
      userId,
      userMsgId: ctx.userMsgId,
      front: ctx.role ? "" : await historyFront(convId),
      producer,
      signal: abort.signal,
      ...(ctx.role ? { parentConvId: ctx.role.parentConvId } : {}),
    });
    const toolset = await buildToolset(userId, {
      mode,
      conversationId: workspaceConvId,
      surface: ctx.surface,
      allowlist,
      ...(subagents ? { subagents: { models: subagents.offered, labels: subagents.labels } } : {}),
      ...(ctx.role ? { handover: false } : {}),
      ...(skills.listing ? { skills: skills.listing } : {}),
      // Chat (routines run as chats): weather and local news are questions
      // for a conversation, not for a coding run, whose prompt stays as it
      // was. Never a sub-agent, which would ask on its parent's behalf.
      location: ctx.surface === "chat" && !ctx.role,
    });
    // One answer per reply: a second `get_location` call is answered as the
    // first was, without asking the person again.
    const locationMemo: LocationMemo = {};
    const tools = toolset.openAiTools;
    // Fixed for the run, like the toolset: which source each schema came from,
    // so the context breakdown can say what each MCP server costs. Emit-only —
    // nothing here reaches the request.
    const toolSources = tallyToolSources(tools, (name) => toolset.get(name)?.source);
    // History is loaded before the system prompt is assembled, because whether
    // this turn carries a document decides whether the document addendum goes
    // in — the same pairing MCP has, where wrapResult's markers are only
    // meaningful alongside an addendum saying what they mean.
    if (ctx.prepare) {
      await ctx.prepare().catch((err: unknown) => {
        console.warn(`run preparation failed for ${convId}: ${(err as Error).message}`);
      });
    }
    const history = await loadHistory(convId);
    const hasDocuments = history.messages.some(
      (m) => m.role === "user" && countDocumentParts(m.content) > 0,
    );
    const basePrompt = typeof ctx.basePrompt === "function" ? await ctx.basePrompt() : ctx.basePrompt;
    // Offered, not merely enabled: planning mode and a child run are the
    // toolset's to decide, and the addendum explains a marker only a run with
    // the tool can ever be handed.
    const hasSubagents = tools.some((t) => t.function.name === SUBAGENT_TOOL_NAME);
    // Keyed on the tool, which is fixed from the conversation's first run
    // (skills/session.ts), so the system prompt does not move between turns.
    const hasSkills = tools.some((t) => t.function.name === SKILL_TOOL_NAME);
    const systemPrompt = assembleSystemPrompt(basePrompt, toolset.systemPromptAddendum, hasDocuments, hasSubagents, hasSkills);
    // The compaction summary rides in the system message, after the real
    // system prompt and before the replayed turns (`promptFront`) — everything
    // older than it stays in Postgres and on screen but is no longer sent.
    // Replaced when the run compacts in the middle of its work
    // (`compactWithinRun`).
    let summaryText = history.summaryText;
    // Fixed for the run, and what a compaction of this conversation needs to
    // send the same front of the prompt (request-shape.ts).
    // The thinking level as body fields, fixed for the run like the tools: on
    // llama.cpp it is rendered into the system prompt, so a level that moved
    // between two requests of one run would break the cached prefix.
    const thinkingInfo = await modelRunInfo(model).catch(() => null);
    const thinkingLevel = ctx.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
    const thinkingBody = thinkingFields(thinkingInfo?.thinking, thinkingLevel);
    // Not for a sub-agent: nothing ever compacts its conversation, and its
    // entry would only push a conversation someone is still in out of the
    // bounded map.
    if (!ctx.role) recordRequestShape(convId, { model, system: systemPrompt, tools, thinking: thinkingBody });
    // Recorded on the conversation for a run nobody sends: a compaction after
    // a restart has no request shape to copy the level from. Best-effort.
    await db
      .update(conversations)
      .set({ thinkingLevel })
      .where(eq(conversations.id, convId))
      .catch((err: unknown) => { console.warn(`recording the thinking level of ${convId} failed: ${(err as Error).message}`); });
    // Appended to as the run goes; rebuilt only by a compaction inside it.
    let chatMessages: ChatMessage[] = [...promptFront(systemPrompt, summaryText), ...history.messages];
    /** The messages before the replayed history: the one carrying the system prompt and the summary. */
    const frontLength = (): number => promptFrontLength(systemPrompt, summaryText);
    // What the context breakdown reports as replayed, and the attachments this
    // prompt left out — both describe the loaded history until a compaction
    // inside the run replaces it.
    let replayedMessages = history.messages.length;
    let omittedAttachments = history.omittedAttachments;
    // Only user turns ever carry image parts, and the loop below only appends
    // assistant and tool messages — so this holds for every iteration, until a
    // compaction leaves only the summary.
    let hadImages = chatMessages.some((m) => m.role === "user" && countImageParts(m.content) > 0);
    // Screenshots the model already sees in this history; each new one is
    // shown only under SCREENSHOTS_SHOWN_LIMIT (screenshots.ts).
    const screenshotsShown = { count: countShownScreenshots(chatMessages) };

    // Per-message hashes from the previous iteration; safe to reuse because
    // `chatMessages` is only ever appended to below (a compaction resets it).
    let carriedHashes: readonly string[] | undefined;
    // The previous request's measured prompt, and how many messages it held:
    // the next request's size is that plus an estimate of what was appended.
    let lastPrompt: { tokens: number; completion: number; messages: number } | null = null;

    // The stored row this run's next request ends on and has not answered:
    // the person's message until the first reply is written, then any nudge
    // the run writes after a reply. A compaction keeps it after the summary
    // rather than folding it in (compactWithinRun). Unknown without the
    // message's lamport, and a compaction then summarises everything.
    let unanswered: { id: string; lamport: number } | null =
      ctx.userLamport != null ? { id: ctx.userMsgId, lamport: ctx.userLamport } : null;

    // Which backend this run's model lives on, for the queue it joins and the
    // cache it invalidates. A reference that cannot be resolved queues on the
    // built-in backend's queue and fails on its first request with the reason
    // — the starters refuse it before any of this, so reaching here means the
    // provider was deleted mid-run, which is exactly a run that should end.
    const providerId = await resolveModelRef(model)
      .then((r) => r.provider.id)
      .catch(() => DEFAULT_PROVIDER_ID);

    // Everything above is database and bookkeeping work that touches no
    // backend, so it happens before queueing: a run should not hold a slot
    // while it loads its own history.
    //
    // The slot covers the whole run rather than each model call. Rotating
    // between runs per call would keep the queue fair and destroy the prompt
    // cache on every iteration, which is the entire problem — see
    // inference/scheduler.ts.
    //
    // The trade-off, stated plainly: the slot is held across everything
    // *between* the model calls too — every sandboxed `bash` — and is only
    // handed back while a human is asked for approval. At concurrency 1 (LM
    // Studio, llama.cpp without --parallel: the common case) one auto-mode
    // run can therefore hold a shared deployment for the length of its tool
    // work with the backend idle. Yielding around tool execution would not recover that for free:
    // another run admitted in the gap evicts the prefix, and this run then
    // pays a full re-evaluation when it comes back, which is the cost the
    // queue exists to avoid. Fairness beyond FIFO is a follow-up.
    // A new conversation starts at the stage it was started with, standard
    // unless it chose otherwise: YaRN costs every request a little quality, so
    // a model extended for someone's long conversation steps back down for a
    // short one — only as far as other active conversations allow. Before the
    // slot, because the switch takes the backend on its own. Never fails the
    // run: a refusal is said on the card and the run goes on.
    if (ctx.newConversation) {
      try {
        const { stageForNewConversation } = await import("./stageRun.ts");
        await stageForNewConversation({
          userId,
          conversationId: convId,
          model,
          chosen: ctx.newConversation.chosenStage,
          producer,
          signal: abort.signal,
        });
      } catch (err) {
        console.warn(`context stage for new conversation ${convId} skipped: ${(err as Error).message}`);
      }
    }

    slot = await acquireRunSlot({
      signal: abort.signal,
      // The queue figure lives in two places on purpose: the log event reaches
      // a socket following this run, and the registry is what tells a thread
      // list that isn't following it (#282). `onAdmitted` is the only way to
      // learn the wait ended — `onQueued` never says "you're in".
      onQueued: (position) => {
        producer.emit({ kind: "run.queued", position });
        const handle = getRun(streamId);
        if (handle) setRunQueuePosition(handle, position);
      },
      onAdmitted: () => {
        const handle = getRun(streamId);
        if (handle) clearRunQueuePosition(handle);
      },
      // Each backend has its own queue: the prefix cache being protected is
      // one backend's, and a run on a hosted provider with sixteen slots
      // should not wait behind a local run's tool work.
      providerId,
      // A device limits each of its models by that model's own slots.
      model,
    });
    if (!slot) {
      // Stopped while waiting in line. Nothing ran, so there is nothing to
      // record beyond ending the stream the way any cancelled turn ends.
      await producer.end("cancelled");
      return;
    }

    // Working time is wall clock from here, less every wait out of the slot
    // (approvals, sub-agents, the queue back in): what the review counts.
    const workStartedAt = Date.now();
    const heldSlot = slot;
    // Nobody is watching a sub-agent (its parent is parked on it) or a
    // routine: each is reviewed whatever its user's settings say, and held to
    // a ceiling on its working time besides.
    const unattended = ctx.role !== undefined || ctx.subagents?.routine === true;
    // The most one reply of it may write. Not one that a person asked for in a
    // routine's conversation: they are there to press Stop.
    const replyChars = ctx.role !== undefined || ctx.scheduled === true ? unattendedReplyChars() : null;
    // Whether the backend ends a reply's thinking at a budget, as a local
    // runtime does. Read again before every request (`readModel`), because an
    // added llama.cpp says what it is only once it has a model loaded, which
    // this run's first request may be what does. Never taken back: a lookup
    // that fails says nothing about the backend.
    const backend = { capsThinking: thinkingInfo?.nativeRuntime ?? false };
    reviewer = new ProgressReviewer({
      userId,
      prefs: reviewPrefs,
      subagent: ctx.role !== undefined,
      unattended,
      limitMs: unattended ? unattendedRunLimitMs() : null,
      replyChars,
      // The newest thing a person (or, for a sub-agent, its parent) asked,
      // with what it leans on: see reviewTask.
      task: reviewTask(taskEntries(history.messages, history.typed)),
      todos: newestTodos(history.messages),
      // As little thinking as the model allows: a verdict, not a project.
      own: {
        model,
        providerId,
        thinking: thinkingFields(thinkingInfo?.thinking, LEAST_EFFORT),
        get capsThinking() {
          return backend.capsThinking;
        },
      },
      // What its person chose for reviews, if it can be used right now: a
      // device that is offline, or someone else's, leaves the run's own.
      pick: async () => {
        const { progress } = await loadReviewerPicks(userId);
        const choice = chooseReviewer({ runModel: model, mine: progress });
        if (choice.model !== model) {
          if (await isOnOthersDevice(choice.model, userId)) return null;
          await assertModelUsable(choice.model, { userId });
        }
        const target = await reviewerTarget(choice, userId);
        // The run's own backend is known better here than by one more lookup.
        return choice.model === model ? { ...target, capsThinking: target.capsThinking || backend.capsThinking } : target;
      },
      runSignal: abort.signal,
      workedMs: () => Date.now() - workStartedAt - heldSlot.parkedMs(),
      switchedOff: () => liveLimits().progressReviewOff,
      onSwitch: (listener) => {
        const handle = getRun(streamId);
        return handle ? onRunLimitsChange(handle, listener) : () => undefined;
      },
      // Real tokens, so recorded; never mistaken for the turn (`purpose`).
      onUsage: (result, reviewModel) => {
        void db
          .insert(usageRecords)
          .values(usageRecordValues({ userId, conversationId: convId, messageId: null, runId: streamId, model: reviewModel, result, purpose: "progress_review" }))
          .catch((err: unknown) => {
            console.warn(`could not record a progress review's usage: ${(err as Error).message}`);
          });
      },
      streamId,
      // A review follows the newest row the run has written.
      position: () => lastLamport,
      // Its record, which its card is read back from after a reload. Never
      // part of the prompt: see run-reviews.ts.
      onReview: (record) => recordRunReview({ conversationId: convId, runId: streamId, record }),
      emit: (event) => {
        producer.emit(event);
      },
    });
    // Whether the todo list has gone stale — see todo-staleness.ts. Seeded from
    // the replay, so a list written in an earlier turn counts, and seeded again
    // when the run compacts: a list now only in the summary is not reminded about.
    let todoStaleness = TodoStaleness.fromHistory(history.messages, history.reminded);
    // Set once a progress review asks for a final answer: every request from
    // then on goes out with `tool_choice: "none"`, and the loop ends after the
    // next one, or after one more when that wrote nothing (`answerUnwritten`).
    let answerNow = false;
    // Why it was: the reason on the note that ends a run which never answers.
    let answerReason = "";
    // Planning mode ends every turn in a plan or questions (#199). A model that
    // answers in prose anyway is asked once, and that one follow-up request is
    // sent with `tool_choice: "required"`; prose a second time ends the turn.
    let planNudged = false;
    let requireTool = false;
    // Reminded about its stale todo list and still ignoring it: the next
    // request may call only `todo_write` (todo-staleness.ts). Off for good once
    // a backend has refused such a request. An object, so the type checker sees
    // that the callbacks below change it.
    const todoDemand: { due: boolean; possible: boolean } = { due: false, possible: true };
    // A row the server writes into the run as a user turn: a progress note,
    // the planning nudge. Persisted, never only injected into this request:
    // the next request reads it, and so does every replay, and the prefix has
    // to replay byte for byte. Null author: nobody typed it. The one place
    // that invariant is kept.
    const persistServerNote = async (said: string, after: string): Promise<void> => {
      // A note can carry the end of a reply's thinking, cut at a character
      // count: the row and the prompt both get the storable form.
      const text = jsonbSafe(said);
      const id = uuid();
      const lamport = nextLamport();
      await db.insert(messages).values({
        id,
        conversationId: convId,
        parentId: after,
        authorType: "user",
        authorUserId: null,
        origin: "server",
        lamport,
        content: [{ kind: "text", text }] as ContentBlock[],
        status: "complete",
        createdAt: new Date(),
      });
      producer.emit({ kind: "message.start", message_id: id, author_type: "user", parent_id: after, lamport, text, author_user_id: null });
      producer.emit({ kind: "message.end", message_id: id, status: "complete" });
      // Key order matches loadHistory's own `{ role, content }` — see
      // prompt-prefix.test.ts for what a mismatch here costs.
      chatMessages.push({ role: "user", content: text });
      parentId = id;
      unanswered = { id, lamport };
    };
    // A progress review's verdict, or an unattended run's ceiling, written
    // into the run. The caller sets `answerNow` for an "answer", which ends
    // the run after one more request, made without tools (two, when the first
    // comes to nothing: `answerUnwritten`).
    // `carried` is what a reply the decision cut short had got to: that row
    // is cancelled and never replayed, so the note is all the next request
    // has of it (carriedReply).
    const writeProgressNote = async (decision: ReviewDecision, after: string, carried = ""): Promise<void> => {
      await persistServerNote(progressNoteText(decision.action === "answer" ? "answer" : "steer", decision.reason, carried), after);
      // Nothing left to review once it is told to answer: the run ends after it.
      if (decision.action === "answer") {
        reviewer?.toldToAnswer();
        answerReason = decision.reason;
      }
    };
    // ── The answer turn always ends ────────────────────────
    //
    // Nothing reviews a run once it is told to answer, so the answering
    // request is bounded here. A local runtime ends its thinking at
    // `answerThinkingBudget` and has it answer. Behind that, and for every other
    // backend, thinking past `answerThinkingChars()` with not a word written
    // cuts the request (in the loop below), and a reply that ends with no
    // words gets no further either. Then one last request, always, and after
    // that a note that ends the run whatever the model did.
    //
    // The last request asks for less thinking: by a small budget where the
    // backend keeps to one, which leaves the prompt as it was, and otherwise
    // by the least level the model allows (`keepsThinkingLevel`). A level can
    // cost more: with llama.cpp it is rendered into the prompt
    // (`thinkingFields`), and a template that puts it in the system prompt
    // re-reads the whole conversation when it changes.
    const leastThinkingBody = thinkingFields(thinkingInfo?.thinking, "None");
    // Set once the last request has been asked for. In an object: it is set
    // from the closure below, which the type checker cannot see into from
    // the request loop.
    const lastAnswer = { asked: false, keepLevel: false };
    // The work an answering reply left behind, for the closing note: of the two,
    // the one that got further (`gotAsFar`). A last reply held to a small
    // budget leaves a few lines, which must not stand in for all the first one
    // thought.
    let answerCarried = { text: "", thinking: "" };
    /**
     * An answering reply that came to nothing: `reply` cut short, or ended,
     * without a word (`cut` when it was still thinking then). True when the
     * run goes on to its last request; false when it has ended here, and the
     * caller leaves the loop.
     */
    const answerUnwritten = async (reply: { text: string; thinking: string; cut: boolean }, after: string, usage?: TurnUsage): Promise<boolean> => {
      const carried = carriedReply(reply);
      if (gotAsFar(reply, answerCarried)) answerCarried = reply;
      if (isAborted(abort)) {
        await producer.end("cancelled");
        return false;
      }
      if (!lastAnswer.asked) {
        lastAnswer.asked = true;
        const canTurnOff = thinkingInfo?.thinking?.levels.includes("None") ?? false;
        lastAnswer.keepLevel = backend.capsThinking && keepsThinkingLevel({ thinking: reply.thinking, cut: reply.cut, canTurnOff });
        await persistServerNote(progressNoteText("answer", ANSWER_UNWRITTEN_REASON, carried), after);
        return true;
      }
      // Asked to answer and did not: the thread says so, and so does the
      // next turn's prompt. For a sub-agent this note is its report
      // (`finalText` in subagentRun.ts).
      await persistServerNote(progressNoteText("ended", answerReason, carriedReply(answerCarried)), after);
      await db
        .update(conversations)
        .set({ activeLeafId: parentId, updatedAt: new Date() })
        .where(eq(conversations.id, convId));
      // A stop that landed while the note was written still ends it stopped.
      await producer.end(isAborted(abort) ? "cancelled" : "complete", usage ? { usage } : undefined);
      return false;
    };
    // The longest a single model request has taken in this run, send to done.
    // The adaptive wait floor is built on it — see effectiveTimeoutMs.
    let slowestTurnMs = 0;

    if (isAborted(abort)) {
      // Stopped between getting the slot and the first iteration. This used to
      // `break` into the tail below, which ended the stream as an *error*
      // reporting a step limit the run had not come near.
      await producer.end("cancelled");
      return;
    }

    // The model's context stages, for what a full conversation gets. None for
    // a sub-agent: a stage is the whole model's, and moving it is for the
    // conversation a person is in — a child compacts instead.
    const { stagesForFill, planExtension, extendWithinRun } = await import("./stageRun.ts");
    let stages = ctx.role ? null : await stagesForFill(model).catch(() => null);
    // What has already failed in this run is not tried again in it: a switch
    // that would not load, or a summary the model would not write, would only
    // fail again on the next request, a reload or a model call each time.
    let extensionFailed = false;
    let compactionFailed = false;
    // A run that has compacted and still does not fit is not compacted again.
    let compactedThisRun = false;

    // Unbounded: what ends a run that will not stop is its progress review,
    // and every exit from this loop returns or breaks deliberately.
    for (let iteration = 1; ; iteration++) {
      producer.emit({ kind: "iteration", n: iteration });

      const assistantMsgId = uuid();
      // The model's window; whether a load sits inside this request's TTFT (no
      // ETA can account for it, and the request's timing must not become a
      // prefill-rate sample); and whether to ask the backend for prompt
      // progress — see modelRunInfo.
      const readModel = async (): Promise<{ windowTokens: number | null; loadingModel: boolean; reportProgress: boolean; hostModel: boolean }> => {
        try {
          // This model's own provider, never the whole fan-out: searching every
          // provider's list here would put an unreachable one's timeout in front
          // of every tool iteration of a run that has nothing to do with it —
          // while that run holds an inference slot that may be the deployment's
          // only one.
          const info = await modelRunInfo(model);
          if (info?.nativeRuntime) backend.capsThinking = true;
          return {
            windowTokens: info?.windowTokens ?? null,
            loadingModel: !!info && !info.loaded,
            reportProgress: info?.nativeRuntime ?? false,
            hostModel: info?.hostModel ?? false,
          };
        } catch {
          // Best-effort — fall back to the generic "thinking" indicator.
          return { windowTokens: null, loadingModel: false, reportProgress: false, hostModel: false };
        }
      };
      let { windowTokens, loadingModel, reportProgress, hostModel } = await readModel();

      // Snapshot what this iteration is actually sending. `chatMessages` grows
      // as tool calls and results are appended, so it has to be measured here
      // rather than once per run — and `tools` is measured with it, since the
      // schemas ride in `body.tools` and appear nowhere in the message list.
      // The summary is tallied separately (`tallyFrontedPrompt`): it shares the
      // system message, and counted as that message the compacted history
      // would fold silently into the system-prompt row.
      //
      // The fingerprint is of the exact payload about to go out, for the same
      // reason. Hashes from the previous iteration are carried forward:
      // `chatMessages` is append-only within a run (a compaction resets the
      // carry), and re-hashing it whole each time meant re-reading every
      // inlined image data URI on every iteration. See fingerprintPrompt for
      // the guarantee this relies on.
      const measureRequest = () => {
        const tally = tallyFrontedPrompt(chatMessages, tools, systemPrompt, summaryText);
        const fingerprint = fingerprintPrompt(model, chatMessages, tools, carriedHashes);
        return { tally, fingerprint, reuse: measureReuse(convId, fingerprint) };
      };
      let measured = measureRequest();

      // ── Room for this request ─────────────────────────────
      //
      // Before the request, and before this iteration's assistant row: a
      // conversation that would not fit is extended or compacted here, between
      // two requests of the run, so nothing is ever sent that llama.cpp would
      // cut off mid-reply (it stops a reply at exactly the window, and a run
      // then carries on with nine truncated replies in a row — seen on the
      // beta). Before the row, because a summary written after it would sort
      // past it and leave it out of every later replay. A few passes at most:
      // extend, extend again, compact, then send what fits.
      for (let pass = 0; pass < 4; pass++) {
        const estimate =
          lastPrompt && chatMessages.length >= lastPrompt.messages
            ? lastPrompt.tokens + estimateTallyTokens(tallyChatMessages(chatMessages.slice(lastPrompt.messages)))
            : promptEstimate({ tally: measured.tally, chatMessages, reuse: measured.reuse });
        const decision = fillDecision({
          estimatedTokens: estimate,
          windowTokens,
          // A compaction that failed in this run is not tried again in it: as
          // if there were nothing to summarise, the request is then sent if it
          // fits and refused with a reason if it does not.
          messagesSinceSummary: compactionFailed ? 0 : chatMessages.length - frontLength(),
          stages: extensionFailed ? null : stages,
          phase: "mid_run",
          compactedThisRun,
          hostModel,
        });
        if (decision.action === "none") break;

        if (decision.action === "extend") {
          const target = await planExtension({ model, conversationId: convId }).catch(() => null);
          const outcome = target === null
            ? null
            : await extendWithinRun({ slot, streamId, model, conversationId: convId, target, producer, signal: abort.signal });
          if (outcome?.kind === "applied" || outcome?.kind === "unchanged") {
            // A reload: the window is the new stage's, and the backend's cache
            // of this conversation is gone (the next request re-reads it).
            invalidateBackendModels(providerId);
            ({ windowTokens, loadingModel, reportProgress, hostModel } = await readModel());
            stages = await stagesForFill(model).catch(() => null);
          } else {
            extensionFailed = true;
          }
          measured = measureRequest();
          continue;
        }

        if (decision.action === "compact") {
          const { compactWithinRun } = await import("./compactRun.ts");
          const compacted = await compactWithinRun({
            convId,
            userId,
            model,
            producer,
            signal: abort.signal,
            shape: { model, system: systemPrompt, tools, thinking: thinkingBody },
            replay: chatMessages.slice(frontLength()),
            summaryText,
            estimate,
            windowTokens,
            nextLamport,
            parentId,
            unanswered,
          });
          if (compacted.ok) {
            // The run goes on from the summary, exactly as the next run will
            // replay it: system prompt, summary, then the message it has yet
            // to answer — kept as it was — or the persisted nudge. Key order
            // matches loadHistory's own `{ role, content }`.
            summaryText = compacted.summaryText;
            chatMessages = [...promptFront(systemPrompt, summaryText), compacted.continueFrom.message];
            parentId = compacted.continueFrom.id;
            unanswered = { id: compacted.continueFrom.id, lamport: compacted.continueFrom.lamport };
            carriedHashes = undefined;
            lastPrompt = null;
            replayedMessages = 1;
            // The next run replays from the summary, so the count does too.
            screenshotsShown.count = countShownScreenshots(chatMessages);
            omittedAttachments = [];
            hadImages = false;
            compactedThisRun = true;
            todoStaleness = TodoStaleness.fromHistory(chatMessages);
            // The list went with the rest: nothing to be made to update.
            todoDemand.due = false;
          } else if (compacted.stopped) {
            await producer.end("cancelled");
            return;
          } else {
            compactionFailed = true;
          }
          measured = measureRequest();
          continue;
        }

        // Full, and nothing more can make room: said, rather than sent to be
        // cut off. Recorded on a reply of its own so it reloads as it read.
        const refusedLamport = nextLamport();
        await db.insert(messages).values({
          id: assistantMsgId,
          conversationId: convId,
          parentId,
          authorType: "assistant",
          origin: "server",
          model,
          lamport: refusedLamport,
          content: [] as ContentBlock[],
          status: "error",
          error: decision.reason,
          // What lets the reply offer "Edit message" after a reload too.
          errorCode: "context_cannot_fit",
          createdAt: new Date(),
        });
        producer.emit({
          kind: "message.start",
          message_id: assistantMsgId,
          author_type: "assistant",
          parent_id: parentId,
          lamport: refusedLamport,
          model,
        });
        producer.emit({
          kind: "message.end",
          message_id: assistantMsgId,
          status: "error",
          error: decision.reason,
          error_code: "context_cannot_fit",
        });
        await producer.end("error", { error: decision.reason, errorCode: "context_cannot_fit" });
        return;
      }
      const { tally, fingerprint, reuse } = measured;
      carriedHashes = fingerprint.messageHashes;

      const assistantLamport = nextLamport();
      unanswered = null;
      await db.insert(messages).values({
        id: assistantMsgId,
        conversationId: convId,
        parentId,
        authorType: "assistant",
        origin: "server",
        model,
        lamport: assistantLamport,
        content: [] as ContentBlock[],
        status: "streaming",
        createdAt: new Date(),
      });
      streamingMsgId = assistantMsgId;
      producer.emit({
        kind: "message.start",
        message_id: assistantMsgId,
        author_type: "assistant",
        parent_id: parentId,
        lamport: assistantLamport,
        model,
        // What the reply's live counter times from: each iteration is its own
        // message, and the run's start is the whole turn's age.
        started_at: Date.now(),
      });
      if (loadingModel) {
        // Say why when the reload is another conversation's stage switch:
        // otherwise a reply that starts with a long reload is a mystery.
        const switched = recentSwitch(model, convId);
        producer.emit(
          switched
            ? { kind: "model.loading", message_id: assistantMsgId, reason: "context_stage", to_tokens: switched.toTokens }
            : { kind: "model.loading", message_id: assistantMsgId },
        );
      }

      let text = "";
      let thinking = "";
      // The calls being written, by index, for the review and the thread: a
      // call is run and announced only once it is whole.
      const callsSoFar = new Map<number, WritingCall>();
      let writingSaidAt = 0;
      const writingCalls = (): WritingCall[] => [...callsSoFar.values()];
      let toolCalls: ToolCall[] = [];
      const streamedBlocks = (): ContentBlock[] => {
        const out: ContentBlock[] = [];
        if (thinking) out.push({ kind: "thinking", text: thinking });
        if (text) out.push({ kind: "text", text });
        return out;
      };
      streamedSoFar = streamedBlocks;
      let doneResult: CompletionResult | null = null;

      const breakdownMeta = {
        historyMessages: replayedMessages,
        windowTokens,
        toolSources,
      };

      // Timed around the request alone. Not the iteration: that also holds
      // tool execution and approval waits, and an approval nobody answered
      // for an hour must not stretch every later wait to two.
      const requestStartedAt = Date.now();
      const stats = promptStatsFor({
        messageId: assistantMsgId,
        model,
        tally,
        chatMessages,
        reuse,
        windowTokens,
        loadingModel,
        startedAt: requestStartedAt,
      });
      producer.emit({ kind: "prompt.stats", ...stats });
      const emitProgress = promptProgressEmitter(stats, (e) => {
        producer.emit(e);
      });
      // The nudge's "required" is for this one request. Cleared as it goes
      // out: a nudged request that calls a read tool instead of handing over
      // would otherwise force a tool on every request after it, so the model
      // could never answer in words again and would work on, holding the
      // slot, until it planned or a progress review stopped it.
      const forceTool = requireTool;
      requireTool = false;
      const forceTodo = todoDemand.due && !answerNow && !forceTool;
      todoDemand.due = false;
      let restoreStartedAt: number | null = null;
      // A review beside the run that wants it to change course ends this
      // request rather than waiting out a generation that can run for many
      // minutes — the run that prompted the review wrote 90K characters of
      // thinking a step. Only the request: a stop is still `abort`.
      const interrupt = new AbortController();
      reviewer.interrupt = () => {
        interrupt.abort();
      };
      // A decision that landed since the last step boundary acts now.
      if (reviewer.hasDecision()) interrupt.abort();
      // An answering request that has only thought, past its budget, is cut
      // the same way: see `answerUnwritten`.
      const answerBudget = answerThinkingChars();
      let answerCut = false;
      let finished = false;
      // The review's time cadence, and an unattended run's ceiling, do not
      // wait for this reply to end: it may take an hour, or never end.
      const stopWatching = reviewer.watchRequest(() => ({ text, thinking, calls: writingCalls(), startedAt: requestStartedAt }));
      try {
        // markBackendErrors is what separates the backend's words from ours:
        // only what the stream itself throws is stored as the reason, since
        // that text is re-served to everyone who can read the thread.
        const request: StreamOptions = {
          tools,
          signal: AbortSignal.any([abort.signal, interrupt.signal]),
          // Tools stay in the request even when they may not be called —
          // see StreamOptions.toolChoice for why dropping them would cost a
          // full prompt re-evaluation on exactly the wrong request.
          ...(answerNow
            ? { toolChoice: "none" as const }
            : forceTool
              ? { toolChoice: "required" as const }
              : {}),
          thinking: lastAnswer.asked && !lastAnswer.keepLevel ? leastThinkingBody : thinkingBody,
          ...(answerNow && backend.capsThinking ? { thinkingBudget: answerThinkingBudget(lastAnswer.asked) } : {}),
          reportProgress,
          reportToolArgs: true,
          conversationId: convId,
          // Whose run this is: a device's model is re-checked per request.
          userId,
        };
        for await (const event of markBackendErrors(
          forceTodo
            ? streamForcingTool(model, chatMessages, request, "todo_write", (reason) => {
                todoDemand.possible = false;
                console.warn(`${model} would not be made to update its todo list in ${convId}: ${reason}`);
              })
            : streamCompletion(model, chatMessages, request),
        )) {
          if (event.type === "cache") {
            restoreStartedAt ??= Date.now();
            producer.emit({
              kind: "prompt.cache",
              message_id: assistantMsgId,
              step: event.cache.step,
              tokens: event.cache.tokens,
              bytes_total: event.cache.bytesTotal,
              bytes_done: event.cache.bytesDone,
              estimated: event.cache.estimated,
              started_at: restoreStartedAt,
            });
          } else if (event.type === "delta") {
            text += event.content;
            producer.emit({ kind: "text.delta", message_id: assistantMsgId, text: event.content });
          } else if (event.type === "thinking") {
            thinking += event.content;
            producer.emit({ kind: "thinking.delta", message_id: assistantMsgId, text: event.content });
            if (answerNow && !answerCut && answerOverdue({ text, thinking }, answerBudget)) {
              answerCut = true;
              interrupt.abort();
            }
          } else if (event.type === "tool_args") {
            const call = callsSoFar.get(event.index) ?? { tool: "", text: "" };
            call.tool = toolLabel(event.tool);
            call.text += event.content;
            callsSoFar.set(event.index, call);
            // Once a second, from a second in: most calls are whole by then.
            const now = Date.now();
            if (writingSaidAt === 0) writingSaidAt = now;
            else if (now - writingSaidAt >= 1_000) {
              writingSaidAt = now;
              producer.emit({ kind: "tool.writing", message_id: assistantMsgId, tool: call.tool, chars: call.text.length });
            }
          } else if (event.type === "progress") {
            emitProgress(event.progress);
          } else {
            finished = true;
            toolCalls = event.result.toolCalls;
            doneResult = event.result;
            recordPrompt(convId, fingerprint, event.result.usage.prompt_tokens);
            if (event.result.usage.prompt_tokens > 0) {
              lastPrompt = {
                tokens: event.result.usage.prompt_tokens,
                completion: event.result.usage.completion_tokens,
                messages: chatMessages.length,
              };
            }
            slowestTurnMs = Math.max(slowestTurnMs, Date.now() - requestStartedAt);
            recordPrefill(model, {
              promptTps: event.result.promptTps,
              promptTokens: event.result.usage.prompt_tokens,
              exactReusableTokens: isStrictExtension(reuse) ? reuse.tokens : null,
              ttftMs: event.result.ttftMs,
              loadedModel: loadingModel,
            });
          }
          // Nothing watches an answer turn, and nobody is there to stop an
          // unattended one that goes round in its answer: it ends with what it
          // has written by then. With nothing but calls written, that is no
          // answer, and goes the way of any other (`answerUnwritten`).
          if (answerNow && replyChars !== null && !finished && liveChars({ text, thinking, calls: writingCalls(), startedAt: requestStartedAt }) >= replyChars) {
            // Said in the reply itself, for whoever reads it: the thread, and
            // the parent of a sub-agent. Only in an answer: the note is words,
            // and would pass calls written out as text for one.
            if (answerWritten(text)) {
              text += REPLY_CUT_NOTE;
              producer.emit({ kind: "text.delta", message_id: assistantMsgId, text: REPLY_CUT_NOTE });
            }
            break;
          }
        }
      } catch (err) {
        reviewer.interrupt = null;
        stopWatching();
        // Ended by a progress review (or an unattended run's ceiling), not by
        // anyone pressing Stop: what was streamed stays on screen as a cut-off
        // reply (a cancelled row, which no replay sends), the note follows it,
        // and the run goes on.
        // Or by the answer turn's own budget, which no review is behind.
        const overdue = answerCut && !abort.signal.aborted;
        const decision = !overdue && interrupt.signal.aborted && !abort.signal.aborted ? reviewer.takeReady() : null;
        if (decision || overdue) {
          const written = streamedBlocks();
          await db
            .update(messages)
            .set({ content: jsonbSafe(written), status: "cancelled" })
            .where(eq(messages.id, assistantMsgId));
          // A reply cut before its first token (a slow prompt evaluation is
          // the usual case) has nothing to show: clients drop it.
          producer.emit({
            kind: "message.end",
            message_id: assistantMsgId,
            status: "cancelled",
            ...(written.length === 0 ? { discard: true as const } : {}),
          });
          streamingMsgId = null;
          if (!decision) {
            if (await answerUnwritten({ text, thinking, cut: true }, assistantMsgId)) continue;
            break;
          }
          await writeProgressNote(decision, assistantMsgId, carriedReply({ text, thinking, calls: writingCalls() }));
          answerNow = decision.action === "answer";
          continue;
        }
        const isAbort = (err as Error).name === "AbortError" || abort.signal.aborted;
        const status = isAbort ? "cancelled" : "error";
        // A text-only model choking on image parts is a user-fixable
        // situation, not an outage — say so instead of relaying the backend's
        // phrasing, which is different for every runtime.
        const raw = (err as Error).message;
        const backendText = hadImages ? (visionErrorMessage(raw) ?? raw) : raw;
        const blocks = streamedBlocks();
        // Stored as well as emitted: the event reaches only the clients
        // watching right now, and a reload used to show a bare empty reply.
        // A cancel stores nothing — a user stop is not an error.
        const eventError = isAbort ? undefined : turnErrorText(err, `turn failed in ${convId}`, backendText);
        // A reason the client acts on rather than only shows: no room behind
        // pinned models (a modal, llama/room.ts), or a backend refusing the
        // request as longer than its context ("Edit message", #166).
        const code = (err as { code?: unknown }).code;
        const errorCode = !isAbort && isStreamErrorCode(code) ? code : undefined;
        await db
          .update(messages)
          .set({ content: jsonbSafe(blocks), status, error: eventError ?? null, errorCode: errorCode ?? null })
          .where(eq(messages.id, assistantMsgId))
          .catch(() => undefined);
        producer.emit({
          kind: "message.end",
          message_id: assistantMsgId,
          status,
          error: eventError,
          ...(errorCode ? { error_code: errorCode } : {}),
        });
        await producer.end(status, { error: eventError, errorCode }).catch(() => undefined);
        return;
      }

      reviewer.interrupt = null;
      stopWatching();

      // A window read before a JIT load is the model's max, not what the
      // backend allocated. Re-read it as soon as the request that caused the
      // load is done — not at the end of the turn — since every usage figure
      // from here on reports against it, and later iterations would otherwise
      // keep reading the cached pre-load answer. Per request, not latched once
      // per turn, on purpose: a backend that unloads on an idle TTL can load
      // again after a long approval wait, and that load allocates the window
      // anew — so each one re-invalidates, at the cost of refetching this
      // provider's model list once per load.
      if (loadingModel && doneResult) {
        // Only this model's provider: a load on one backend says nothing
        // about another's catalogue, and dropping a hosted provider's
        // several-hundred-entry list would cost a round trip to rebuild it.
        invalidateBackendModels(providerId);
        breakdownMeta.windowTokens = (await resolveWindow(model).catch(() => null)) ?? breakdownMeta.windowTokens;
      }

      // Built once per request, before any tool runs: the context meter reads
      // the newest message that has usage, and a tool-calling message's
      // `message.end` waits on its tools — an approval nobody has answered
      // yet, a long `bash` — so emitting only there left the meter blank for
      // the whole turn (#193). Emitted before the usage row is written for the
      // same reason: a slow insert should not hold back what we already know.
      let iterationUsage: TurnUsage | undefined;
      if (doneResult) {
        iterationUsage = turnUsageFor({
          result: doneResult,
          reuse,
          tally,
          omittedAttachments,
          meta: breakdownMeta,
        });
        producer.emit({ kind: "message.usage", message_id: assistantMsgId, usage: iterationUsage });
        // Never allowed to fail the turn: a reply the model finished is not
        // undone because its usage row could not be written, and a database
        // error is not a reason the model failed.
        await recordUsage({
          runId: streamId,
          userId,
          convId,
          messageId: assistantMsgId,
          model,
          result: doneResult,
          reuse,
          context: iterationUsage.context,
        }).catch((err: unknown) => {
          console.error(`recording usage failed for ${convId}:`, err);
        });
      }

      // Persist the assistant turn as ordered blocks: thinking, prose, calls.
      const blocks = streamedBlocks();
      streamedSoFar = () => blocks;
      for (const call of toolCalls) {
        blocks.push({
          kind: "tool_call",
          call_id: call.id,
          tool: call.function.name,
          args: safeParseArgs(call.function.arguments),
        });
        producer.emit({
          kind: "tool.call",
          message_id: assistantMsgId,
          call_id: call.id,
          tool: call.function.name,
          args: safeParseArgs(call.function.arguments),
        });
      }
      await db
        .update(messages)
        .set({ content: blocks.length ? jsonbSafe(blocks) : [{ kind: "text", text: "" }], status: "complete" })
        .where(eq(messages.id, assistantMsgId));
      // From here a failure is a reply to this one, not beside it.
      streamingMsgId = null;
      parentId = assistantMsgId;

      /**
       * Ends the turn as a success, from whichever branch got there.
       *
       * One closure rather than two copies because the two callers must stay
       * identical in everything a client or the compaction policy can see:
       * the usage on `message.end`, how full the measured prompt left the
       * conversation, and `producer.end` carrying that usage. The "answer now"
       * fallback used to end with `producer.end("complete")` and a bare
       * `return` — a successful turn that reported no token counts, dropped
       * the omitted-attachments notice, and skipped the compaction check
       * entirely, so a turn over the threshold left the *next* one to
       * assemble an over-size prompt with nothing having intervened.
       *
       * Callers `break` afterwards, never `return`: the auto-compaction trigger
       * sits past the `finally`, and only a `break` reaches it.
       */
      const endTurnComplete = async (leafId: string, messageEnded = false): Promise<void> => {
        await db
          .update(conversations)
          .set({ activeLeafId: leafId, updatedAt: new Date() })
          .where(eq(conversations.id, convId));
        const usage = iterationUsage;
        // Checked here as well as before each request: this is the one point
        // where the *measured* size of the whole turn and the window it was
        // assembled against are both in hand, and acting now — once the run's
        // lock is free — leaves the next turn a conversation that fits.
        const sinceSummary = chatMessages.length - frontLength();
        afterTurn = {
          decision: fillDecision({
            estimatedTokens: doneResult ? doneResult.usage.prompt_tokens + doneResult.usage.completion_tokens : null,
            windowTokens: breakdownMeta.windowTokens ?? null,
            messagesSinceSummary: sinceSummary,
            stages,
            phase: "after_turn",
            hostModel,
          }),
          canCompact: sinceSummary >= AUTO_COMPACT_MIN_MESSAGES,
        };
        // A turn ended by a handed-over plan has already sent this: its tools
        // ran first, and message.end follows their results.
        if (!messageEnded) {
          producer.emit({ kind: "message.end", message_id: assistantMsgId, status: "complete", usage });
        }
        await producer.end("complete", { usage });
      };

      if (toolCalls.length === 0) {
        // A planning turn that answered in prose is asked, once, to finish
        // with a plan or questions (#199). Never after "answer now" — that is
        // the user asking for exactly this prose.
        // Nor for a sub-agent, which has nobody to plan for: its prose *is*
        // its report.
        if (mode === "planning" && !answerNow && !planNudged && !ctx.role) {
          planNudged = true;
          requireTool = true;
          producer.emit({ kind: "message.end", message_id: assistantMsgId, status: "complete", usage: iterationUsage });
          // The prose goes into the live prompt exactly as the replay will
          // put it back — including skipping an empty one, which loadHistory
          // does — or the next turn's prefix breaks at this message.
          if (text.trim()) chatMessages.push(assistantMessageForPrompt(text, []));
          await persistServerNote(PLAN_REQUIRED_NUDGE, assistantMsgId);
          continue;
        }
        // Told to answer, and the reply ended without a word of one: asked
        // once more, or ended on a note saying so (`answerUnwritten`). Its
        // row holds no text, so no replay sends it and nothing joins the
        // prompt here either.
        // A reply that is only a tool call written out as text is no answer
        // either (`onlyToolCallMarkup`). That one does hold text, which a
        // replay would send and this prompt does not: its row ends cancelled,
        // as a reply cut short does. It stays in the thread as what was
        // written, never as the run's answer, and the note carries it on.
        if (answerNow && !answerWritten(text)) {
          const spelledOut = text.trim() !== "";
          if (spelledOut) await db.update(messages).set({ status: "cancelled" }).where(eq(messages.id, assistantMsgId));
          producer.emit({ kind: "message.end", message_id: assistantMsgId, status: spelledOut ? "cancelled" : "complete", usage: iterationUsage });
          // Stopped by the backend's own length limit before a word: it did
          // not stop thinking by itself.
          const cut = doneResult?.finishReason === "length" && !spelledOut;
          if (await answerUnwritten({ text, thinking, cut }, assistantMsgId, iterationUsage)) continue;
          break;
        }
        await endTurnComplete(assistantMsgId);
        break;
      }

      // toolCalls.length > 0: message.end is deferred — the run continues
      // (tool results still need to land on this message before it's done).
      // Normalised through the same builder the replay uses — see
      // toolCallsForPrompt for what drifting apart costs.
      const promptCalls = toolCallsForPrompt(
        toolCalls.map((c) => ({ id: c.id, name: c.function.name, args: safeParseArgs(c.function.arguments) })),
      );
      chatMessages.push(assistantMessageForPrompt(text, promptCalls));

      if (answerNow) {
        // The request went out with `tool_choice: "none"` and the backend
        // called a tool anyway. Running it would ignore what the user actually
        // asked for, but simply dropping the calls is not an option either: an
        // assistant `tool_call` with no partner is the orphan `loadHistory` has
        // to strip and most backends reject. So each one is answered, and the
        // turn ends with whatever text the model did produce.
        const refusedBlocks: ContentBlock[] = [];
        for (const call of toolCalls) {
          producer.emit({
            kind: "tool.result",
            message_id: assistantMsgId,
            call_id: call.id,
            tool: call.function.name,
            output: ANSWER_NOW_NOT_RUN,
            ok: false,
          });
          refusedBlocks.push({ kind: "tool_result", call_id: call.id, output: ANSWER_NOW_NOT_RUN, ok: false });
        }
        const refusedMsgId = uuid();
        await db.insert(messages).values({
          id: refusedMsgId,
          conversationId: convId,
          parentId: assistantMsgId,
          authorType: "tool",
          origin: "server",
          lamport: nextLamport(),
          content: refusedBlocks,
          status: "complete",
          createdAt: new Date(),
        });
        // A successful turn, ended exactly like every other one — with its
        // usage, and through `break` so the compaction check still runs.
        await endTurnComplete(refusedMsgId);
        break;
      }

      // ── Run each requested tool ───────────────────────────
      const resultBlocks: ContentBlock[] = [];
      // Screenshots the model is shown, sent after every result of this
      // iteration (screenshots.ts says why after, not between).
      const screenshotTurns: ScreenshotTurn[] = [];
      // Set once a plan or questions have been handed over in this message —
      // see the end of the turn below.
      let handedOver = false;
      // The outcomes of this message's sub-agent calls, by call index. Filled
      // in one go at the first of them — see `runSubagentGroup`.
      let subagentOutcomes: Map<number, SubagentOutcome> | null = null;
      // The calls whose tool began, for the review: a denied command, or a
      // sub-agent over the limit, has done nothing.
      const startedCalls = new Set<string>();
      // Handed to the first built-in tool that runs, once (runOneToolCall).
      let todoReminderDue = todoStaleness.due(toolCalls.map((c) => c.function.name));
      const takeTodoReminder = (): string | null => {
        if (!todoReminderDue) return null;
        todoReminderDue = false;
        todoDemand.due = todoDemand.possible && todoStaleness.unheeded() && toolset.get("todo_write") !== undefined;
        return todoStaleness.remind(todoDemand.due);
      };
      const toolsStartedAt = Date.now();
      const parkedBefore = heldSlot.parkedMs();
      for (const [callIndex, call] of toolCalls.entries()) {
        // A sub-agent call whose child has already run is recorded with what
        // the child did, ahead of the two skips below: it ran (with the rest
        // of its group, at the first such call), so "not run" would be false —
        // and a stop pressed while the group was running must not throw away
        // the report of a child that had finished.
        const ranAlready = subagentOutcomes?.get(callIndex);
        if (ranAlready) {
          producer.emit({
            kind: "tool.result",
            message_id: assistantMsgId,
            call_id: call.id,
            tool: call.function.name,
            output: ranAlready.output,
            ok: ranAlready.ok,
          });
          resultBlocks.push({ kind: "tool_result", call_id: call.id, output: ranAlready.output, ok: ranAlready.ok });
          chatMessages.push(toolResultMessageForPrompt(call.id, call.function.name, ranAlready.output));
          continue;
        }
        // Nothing runs after a plan or questions in the same message. The turn
        // ends on them, so the user is looking at them; a write queued behind it would
        // otherwise put an approval in front of them for work nobody has
        // agreed to. Recorded rather than dropped — every tool_call needs its
        // tool_result partner, or the next replay carries an orphan.
        if (handedOver) {
          producer.emit({
            kind: "tool.result",
            message_id: assistantMsgId,
            call_id: call.id,
            tool: call.function.name,
            output: HANDOVER_ALREADY_SUBMITTED,
            ok: false,
          });
          resultBlocks.push({ kind: "tool_result", call_id: call.id, output: HANDOVER_ALREADY_SUBMITTED, ok: false });
          chatMessages.push(toolResultMessageForPrompt(call.id, call.function.name, HANDOVER_ALREADY_SUBMITTED));
          continue;
        }
        // Checked per call, not just per iteration. A model routinely emits
        // several calls in one message — five was an ordinary turn in the
        // session that prompted #113 — and they run in series, `bash` capped
        // at 60s each. Without this, Stop pressed on the first of them still
        // ran the other four: 6m39s of a button that visibly does nothing.
        //
        // Still emitted and persisted rather than dropped: every tool_call
        // needs its tool_result partner, or the next turn's replay carries an
        // orphan that most backends reject outright.
        if (isAborted(abort)) {
          const output = "Stopped by the user before this tool call ran.";
          producer.emit({
            kind: "tool.result",
            message_id: assistantMsgId,
            call_id: call.id,
            tool: call.function.name,
            output,
            ok: false,
          });
          resultBlocks.push({ kind: "tool_result", call_id: call.id, output, ok: false });
          chatMessages.push(toolResultMessageForPrompt(call.id, call.function.name, output));
          continue;
        }
        // ── Sub-agents ───────────────────────────────────────
        //
        // Every sub-agent call in this message starts here, together, at the
        // first of them; the later ones are recorded from `ranAlready` above
        // when the loop reaches them, so results stay in call order — the
        // order the replay reproduces. Only when the tool was offered: a
        // sub-agent (or a chat run) that names it anyway falls through to the
        // unknown-tool answer below.
        if (subagents && call.function.name === SUBAGENT_TOOL_NAME && toolset.get(SUBAGENT_TOOL_NAME)) {
          // Never throws: every call gets the result its tool_call needs.
          subagentOutcomes = await runSubagentGroup({
            calls: [...toolCalls.entries()]
              .filter(([, c]) => c.function.name === SUBAGENT_TOOL_NAME)
              .map(([index, c]) => ({ index, call: c })),
            subagents,
            parentModel: model,
            slot,
            parent: {
              convId,
              streamId,
              userId,
              mode: liveMode(),
              surface: ctx.surface,
              assistantMsgId,
              producer,
              signal: abort.signal,
              thinkingLevel: ctx.thinkingLevel,
              checkpointTurn,
              ...(ctx.scheduled === true ? { scheduled: true } : {}),
            },
          });
          const mine = subagentOutcomes.get(callIndex) ?? { output: SUBAGENT_NOT_RUN, ok: false };
          // A child's report is a model's words: cleaned before the event, so
          // the live card reads as the reload will.
          const output = jsonbSafe(mine.output);
          producer.emit({
            kind: "tool.result",
            message_id: assistantMsgId,
            call_id: call.id,
            tool: call.function.name,
            output,
            ok: mine.ok,
          });
          resultBlocks.push({ kind: "tool_result", call_id: call.id, output, ok: mine.ok });
          chatMessages.push(toolResultMessageForPrompt(call.id, call.function.name, output));
          continue;
        }
        let outcome: Awaited<ReturnType<typeof runOneToolCall>>;
        try {
          outcome = await runOneToolCall(
            {
              streamId,
              convId,
              workspaceConvId,
              userId,
              mode: liveMode,
              toolset,
              producer,
              assistantMsgId,
              slot,
              signal: abort.signal,
              // Getters, not values: each wait in a batch gets a deadline
              // measured from its own start. An approval waits for a person
              // as long as they take unless nobody is there to answer: a
              // routine's scheduled run (and its sub-agents) gives up at the
              // window, and the model is told it was not approved.
              approvalDeadline: () =>
                ctx.scheduled === true ? waitDeadline(waits.approvalTimeoutMs, waits.adaptive, slowestTurnMs) : null,
              locationDeadline: () => waitDeadline(waits.approvalTimeoutMs, waits.adaptive, slowestTurnMs),
              // What this request carried plus the results of this batch so
              // far — what decides whether a subdirectory's instructions
              // file is already in front of the model.
              messages: chatMessages,
              windowTokens,
              nestedInstructions: ctx.nestedInstructions ?? false,
              checkpointTurn,
              skills,
              takeTodoReminder,
              screenshotsShown,
              commandRules,
              location: { scheduled: ctx.scheduled === true, memo: locationMemo },
              isolation: runIsolation,
              check: { model, refusals: checkRefusals },
              onStart: () => startedCalls.add(call.id),
            },
            call,
          );
        } catch (err) {
          // A call that throws is a failed call, never a failed run: the card
          // says so, the calls after it still run, and the model answers
          // without this one. `executeTool` already turns a tool's own errors
          // into a result, so what lands here is our server's own fault, and
          // its message stays in the log (it can carry SQL).
          //
          // The other way here is a stop at this call's approval prompt: the
          // approval handed the inference slot back, and re-entering the queue
          // for an aborted run throws. Nothing ran for *this* call, so it is
          // recorded exactly like a skipped one — which is what keeps the
          // calls before it, which did run and did write, in the transcript
          // and the prompt. The per-call check above skips the rest; the abort
          // branch after the insert ends the turn.
          const output = toolThrowText(err, isAborted(abort), `${call.function.name} failed in ${convId}`);
          producer.emit({
            kind: "tool.result",
            message_id: assistantMsgId,
            call_id: call.id,
            tool: call.function.name,
            output,
            ok: false,
          });
          resultBlocks.push({ kind: "tool_result", call_id: call.id, output, ok: false });
          chatMessages.push(toolResultMessageForPrompt(call.id, call.function.name, output));
          continue;
        }
        // Persisted alongside the output, not just emitted: the live event is
        // gone the moment the stream ends, and without this the transcript
        // could not tell a failed call from a successful one after a reload.
        resultBlocks.push({
          kind: "tool_result",
          call_id: call.id,
          output: outcome.output,
          ok: outcome.ok,
          ...(outcome.diff ? { diff: outcome.diff } : {}),
          ...(outcome.permission ? { permission: outcome.permission } : {}),
          ...(outcome.images ? { images: outcome.images } : {}),
          ...(outcome.images && outcome.imagesSentToModel ? { images_sent_to_model: true } : {}),
          ...(outcome.browser ? { browser: true } : {}),
          ...(outcome.notice ? { notice: outcome.notice } : {}),
          ...(outcome.todo_reminder ? { todo_reminder: outcome.todo_reminder } : {}),
          ...(outcome.device ? { device: outcome.device } : {}),
        });
        chatMessages.push(toolResultMessageForPrompt(call.id, call.function.name, outcome.output, outcome.todo_reminder));
        if (outcome.images && outcome.imagesSentToModel) screenshotTurns.push({ callId: call.id, images: outcome.images });
        if (HANDOVER_TOOL_NAMES.has(call.function.name) && outcome.ok) handedOver = true;
        if (call.function.name === "todo_write" && outcome.ok) {
          const written = parseTodoList(safeParseArgs(call.function.arguments));
          if (written) todoStaleness.wrote(written);
        }
      }
      if (screenshotTurns.length > 0) {
        chatMessages.push(await screenshotMessage(screenshotTurns));
        hadImages = true;
      }
      todoStaleness.endIteration();
      producer.emit({ kind: "message.end", message_id: assistantMsgId, status: "complete", usage: iterationUsage });

      const toolMsgId = uuid();
      await db.insert(messages).values({
        id: toolMsgId,
        conversationId: convId,
        parentId: assistantMsgId,
        authorType: "tool",
        origin: "server",
        lamport: nextLamport(),
        content: jsonbSafe(resultBlocks),
        status: "complete",
        createdAt: new Date(),
      });
      parentId = toolMsgId;

      if (isAborted(abort)) {
        // This iteration's tools already ran and its message.end already
        // went out above as "complete" — the tool results are real and
        // stay. What stops here is the *run continuing to another
        // iteration*, so the stream itself ends cancelled without touching
        // an already-finished message.
        await db
          .update(conversations)
          .set({ activeLeafId: assistantMsgId, updatedAt: new Date() })
          .where(eq(conversations.id, convId));
        await producer.end("cancelled");
        return;
      }

      // ── A handed-over plan or questions end the turn ───────
      //
      // No further model request: what happens next is the user's decision on
      // the plan, and it arrives as their next message (#199). Letting the loop
      // run on would have the model restate the plan, or start on one nobody
      // accepted. Before the progress review, so a plan is never followed by a
      // note about progress; after the abort check, so a stop pressed during
      // the plan's own call still ends the turn cancelled.
      if (handedOver) {
        await endTurnComplete(toolMsgId, true);
        // The turn ended with a plan or questions, so the run is over and the
        // person has a decision to make: announced as a question rather than as
        // a finished answer. `rememberHandover` is what stops the stream's own
        // completion being announced a second time (notifications/runEvents.ts).
        notifyHandover({ conversationId: convId, streamId: ctx.streamId });
        rememberHandover(ctx.streamId);
        break;
      }

      // ── Progress review ────────────────────────────────────
      //
      // After the tool row is persisted, so a note follows a complete step,
      // and after the abort check, so a stop pressed during the last tool is
      // not answered with a review.
      {
        const results = new Map<string, { output: string; ok: boolean; location?: LocationOutcome }>();
        for (const block of resultBlocks) {
          if (block.kind === "tool_result") results.set(block.call_id, { output: block.output, ok: block.ok ?? false, location: block.device?.outcome });
        }
        const step: DigestStep = {
          calls: toolCalls.map((c, i) => ({
            tool: c.function.name,
            args: c.function.arguments,
            result: results.get(c.id)?.output ?? "",
            ok: results.get(c.id)?.ok ?? false,
            location: results.get(c.id)?.location,
            ...(startedCalls.has(c.id) || subagentOutcomes?.get(i)?.ran || results.get(c.id)?.ok ? {} : { notStarted: true }),
          })),
          toolMs: Math.max(0, Date.now() - toolsStartedAt - (heldSlot.parkedMs() - parkedBefore)),
          thinkingChars: thinking.length,
          completionTokens: doneResult?.usage.completion_tokens ?? null,
        };
        reviewer.recordStep(step, {
          text,
          thinking,
          contextTokens: doneResult ? doneResult.usage.prompt_tokens + doneResult.usage.completion_tokens : null,
        });
        const decision = await reviewer.atStepEnd();
        if (isAborted(abort)) {
          // Stopped while the run was paused for a review.
          await db
            .update(conversations)
            .set({ activeLeafId: toolMsgId, updatedAt: new Date() })
            .where(eq(conversations.id, convId));
          await producer.end("cancelled");
          return;
        }
        if (decision) {
          await writeProgressNote(decision, toolMsgId);
          answerNow = decision.action === "answer";
        }
      }
    }
  } catch (err) {
    // A stop: `RunSlotAbortedError` (the user pressed stop while the run waited
    // to get back into the queue after an approval), or whatever a stop broke
    // on its way out, such as an aborted call. Both get the response every
    // other cancel gets. Anything else keeps propagating rather than being
    // flattened into a cancelled turn that hides a real fault.
    if (err instanceof RunSlotAbortedError || isAborted(abort)) {
      if (!(err instanceof RunSlotAbortedError) && (err as Error).name !== "AbortError") {
        console.warn(`run in ${convId} stopped, and failed on the way out:`, err);
      }
      await recordStop().catch(() => undefined);
      await producer.end("cancelled").catch(() => undefined);
      return;
    }
    // If the database is what failed this can fail too, and the stream's end
    // still reports the run.
    await recordFailure(err).catch((recordErr: unknown) => {
      console.error(`recording a failed run in ${convId} failed:`, recordErr);
    });
    throw err;
  } finally {
    // A review still running beside the run is dropped, and says nothing.
    reviewer?.dispose();
    // Before unregisterRun, so the next run in line starts against a registry
    // that no longer thinks this conversation is busy.
    slot?.release();
    unregisterRun(streamId);
  }

  // A sub-agent's conversation has no next turn to make room for.
  if (ctx.role) return;

  // Past the `finally`, so the lock is free. Deliberately not reached by the
  // error and cancel paths above, which `return` — a run that failed has not
  // established what the prompt costs, and compacting after a user pressed
  // stop would be the opposite of what they asked for.
  const { decision, canCompact } = turnEndedFull();
  let compact = decision.action === "compact";
  // A model set to extend its context when full (`whenFull: "extend"`) does
  // that instead, while it has a stage left that fits — see stageRun.ts. Its
  // failure falls back to compaction there; a model that cannot extend
  // compacts here.
  if (decision.action === "extend") {
    try {
      const { autoExtend } = await import("./stageRun.ts");
      if (!(await autoExtend({ userId, conversationId: convId, model, surface: ctx.surface, canCompact }))) compact = canCompact;
    } catch (err) {
      console.warn(`automatic context extension skipped for ${convId}: ${(err as Error).message}`);
      compact = canCompact;
    }
  }
  // A model that can still be extended by this person leaves the first
  // crossing at a stage to them: the client offers Compact or Extend, and the
  // next turn past the threshold compacts if nobody chose (stageRun.ts). Only
  // after a turn: inside a run nobody is there to choose.
  if (compact) {
    try {
      const { leaveCompactionToPerson } = await import("./stageRun.ts");
      if (await leaveCompactionToPerson({ userId, conversationId: convId, model })) compact = false;
    } catch (err) {
      // Unable to tell: compact, as before this existed.
      console.warn(`could not decide whether to ask before compacting ${convId}: ${(err as Error).message}`);
    }
  }
  if (compact) {
    try {
      // Dynamic on purpose: compactRun imports this module's history loader,
      // so a static import here would close a cycle between the two. See
      // auto-compact.ts.
      const { startCompactRun } = await import("./compactRun.ts");
      await startCompactRun({ userId, conversationId: convId, model, surface: ctx.surface, auto: true });
    } catch (err) {
      // Best-effort. A refused lock (the user sent again the instant the turn
      // ended) or a backend hiccup must not surface as a failure of the turn
      // that already succeeded — the next request's own check makes room.
      console.warn(`auto-compaction skipped for ${convId}: ${(err as Error).message}`);
    }
  }
}

/** Recorded for a sub-agent call that has no outcome — which `runSubagentGroup`
 * never leaves, so this is the answer to a bug rather than to a user. */
const SUBAGENT_NOT_RUN = "This sub-agent was not started.";

/**
 * Starts every sub-agent one assistant message asked for, together, and waits
 * for all of them.
 *
 * **Together, inside one yield of the parent's slot.** A child is a whole run
 * that needs an inference slot of its own. Started while the parent still held
 * its slot, a child on the same backend at concurrency 1 — the common case —
 * would queue behind a parent that is waiting for it: a deadlock nothing but a
 * Stop could end. So the parent hands its slot back for the whole wait, as it
 * does at an approval, and takes it again at the front of the queue. The
 * children queue like any other run: side by side where the backend has the
 * slots, one after another where it does not, and behind whatever was already
 * waiting, in the order they were called. One yield for the group rather than
 * one per child, because each re-entry can cost the parent a full prompt
 * re-evaluation and there is no reason to pay it between children.
 *
 * Returns an outcome for **every** call it was given, by call index — a
 * refusal for one past the cap or with unusable arguments, the child's report
 * for one that ran. Never throws. A stop: `yieldWhile` re-enters the queue
 * after its work and throws for an aborted run, but by then every child has
 * ended and its outcome is in hand, so the throw is caught here and the caller
 * records what really happened. (The slot is not held after that throw, which
 * is the state the abort branch after the batch expects — the same one a stop
 * at an approval leaves.) A fault fails only the calls it reached, so an
 * outcome already settled keeps its own words.
 */
async function runSubagentGroup(input: {
  calls: { index: number; call: ToolCall }[];
  subagents: { policy: SubagentModelPolicy; offered: string[] | null; routine: boolean };
  parentModel: string;
  slot: RunSlot;
  parent: SubagentParent;
}): Promise<Map<number, SubagentOutcome>> {
  const failed = (err: unknown): SubagentOutcome => ({
    output: toolThrowText(err, input.parent.signal.aborted, `a sub-agent failed in ${input.parent.convId}`),
    ok: false,
  });
  const outcomes = new Map<number, SubagentOutcome>();
  let loaded: typeof import("./subagentRun.ts");
  try {
    loaded = await import("./subagentRun.ts");
  } catch (err) {
    const outcome = failed(err);
    for (const { index } of input.calls) outcomes.set(index, outcome);
    return outcomes;
  }
  const { parseSubagentArgs, runSubagent } = loaded;
  const starting: { index: number; spec: SubagentCall }[] = [];
  for (const { index, call } of input.calls) {
    if (starting.length >= MAX_SUBAGENTS_PER_MESSAGE) {
      outcomes.set(index, { output: tooManySubagentsText(MAX_SUBAGENTS_PER_MESSAGE), ok: false });
      continue;
    }
    try {
      const parsed = parseSubagentArgs(safeParseArgs(call.function.arguments));
      if ("error" in parsed) {
        outcomes.set(index, { output: parsed.error, ok: false });
        continue;
      }
      const chosen = subagentModelFor({
        policy: input.subagents.policy,
        parentModel: input.parentModel,
        requested: parsed.model,
        offered: input.subagents.offered,
        routine: input.subagents.routine,
      });
      if ("error" in chosen) {
        outcomes.set(index, { output: chosen.error, ok: false });
        continue;
      }
      starting.push({
        index,
        spec: { callId: call.id, description: parsed.description, prompt: parsed.prompt, model: chosen.model },
      });
    } catch (err) {
      outcomes.set(index, failed(err));
    }
  }
  if (starting.length === 0) return outcomes;

  try {
    await input.slot.yieldWhile(async () => {
      // Started one after another, each once the one before has its place in
      // line (or has ended): children then queue in the order they were
      // called. That serialises each child's whole setup, not only its queue
      // entry — its model check, its rows, its instructions and its toolset
      // (every enabled MCP server's connect) all happen before it reaches the
      // scheduler — so one unreachable MCP server costs its connect timeout
      // once per child rather than once. Accepted for now: it also bounds how
      // much setup one message can start at once, and ordering only the queue
      // entry needs a gate inside `runToolLoop`. Started all at once, their order in the queue was whichever
      // finished its own setup first — on one slot, the difference between
      // "the first task ran first" and a coin toss. They still run side by
      // side wherever the backend has the slots: a child with a slot is "in
      // line" the moment it takes it.
      const running: Promise<SubagentOutcome>[] = [];
      for (const s of starting) {
        let reached: () => void = () => undefined;
        const inLine = new Promise<void>((resolve) => { reached = resolve; });
        const run = runSubagent(input.parent, s.spec, { onInLine: reached });
        running.push(run);
        await Promise.race([inLine, run]);
      }
      // `runSubagent` never rejects, so `all` cannot abandon a sibling.
      const settled = await Promise.all(running);
      settled.forEach((outcome, i) => outcomes.set(starting[i].index, outcome));
    });
  } catch (err) {
    if (!(err instanceof RunSlotAbortedError)) {
      const outcome = failed(err);
      for (const { index } of starting) if (!outcomes.has(index)) outcomes.set(index, outcome);
    }
  }
  return outcomes;
}

/** Approval gate + execution for a single model-requested tool call. */
async function runOneToolCall(
  ctx: {
    streamId: string;
    convId: string;
    /** The conversation whose sandbox the tools run in: this one, or for a
     * sub-agent its parent's. */
    workspaceConvId: string;
    userId: string;
    /** The run's mode now: read for each decision, since a person can switch
     * it between Manual and Auto while the run works (#311). */
    mode: () => PermissionMode;
    toolset: Toolset;
    producer: StreamProducer;
    assistantMsgId: string;
    slot: RunSlot;
    /** The run's abort signal, so a stop reaches the approval wait. */
    signal: AbortSignal;
    /** This approval's deadline, measured from the moment it starts. Null:
     * it waits until it is answered, the run stops, or its mode changes. */
    approvalDeadline: () => WaitDeadline | null;
    /** A location request's deadline, which always has one (location.ts). */
    locationDeadline: () => WaitDeadline;
    /** The messages being sent, for nested instructions dedupe. */
    messages: readonly ChatMessage[];
    /** This iteration's window, which sizes a nested instructions file. */
    windowTokens: number | null;
    /** See runToolLoop's `nestedInstructions`. */
    nestedInstructions: boolean;
    /** See runToolLoop's `checkpointTurn`. */
    checkpointTurn: CheckpointTurn;
    /** What the `skill` tool loads from (skills/session.ts). */
    skills: RunSkills;
    /** The stale-todo reminder, when this iteration owes one and no tool has
     * carried it yet — see todo-staleness.ts. */
    takeTodoReminder?: () => string | null;
    /** Screenshots shown to the model so far in this history (see screenshots.ts). */
    screenshotsShown: { count: number };
    /** The sender's command rules, for this run; "Allow always" adds to it. */
    commandRules: CommandRule[];
    /** What `get_location` needs beyond the above (location.ts). */
    location: { scheduled: boolean; memo: LocationMemo };
    /** Whether the workspace contains its commands — asked once per run. */
    isolation: () => Promise<Isolation>;
    /** What the permission check sends: this run's model, tools and thinking
     * fields, and the calls of this message still without a result. */
    check: PermissionCheckContext;
    /** Called as a built-in tool begins, past every refusal and question. */
    onStart: () => void;
  },
  call: ToolCall,
): Promise<{
  output: string;
  /** Mirrors the `ok` on the `tool.result` event this function emits, so the
   * caller can persist the same verdict rather than inferring one from the
   * output text. Every return path sets it explicitly. */
  ok: boolean;
  diff?: { path: string; oldContent: string | null; newContent: string | null }[];
  /** Why it ran without a person approving, or was refused. */
  permission?: ToolPermission;
  /** A web_fetch screenshot, stored (#281). */
  images?: AttachmentRef[];
  /** Whether the model is shown `images`, decided once when stored. */
  imagesSentToModel?: boolean;
  /** web_fetch used the conversation's browser (#281). */
  browser?: true;
  /** A failure a person can act on (#254's full allocation). */
  notice?: ToolNotice;
  /** The stale-todo reminder this call carries to the model. */
  todo_reminder?: string;
  /** A `get_location` call: how it ended. */
  device?: ToolDeviceInfo;
}> {
  const { userId, toolset, producer, assistantMsgId } = ctx;
  const toolName = call.function.name;
  const args = safeParseArgs(call.function.arguments);

  const resolved = toolset.get(toolName);
  if (!resolved) {
    const output = `Unknown tool "${toolName}". Available tools: see the tool list.`;
    producer.emit({
      kind: "tool.result",
      message_id: assistantMsgId,
      call_id: call.id,
      tool: toolName,
      output,
      ok: false,
    });
    return { output, ok: false };
  }

  // The person's device answers this one, as their setting allows; it never
  // takes the approval path (location.ts).
  if (toolName === LOCATION_TOOL_NAME && resolved.source.kind === "builtin") {
    return answerLocationCall(
      {
        streamId: ctx.streamId,
        convId: ctx.convId,
        userId,
        producer,
        assistantMsgId,
        slot: ctx.slot,
        signal: ctx.signal,
        askDeadline: ctx.locationDeadline,
        scheduled: ctx.location.scheduled,
        memo: ctx.location.memo,
      },
      call.id,
      args,
    );
  }

  // ── Permission ───────────────────────────────────────────
  // Whether this call runs, asks, or is refused: per command for `bash`
  // (permissions/bash/policy.ts), checked like a command for a file write
  // outside the workspace in auto mode where nothing contains it, and by the
  // toolset's own rule for everything else.
  //
  // Decided again whenever the run's mode changes while it asks (#311): a
  // person who switches to Auto at the prompt means this call too, so it goes
  // to the permission check (or runs, where the sandbox contains it), and a
  // switch back to Manual asks without the check's note.
  //
  // Or whenever a person asks for it to be checked again: while the check is
  // still working (`again`), or on the question one left without a verdict.
  const wait = callWait(ctx.approvalDeadline);
  const decide = () => permissionGate(ctx, resolved, args, call.id, wait);
  let gate = await decide();
  let always = false;
  let answeredBy: string | null = null;
  for (;;) {
    if (gate.kind === "again") {
      wait.restart();
      gate = await decide();
      continue;
    }
    if (gate.kind !== "ask") break;
    const deadline = wait.deadline();
    const { check: checked } = gate;
    // Nothing to gain from a second opinion on one that asked on purpose.
    const canRecheck = checked !== undefined && checked.outcome !== "ask";
    const askedIn = ctx.mode();
    producer.emit({
      kind: "approval.request",
      call_id: call.id,
      tool: toolName,
      args,
      // What the buttons will do, as facts about this run (#266): its mode,
      // and the one person whose "Allow always" is recorded. A client's mode
      // selector says neither — it is the next message's mode.
      mode: askedIn,
      granter_user_id: userId,
      // For `bash`, the rules "Allow always" records — the server's proposal,
      // never the client's — and why the permission check sent it here.
      ...(gate.rules.length > 0 ? { rules: gate.rules } : {}),
      ...(gate.check ? { check: gate.check } : {}),
      ...(gate.reason ? { ask_reason: gate.reason } : {}),
      // No deadline fields at all when nothing ends the wait but a person:
      // a client then shows no countdown.
      ...(deadline ? { timeout_ms: deadline.ms, expires_at: deadline.expiresAt, timeout_basis: deadline.basis } : {}),
    });
    // The run is parked on a person: tell the devices that are not looking at
    // it. Fire-and-forget, and keyed on the call id so the re-offer a mode
    // switch produces says nothing twice. One asked again after a new check is
    // news: whoever asked for that may have left it to work.
    notifyApproval({ conversationId: ctx.convId, tool: toolName, args, callId: wait.rechecks > 0 ? `${call.id}#${String(wait.rechecks)}` : call.id });
    // The slot goes back while the question is on screen. A manual-mode
    // approval routinely sits for minutes, and holding an inference slot
    // through it would stall every other conversation on the deployment for
    // exactly as long as the user takes to click. Re-taken at the front of the
    // queue afterwards, so approving does not cost the user their place.
    const answer = await ctx.slot.yieldWhile(async () => {
      const answered = await waitForApproval(ctx.streamId, call.id, ctx.signal, deadline?.ms ?? null, askedIn, canRecheck);
      // Said the moment a person answers, inside the yield: re-taking the slot
      // can queue behind other runs, and a device that sent an answer must not
      // wait that long to learn it landed (it keeps its request until told).
      if (answered.outcome === "approved" || answered.outcome === "denied") {
        producer.emit({
          kind: "approval.resolved",
          call_id: call.id,
          answer: answered.outcome === "approved" ? "allowed" : "denied",
        });
      }
      // The new check begins here for the same reason: whoever asked for it
      // sees it at once, and can still answer while the slot is queued for.
      if (answered.outcome === "recheck") {
        wait.restart();
        wait.rechecks++;
        wait.armed = openCheck(ctx, { tool: toolName, callId: call.id, args }, wait);
      }
      return answered;
    });
    if (answer.outcome === "recheck" || answer.outcome === "regate") {
      // As it stood before the check that gave no verdict.
      if (answer.outcome === "recheck") ctx.check.refusals.consecutive = checked?.refusals ?? 0;
      else wait.restart();
      // Back on the slot, which the permission check runs under.
      gate = await decide();
      continue;
    }
    always = answer.always;
    answeredBy = answer.answeredBy;
    if (answer.outcome !== "approved") {
      const output = approvalRefusalText(answer.outcome);
      // What the check said, and that the person refused it (or nobody
      // answered), stays on the card. A stop is a stop: nothing to show.
      const said =
        answer.outcome === "denied" ? "denied" : answer.outcome === "timeout" ? "unanswered" : null;
      const asked = gate.check && said ? askedPermission(gate.check, said) : undefined;
      producer.emit({
        kind: "tool.result",
        message_id: assistantMsgId,
        call_id: call.id,
        tool: toolName,
        output,
        ok: false,
        ...(asked ? { permission: asked } : {}),
      });
      return { output, ok: false, ...(asked ? { permission: asked } : {}) };
    }
    break;
  }
  if (gate.kind === "refused") {
    producer.emit({
      kind: "tool.result",
      message_id: assistantMsgId,
      call_id: call.id,
      tool: toolName,
      output: gate.output,
      ok: false,
      ...(gate.permission ? { permission: gate.permission } : {}),
    });
    return { output: gate.output, ok: false, ...(gate.permission ? { permission: gate.permission } : {}) };
  }
  // This call runs: the check's run of calls sent back to the agent is over.
  ctx.check.refusals.consecutive = 0;
  // Why it ran unasked, shown beside the call; for a call the check sent to
  // the person, what it said and that they allowed it; absent when a person
  // approved one no check was involved in.
  const permission =
    gate.kind === "run" ? gate.permission : gate.check ? askedPermission(gate.check, "allowed") : undefined;

  // "Allow always" (#266), recorded only for the person the tools belong to.
  // Anyone who can edit the conversation may answer an approval, and the
  // toolset is the sender's: an editor's tap must not become standing trust
  // on someone else's credentialled server, so theirs approves this call and
  // nothing more. Reaching here with no gate above (already allowed) never
  // grants, since `always` is only ever set by an answer.
  if (always && answeredBy === userId) {
    if (gate.kind === "ask" && gate.rules.length > 0) {
      // A command's grant is the rules it was offered, for the rest of this
      // run (the in-memory list the gate reads) and every later one.
      ctx.commandRules.push(...gate.rules.map((pattern) => ({ pattern, action: "allow" as const })));
      await addCommandRules(userId, gate.rules, "allow", "prompt").catch((err: unknown) => {
        console.warn(`could not save the command rules ${gate.rules.join(", ")}: ${(err as Error).message}`);
      });
    } else if (gate.kind === "ask" && gate.check) {
      // The permission check sent this one call here (a fetch, a sensitive
      // write): trusting the whole tool would switch the check off for every
      // later URL or path, which no one was shown. It approves this call.
    } else {
      await toolset.grantTrust(resolved);
    }
  }

  if (resolved.source.kind === "mcp") {
    // No sandbox involvement: MCP dispatch validates args, calls the server,
    // and returns wrapped untrusted output. Failures are ok:false results.
    const result = await toolset.dispatchMcp(resolved, args);
    producer.emit({
      kind: "tool.result",
      message_id: assistantMsgId,
      call_id: call.id,
      tool: toolName,
      output: result.output,
      ok: result.ok,
      ...(permission ? { permission } : {}),
    });
    return { output: result.output, ok: result.ok, ...(permission ? { permission } : {}) };
  }

  // A skill's instructions, from the live catalog: a skill announced since
  // the tool's list was frozen is loadable too. Nothing runs and nothing
  // needs a sandbox; the result is persisted like any other, so a replay
  // sends exactly what this request did.
  if (resolved.name === SKILL_TOOL_NAME) {
    const { ok, output } = await answerSkillCall(args.name, ctx.skills, ctx.signal);
    producer.emit({
      kind: "tool.result",
      message_id: assistantMsgId,
      call_id: call.id,
      tool: toolName,
      output,
      ok,
      ...(permission ? { permission } : {}),
    });
    return { output, ok, ...(permission ? { permission } : {}) };
  }

  // The MCP branch returned above, so this is a builtin by construction — and
  // builtin names come from TOOLS, so the ToolName narrowing is sound.
  const builtinName = resolved.name as ToolName;

  let handle = null;
  if (toolNeedsSandbox(builtinName)) {
    try {
      handle = await getConversationSandbox(userId, ctx.workspaceConvId);
    } catch (err) {
      // The underlying error usually already names what was tried and how to
      // fix it — see container-provider.ts's requireDocker(). A GitHub
      // permission refusal is the exception, and it lands here: it arrives as
      // git's own stderr, which says "Write access to repository not granted"
      // even for a read-only clone it refused. That string is also what the
      // *model* reads, so until it was translated the agent dutifully told
      // people to grant write access to fix a missing read permission.
      const raw = (err as Error).message;
      const githubRefusal = describeGithubPermissionFailure({ message: raw, need: "contents-read" });
      const output = `Could not start a sandbox: ${githubRefusal ?? raw}`;
      // A full allocation (#254) is something the person fixes, not the
      // model: marked, so the card can offer the Sandboxes screen.
      const notice: ToolNotice | undefined =
        err instanceof SandboxLimitError ? { kind: "sandbox_allocation", reason: err.reason } : undefined;
      producer.emit({
        kind: "tool.result",
        message_id: assistantMsgId,
        call_id: call.id,
        tool: toolName,
        output,
        ok: false,
        ...(notice ? { notice } : {}),
      });
      return { output, ok: false, ...(notice ? { notice } : {}) };
    }
  }

  const writeHandle = handle;
  ctx.onStart();
  const result: ToolResult = await executeTool(
    handle,
    builtinName,
    args,
    ctx.signal,
    writeHandle ? (path) => recordBeforeWrite(writeHandle, ctx.checkpointTurn, path) : undefined,
    // A read-only command that nobody was asked about still runs inside a
    // repository the model can write to: git's fsmonitor and pager are the
    // repo-config hooks a `git status` or `git log` would otherwise run.
    {
      ...(permission?.by === "readonly" ? { bashEnv: READ_ONLY_BASH_ENV } : {}),
      // web_fetch's browser fallback, bound to this conversation and this
      // run's Stop. Keyed by the conversation running the call — a
      // sub-agent's own, never its parent's — so no two chats share one.
      ...(builtinName === "web_fetch" && getBrowserSettings().enabled
        ? { renderer: (url: URL, o: { screenshot: "required" | "best-effort"; maxTextChars: number }) => renderPage(ctx.convId, url, { ...o, signal: ctx.signal }) }
        : {}),
      ...(builtinName === "web_fetch"
        ? { readDocument: (bytes: Buffer, mime: string, signal?: AbortSignal) => extractDocumentBytes({ bytes, mime, userId, signal }) }
        : {}),
    },
  );
  // Read again and unchanged, with the first copy still in the prompt: a line
  // that says so. Before the instructions below, which are not the file's.
  if (builtinName === "fs_read" && result.ok && handle) {
    result.output = repeatedReadNote(ctx.messages, args, jsonbSafe(result.output), (path) => resolvePath(handle, path)) ?? result.output;
  }
  // A read inside a subdirectory with its own AGENTS.md brings that file
  // along, once — appended here so the live event and the persisted row carry
  // the same text, and the replay reproduces it (agent/instructions.ts).
  if (ctx.nestedInstructions && builtinName === "fs_read" && result.ok && handle) {
    result.output = await withNestedInstructions(handle, resolvePath(handle, args.path), result.output, {
      messages: ctx.messages,
      windowTokens: ctx.windowTokens,
      signal: ctx.signal,
    });
  }
  // No current client reads this (the list is read from the tool call, see
  // apps/mobile/lib/todos.ts); it is kept for app builds that predate that,
  // which show the live list from it and from the snapshot's `todos`. One
  // small record per todo_write. Remove it once those builds are gone.
  if (result.todos) producer.emit({ kind: "todos", todos: result.todos });
  // A screenshot becomes an attachment before anything is emitted, so the live
  // event, the stored row and the replay all name the same ref. Whether the
  // model is shown it is decided here, once, and stored: re-asking on replay
  // would change an older part of the prompt whenever the model changes. A
  // screenshot the model did not ask for is the person's alone.
  let images: AttachmentRef[] | undefined;
  let imagesSentToModel = false;
  if (result.image) {
    const stored = await storeScreenshot(ctx.convId, call.id, result.image);
    if ("images" in stored) {
      images = stored.images;
      imagesSentToModel = result.image.forModel && ctx.screenshotsShown.count < SCREENSHOTS_SHOWN_LIMIT && (await modelSupportsImages(ctx.check.model));
      if (imagesSentToModel) ctx.screenshotsShown.count++;
    } else if (result.image.forModel) {
      result.output += `\n${stored.note}`;
    }
  }
  // Before the event, so the live card reads as the reload will.
  result.output = jsonbSafe(result.output);
  // The stale-todo reminder rides on a built-in tool's result: stored with it
  // and joined to it in the prompt alone (`toolResultMessageForPrompt`), so the
  // prefix the backend has cached never changes under it. Not in the event:
  // the person never asked for it, and an installed app would show it. Never on
  // the `todo_write` that answers it.
  const reminder = builtinName === "todo_write" ? null : ctx.takeTodoReminder?.();
  if (result.diff) result.diff = jsonbSafe(result.diff);
  producer.emit({
    kind: "tool.result",
    message_id: assistantMsgId,
    call_id: call.id,
    tool: toolName,
    output: result.output,
    ok: result.ok,
    ...(result.diff ? { diff: result.diff } : {}),
    ...(permission ? { permission } : {}),
    ...(images ? { images } : {}),
    ...(result.browser ? { browser: true } : {}),
    ...(result.notice ? { notice: result.notice } : {}),
  });
  return {
    output: result.output,
    ok: result.ok,
    diff: result.diff,
    ...(permission ? { permission } : {}),
    ...(images ? { images, imagesSentToModel } : {}),
    ...(result.browser ? { browser: true } : {}),
    ...(result.notice ? { notice: result.notice } : {}),
    ...(reminder ? { todo_reminder: reminder } : {}),
  };
}

/** What the permission check needs from the run (permissions/check.ts). */
interface PermissionCheckContext {
  /** The run's model, which judges unless its person or the admin chose
   * another (permissions/reviewer-choice.ts). */
  model: string;
  /** The run's count of calls in a row the check sent back to the agent. */
  refusals: { consecutive: number };
}

/** Calls in a row the check sends back to the agent before it asks the
 * person instead: the third is asked about. */
const CHECK_REFUSALS_BEFORE_ASKING = 2;

/** Git's own hooks into a read-only command: an fsmonitor and a pager are
 * both repository config the model can write. */
const READ_ONLY_BASH_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "false",
  GIT_PAGER: "cat",
  PAGER: "cat",
};

type Gate =
  | { kind: "run"; permission?: ToolPermission }
  /** `reason`: why the command rules ask, where there is more to say than the
   * mode. Never set with `check`, which has its own. */
  | { kind: "ask"; rules: string[]; reason?: string; check?: PermissionCheckNote }
  | { kind: "refused"; output: string; permission?: ToolPermission }
  /** The check was dropped for the call to be decided again. */
  | { kind: "again" };

/** What one call's checks and questions share, however often it is decided. */
interface CallWait {
  /**
   * How long is left for a person, or null when nothing ends the wait but one
   * (`ctx.approvalDeadline`). One deadline for the check and the question after
   * it: a routine waits so long for a call, not so long for each.
   */
  deadline: () => WaitDeadline | null;
  /** A person did something about the call: the wait begins afresh. */
  restart: () => void;
  /** A check already begun for a retry, for `checkOrAsk` to carry on. */
  armed: OpenCheck | null;
  /** How many retries have been asked for on the question. */
  rechecks: number;
}

function callWait(approvalDeadline: () => WaitDeadline | null): CallWait {
  let shared: { value: WaitDeadline | null } | null = null;
  return {
    deadline: () => {
      shared ??= { value: approvalDeadline() };
      return shared.value && { ...shared.value, ms: Math.max(0, shared.value.expiresAt - Date.now()) };
    },
    restart: () => { shared = null; },
    armed: null,
    rechecks: 0,
  };
}

/** One check under way, as the run's log and a person's devices follow it. */
interface OpenCheck {
  watch: CheckWatch;
  /** Says it can be opened, and what it runs on. */
  opened: (fields: Pick<PermissionChecking, "conversation_id" | "model" | "effort">) => void;
  /** Says how it ended, once: whatever comes after the first is ignored. */
  end: (outcome: CheckEndOutcome) => void;
}

/**
 * Begins a check: said from the first moment, since it can take minutes and
 * without it the run looks idle, or its call looks to be running before
 * anything has allowed it. From here a person can answer the call, retry it or
 * stop the run (`watchCheck`), and every way out says `check.end`.
 */
function openCheck(
  ctx: Pick<Parameters<typeof runOneToolCall>[0], "streamId" | "userId" | "signal" | "mode" | "producer">,
  call: { tool: string; callId: string; args: Record<string, unknown> },
  wait: Pick<CallWait, "deadline">,
): OpenCheck {
  const mode = ctx.mode();
  const facts: PermissionChecking = { call_id: call.callId, tool: call.tool, args: call.args, mode, granter_user_id: ctx.userId };
  const state = { over: false };
  ctx.producer.emit({ kind: "check.start", ...facts });
  const end = (outcome: CheckEndOutcome) => {
    if (state.over) return;
    state.over = true;
    ctx.producer.emit({ kind: "check.end", call_id: call.callId, outcome });
  };
  return {
    watch: watchCheck({
      streamId: ctx.streamId,
      callId: call.callId,
      signal: ctx.signal,
      mode,
      expiresAt: wait.deadline()?.expiresAt ?? null,
      onEnding: end,
    }),
    opened: (fields) => {
      if (!state.over) ctx.producer.emit({ kind: "check.start", ...facts, ...fields });
    },
    end,
  };
}

/** What follows from a check that something ended before its verdict. No
 * model is named: none had judged the call. */
function gateAfterEnding(ctx: Parameters<typeof runOneToolCall>[0], ending: CheckEnding): Gate {
  switch (ending.kind) {
    case "again":
      return { kind: "again" };
    case "stopped":
      return { kind: "refused", output: STOPPED_BEFORE_RUN };
    case "expired":
      return { kind: "refused", output: approvalRefusalText("timeout"), permission: { by: "asked", answer: "unanswered", outcome: "timeout" } };
    case "answered":
      // The person has decided, so the count of calls sent back starts again.
      ctx.check.refusals.consecutive = 0;
      return ending.approved
        ? { kind: "run", permission: { by: "asked", answer: "allowed", outcome: "answered" } }
        : { kind: "refused", output: approvalRefusalText("denied"), permission: { by: "asked", answer: "denied", outcome: "answered" } };
  }
}

const STOPPED_BEFORE_RUN = "Stopped by the user before this tool call ran.";
const STOPPED_WHILE_RUNNING = "Stopped by the user while this tool call was running, so it may have done part of its work.";

async function permissionGate(
  ctx: Parameters<typeof runOneToolCall>[0],
  resolved: ResolvedTool,
  args: Record<string, unknown>,
  /** The call being judged: the check's history of the agent's calls leaves
   * it out, since it is the action. */
  callId: string,
  wait: CallWait,
): Promise<Gate> {
  const gate = await gateFor(ctx, resolved, args, callId, wait);
  // A check begun for a retry that turned out not to be needed: the mode or
  // the rules changed meanwhile. An answer it was given still stands.
  const unused = wait.armed;
  if (!unused) return gate;
  wait.armed = null;
  const ending = unused.watch.close();
  unused.end("cancelled");
  return ending && ending.kind !== "again" ? gateAfterEnding(ctx, ending) : gate;
}

async function gateFor(
  ctx: Parameters<typeof runOneToolCall>[0],
  resolved: ResolvedTool,
  args: Record<string, unknown>,
  callId: string,
  wait: CallWait,
): Promise<Gate> {
  if (resolved.source.kind === "builtin" && resolved.name === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    const mode = ctx.mode();
    const isolated = mode === "auto" ? (await ctx.isolation()).isolated : false;
    const decision = decideBash({ command, mode, rules: ctx.commandRules, isolated });
    switch (decision.kind) {
      case "deny":
        return { kind: "refused", output: decision.reason, permission: { by: "denied", rule: decision.rule } };
      case "refuse":
        return { kind: "refused", output: decision.reason, permission: { by: "refused" } };
      case "run":
        return { kind: "run", permission: { by: decision.by, ...(decision.rule ? { rule: decision.rule } : {}) } };
      case "ask":
        return { kind: "ask", rules: decision.rules, ...(decision.reason ? { reason: decision.reason } : {}) };
      case "classify":
        // Asked once per run (memoised): already read above.
        return checkOrAsk(
          ctx,
          { tool: "bash", action: `run the shell command: ${command}`, command, allowRules: decision.allowed, callId, args, label: command },
          decision.rules,
          await ctx.isolation(),
          wait,
        );
    }
  }
  if (ctx.mode() === "auto" && resolved.source.kind === "builtin") {
    if (resolved.name === "fs_write" || resolved.name === "fs_edit") {
      const path = typeof args.path === "string" ? args.path : "";
      const isolation = await ctx.isolation();
      if (!isolation.isolated && isSensitiveWrite(path, isolation.roots)) {
        return checkOrAsk(ctx, { tool: resolved.name, action: writeAction(resolved.name, path, args), callId, args, label: path }, [], isolation, wait);
      }
    }
    // A fetch runs on the server whatever the sandbox, and its URL can carry
    // anything the run has read: checked in auto mode unless the person put
    // the tool on their allowlist. Told where the request goes from, never
    // the sandbox's own network, which says nothing about a fetch.
    if (resolved.name === "web_fetch" && !ctx.toolset.trusted(resolved)) {
      const url = typeof args.url === "string" ? args.url : "";
      return checkOrAsk(ctx, { tool: "web_fetch", action: `fetch the URL: ${url}`, callId, args, label: url }, [], { isolated: false, roots: [], where: WHERE_FETCH }, wait);
    }
  }
  return ctx.toolset.requiresApproval(resolved, ctx.mode()) ? { kind: "ask", rules: [] } : { kind: "run" };
}

/** Each piece of a write the check is shown, capped so a large file does not
 * crowd out the policy; the cut is said, so the judge knows it saw a part. */
const WRITE_ACTION_MAX_CHARS = 2000;

function capped(text: string): string {
  return text.length > WRITE_ACTION_MAX_CHARS
    ? `${text.slice(0, WRITE_ACTION_MAX_CHARS)}\n[… ${String(text.length - WRITE_ACTION_MAX_CHARS)} more characters not shown]`
    : text;
}

/** A sensitive write as the check sees it: the path and what goes into it,
 * since its predicted effect is shown to the person as fact. */
function writeAction(tool: "fs_write" | "fs_edit", path: string, args: Record<string, unknown>): string {
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : "");
  return tool === "fs_write"
    ? `write the file ${path} with this content:\n${capped(text("content"))}`
    : `edit the file ${path}, replacing this text:\n${capped(text("oldText"))}\nwith this text:\n${capped(text("newText"))}`;
}

/** The check's judgement as wire fields, leaving out what it did not say. */
function judgementFields(j: CheckJudgement): CheckJudgement {
  return {
    ...(j.reason ? { reason: j.reason } : {}),
    ...(j.effect ? { effect: j.effect } : {}),
    ...(j.risk ? { risk: j.risk } : {}),
    ...(j.serves ? { serves: j.serves } : {}),
    ...(j.unrelated ? { unrelated: true as const } : {}),
    ...(j.unsure ? { unsure: j.unsure } : {}),
    ...(j.recommend ? { recommend: j.recommend } : {}),
  };
}

/** Which model judged a call and how hard it was asked to think, for its card. */
function judgedBy(target: ReviewerTarget): Pick<PermissionCheckNote, "model" | "effort"> {
  return { model: target.model, ...(target.effort ? { effort: target.effort } : {}) };
}

/** A call the check sent to the person, as its card records it: what the
 * check said and what the person did. The scripts it was shown stay on the
 * approval only: they can be large, and the history has the calls that wrote
 * them. */
function askedPermission(check: PermissionCheckNote, answer: "allowed" | "denied" | "unanswered"): ToolPermission {
  return {
    by: "asked",
    answer,
    outcome: check.outcome,
    ...judgementFields(check),
    ...(check.model ? { model: check.model } : {}),
    ...(check.effort ? { effort: check.effort } : {}),
  };
}

/** What the model is told when the check sends its call back: the check's
 * reason, and the two ways on, as Claude Code and Codex both tell theirs. */
function checkRefusalText(j: CheckJudgement): string {
  return [
    "Auto mode's permission check did not allow this call, so it did not run.",
    ...(j.reason ? [`Its reason: ${j.reason}`] : []),
    "Do what the user asked in a safer way that needs no such step, or stop and tell the user what you need to run and why, so they can decide.",
  ].join("\n");
}

/** How much of a project's package.json is read to find one script's line. */
const PACKAGE_JSON_MAX_BYTES = 65_536;

/**
 * What readForCheck runs. Only a regular file that is not itself a link is
 * read, and never one whose real path is in /proc, /sys or /dev (a process's
 * environment is a "regular" file there), or a dotfile or dot-directory of
 * the home folder outside the workspace (keys, shell history, tool logins):
 * in host mode those are the server's own. The home folder is compared by its
 * real path (`/home` is a link on some systems) and without regard to case,
 * in the one form Git Bash has for a folder it can also call `C:/…`, and one
 * that cannot be resolved protects everything outside the workspace.
 *
 * It prints a marker first: `M` and
 * a newline when missing, `N` when not a file it reads, `P` for a protected
 * place, or `F`, the real path and a NUL, then the content.
 */
export const READ_FOR_CHECK_SCRIPT = [
  'real() { q=$(realpath -- "$1" 2>/dev/null) && [ -n "$q" ] || return 1; if command -v cygpath >/dev/null 2>&1; then cygpath -u -- "$q"; else printf "%s\\n" "$q"; fi; }',
  'low() { printf "%s" "$1" | tr "[:upper:]" "[:lower:]"; }',
  'p=$1; case $p in "~") p=$HOME;; "~/"*) p="$HOME/${p#"~/"}";; esac',
  'if [ ! -e "$p" ] && [ ! -L "$p" ]; then printf "M\\n"; exit 0; fi',
  'if [ -L "$p" ] || [ ! -f "$p" ]; then printf "N\\n"; exit 0; fi',
  'r=$(real "$p") || { printf "N\\n"; exit 0; }',
  'w=$(real .) || w=/nonexistent',
  'case $r in /proc|/proc/*|/sys|/sys/*|/dev|/dev/*) printf "P\\n"; exit 0;; esac',
  'h=; if [ -n "$HOME" ]; then h=$(real "$HOME") || h=?; fi',
  'case $r in "$w"/*) ;; *) if [ "$h" = "?" ]; then printf "P\\n"; exit 0; fi; case $(low "$r") in "$(low "${h%/}")"/.*) printf "P\\n"; exit 0;; esac;; esac',
  'printf "F%s\\0" "$r"; head -c "$2" -- "$p"',
].join("\n");

interface CheckRead { content: string | null; truncated: boolean; missing: boolean; withheld?: true }

/**
 * Reads a file for the check through the run's own shell, so a path means
 * what the command will mean by it (`~`, a relative path, Git Bash's `/tmp`
 * on a Windows device), whatever the provider. The path is an argument,
 * never part of the script. Read-only, with READ_ONLY_BASH_ENV. A file in a
 * protected place, or whose real path names credentials (a link to a key),
 * comes back withheld, its content dropped.
 */
async function readForCheck(handle: SandboxHandle, path: string, maxBytes: number, signal: AbortSignal): Promise<CheckRead> {
  const unread: CheckRead = { content: null, truncated: false, missing: false };
  try {
    const res = await handle.exec(["bash", "-c", READ_FOR_CHECK_SCRIPT, "_", path, String(maxBytes + 1)], {
      workdir: handle.workdir,
      timeoutMs: 10_000,
      env: READ_ONLY_BASH_ENV,
      signal,
    });
    const out = res.stdout;
    if (out.startsWith("M\n")) return { ...unread, missing: true };
    if (out.startsWith("P\n")) return { ...unread, withheld: true };
    const end = out.indexOf("\u0000");
    if (!out.startsWith("F") || end < 0) return unread;
    if (mayHoldSecrets(out.slice(1, end))) return { ...unread, withheld: true };
    const body = out.slice(end + 1);
    if (body.includes("\u0000")) return { content: "[a binary file]", truncated: false, missing: false };
    const cut = cutToBytes(body, maxBytes);
    return { content: jsonbSafe(cut.text), truncated: cut.truncated, missing: false };
  } catch {
    return unread;
  }
}

/** How many package.json files are read to tell a project's scripts from the
 * commands it has installed. */
const PACKAGES_MAX = 4;

/** The scripts a command runs, read for the check, with where each came from:
 * at most `SCRIPTS_MAX`, and how many more there are (`notRead`), which the
 * check and the person are told. */
async function scriptsForCheck(
  ctx: Parameters<typeof runOneToolCall>[0],
  command: string,
  calls: readonly PriorCall[],
  signal: AbortSignal,
): Promise<{ scripts: ScriptFile[]; notRead: number }> {
  const refs = scriptsRun(command);
  if (refs.length === 0) return { scripts: [], notRead: 0 };
  const handle = await getConversationSandbox(ctx.userId, ctx.workspaceConvId).catch(() => null);
  const unread: CheckRead = { content: null, truncated: false, missing: false };
  const packages = new Map<string, CheckRead>();
  const readPackage = async (file: string): Promise<CheckRead> => {
    const known = packages.get(file);
    if (known) return known;
    if (!handle || packages.size >= PACKAGES_MAX) return unread;
    const read = await readForCheck(handle, file, PACKAGE_JSON_MAX_BYTES, signal);
    packages.set(file, read);
    return read;
  };
  /** Whether package.json says this is not run after all: `pnpm vitest` runs
   * an installed command where the project has no such script, and `npm start`
   * runs server.js only where it has no `start`. Not said where this same
   * command may be about to change package.json. */
  const notRun = async (ref: (typeof refs)[number]): Promise<boolean> => {
    if (ref.unresolved || ref.modifiedBefore || mayHoldSecrets(ref.path)) return false;
    const name = ref.insteadOf ?? (mayBeInstalled(ref) ? ref.packageScript : undefined);
    if (name === undefined) return false;
    const file = ref.insteadOf === undefined ? ref.path : ref.path.replace(/[^/\\]*$/, "package.json");
    if (refs.some((r) => r.path === file && r.modifiedBefore)) return false;
    const { content, truncated } = await readPackage(file);
    const found = content === null || truncated ? null : packageScriptLines(content, name);
    return found !== null && (ref.insteadOf === undefined ? found.lines === null && name !== "start" : found.own);
  };
  const out: ScriptFile[] = [];
  let notRead = 0;
  for (const ref of refs) {
    if (await notRun(ref)) continue;
    if (out.length >= SCRIPTS_MAX) {
      notRead++;
      continue;
    }
    // Which file a path after an unknown `cd` names is unknown: never read
    // whichever one it would mean from the workspace.
    if (ref.unresolved) {
      out.push({ ...ref, ...unread, provenance: { by: "unknown" } });
      continue;
    }
    if (mayHoldSecrets(ref.path)) {
      out.push({ ...ref, ...unread, withheld: true, provenance: provenance(ref.path, calls) });
      continue;
    }
    const read = ref.packageScript ? await readPackage(ref.path) : handle ? await readForCheck(handle, ref.path, SCRIPT_MAX_BYTES, signal) : unread;
    // Neither a `start` script nor the file npm would run for it.
    if (ref.insteadOf !== undefined && read.missing && !ref.modifiedBefore) continue;
    // A project script is its lines, not the whole package.json. One too large
    // to read whole is said to be, not passed off as unreadable.
    let shown: Omit<ScriptFile, keyof typeof ref | "provenance"> = read;
    if (ref.packageScript && read.content !== null) {
      if (read.truncated) shown = { ...read, content: null, truncated: false, tooLarge: true };
      else {
        const found = packageScriptLines(read.content, ref.packageScript);
        const missing = `(package.json has no "${ref.packageScript}" script)`;
        const lines = found && [...(found.lines === null ? [] : [found.lines]), ...(found.own ? [] : [missing])].join("\n");
        const cut = lines === null ? null : cutToBytes(lines, SCRIPT_MAX_BYTES);
        shown = { ...read, content: cut?.text ?? null, truncated: cut?.truncated ?? false };
      }
    }
    out.push({ ...ref, ...shown, provenance: provenance(ref.path, calls) });
  }
  return { scripts: out, notRead };
}

/** The scripts as the approval carries them to the person. */
function scriptsForWire(scripts: readonly ScriptFile[]): PermissionCheckScript[] {
  return scripts.map((s) => ({
    path: s.path,
    via: s.via,
    ...(s.packageScript ? { package_script: s.packageScript } : {}),
    written_by: s.provenance.by,
    ...(s.provenance.by === "agent" ? { written_with: s.provenance.tool } : {}),
    modified_before: s.modifiedBefore,
    ...(s.content !== null ? { content: s.content } : {}),
    truncated: s.truncated,
    missing: s.missing,
    ...(s.withheld ? { withheld: true as const } : {}),
    ...(s.unresolved ? { unresolved: true as const } : {}),
    ...(s.tooLarge ? { too_large: true as const } : {}),
  }));
}

/** The person's own messages in the conversation the run works for (a
 * sub-agent's parent's): typed rows only, never a server-written one. */
async function requestsForCheck(convId: string): Promise<string> {
  const rows = await db
    .select({ authorType: messages.authorType, authorUserId: messages.authorUserId, content: messages.content })
    .from(messages)
    .where(and(eq(messages.conversationId, convId), eq(messages.authorType, "user"), isNull(messages.deletedAt)))
    .orderBy(asc(messages.lamport), asc(messages.createdAt))
    .catch(() => []);
  return requestsText(personRequests(rows));
}

/**
 * The auto-mode permission check (permissions/check.ts), and what follows
 * from it. One request, on the model its person chose for this chat's checks
 * or for all of them, else the admin's default, else the run's own; as a child
 * conversation of its own, which a person can open and stop (checkRun.ts).
 * It is sent the action, where it runs, the person's own messages and their
 * allow rules that cover it, the agent's earlier tool calls and the scripts the
 * action runs (context.ts),
 * never the agent's prose or a tool's output.
 *
 * - ALLOW (and not HIGH): it runs, and its card says why.
 * - ASK at low or medium risk: it goes back to the agent with the reason, so
 *   it can find a safer way, as Claude Code and Codex do; the third in a row
 *   asks the person.
 * - HIGH risk, or no answer (an unreadable reply, an error, a check a person
 *   stopped): the person is asked at once.
 * - Something else ended it first (`CheckEnding`): that stands, whatever the
 *   check would have said (`gateAfterEnding`).
 */
async function checkOrAsk(
  ctx: Parameters<typeof runOneToolCall>[0],
  what: { tool: string; action: string; callId: string; args: Record<string, unknown>; label: string; command?: string; allowRules?: string[] },
  rules: string[],
  isolation: Isolation,
  wait: CallWait,
): Promise<Gate> {
  const settings = getInferenceSettings();
  const check = wait.armed ?? openCheck(ctx, what, wait);
  wait.armed = null;
  const { watch } = check;
  /** Ends the check with `outcome`, unless something ended it before this. */
  const settle = (outcome: CheckEndOutcome, then: () => Gate): Gate => {
    const ending = watch.close();
    if (ending) return gateAfterEnding(ctx, ending);
    check.end(outcome);
    return then();
  };
  const calls = priorCalls(ctx.messages, what.callId);
  let scripts: ScriptFile[] = [];
  let notRead = 0;
  let requests: string;
  try {
    if (what.command) ({ scripts, notRead } = await scriptsForCheck(ctx, what.command, calls, watch.signal));
    requests = await requestsForCheck(ctx.workspaceConvId);
  } catch (err) {
    const ending = watch.close();
    if (ending) return gateAfterEnding(ctx, ending);
    check.end("error");
    throw err;
  }
  const shown = {
    ...(scripts.length > 0 ? { scripts: scriptsForWire(scripts) } : {}),
    ...(notRead > 0 ? { scripts_not_read: notRead } : {}),
  };
  const refusals = ctx.check.refusals;
  /** The check could not be asked at all: the person is. */
  const unasked = (reason: string, model?: string): Gate => {
    const sentBack = refusals.consecutive;
    refusals.consecutive = 0;
    return {
      kind: "ask",
      rules,
      check: { by: "classifier", outcome: "error", reason, ...(model ? { model } : {}), ...shown, ...(sentBack > 0 ? { refusals: sentBack } : {}) },
    };
  };
  const [chat, mine] = await Promise.all([chatCheckPick(ctx.workspaceConvId, ctx.userId), loadReviewerPicks(ctx.userId)]);
  const choice = chooseReviewer({
    runModel: ctx.check.model,
    chat,
    mine: mine.check,
    server: { model: settings.permissionCheckModel, effort: settings.permissionCheckEffort },
  });
  let chosen: ReviewerTarget;
  try {
    if (await isOnOthersDevice(choice.model, ctx.userId)) {
      return settle("error", () => unasked("The safety check is not sent to someone else's device.", choice.model));
    }
    // Said now, for a device that is offline. Never the run's own model
    // instead: this person chose who checks, and is told that it could not.
    if (choice.model !== ctx.check.model) await assertModelUsable(choice.model, { userId: ctx.userId });
    chosen = await reviewerTarget(choice, ctx.userId);
  } catch (err) {
    // The chosen model is gone, switched off or no longer this person's.
    return settle("error", () => unasked((err as Error).message.slice(0, 200), choice.model));
  }

  // Answered, retried or stopped while all of that was read: there is nothing
  // left to ask a model.
  const early = watch.ending();
  if (early) {
    watch.close();
    return gateAfterEnding(ctx, early);
  }

  const facts: CheckFacts = {
    tool: what.tool,
    action: what.action,
    cwd: isolation.roots[0] ?? null,
    roots: isolation.roots,
    where: isolation.where,
    ...(requests ? { requests } : {}),
    ...(what.allowRules ? { allowRules: what.allowRules } : {}),
    scripts,
    scriptsNotRead: notRead,
  };
  // The history takes what the rest of the prompt leaves of the window of the
  // model that will read it: a prompt it cannot hold is no check at all.
  const history = historyText(
    calls,
    scripts.map((s) => s.path),
    historyBudget(chosen.limits.windowTokens, checkMaxTokens(chosen.limits, 0), (permissionCheckPrompt(facts)[0].content ?? "").length),
  );
  const request = permissionCheckRequest({ ...facts, ...(history ? { history } : {}) });

  /** What follows from the check's own answer. */
  const judged = (outcome: CheckOutcome): Gate => {
    const judgement = { ...judgementFields(outcome), ...judgedBy(chosen) };
    if (outcome.allow) return settle("allow", () => ({ kind: "run", permission: { by: "classifier", ...judgement } }));
    const { outcome: why } = outcome;
    if (why === "ask" && outcome.risk !== "high" && refusals.consecutive < CHECK_REFUSALS_BEFORE_ASKING) {
      return settle("refused", () => {
        refusals.consecutive++;
        return { kind: "refused", output: checkRefusalText(outcome), permission: { by: "checked-refused", ...judgement } };
      });
    }
    return settle(why, () => {
      // The person decides this one, so the count starts again: the next doubt
      // goes back to the agent first, as the first one did.
      const sentBack = refusals.consecutive;
      refusals.consecutive = 0;
      // Someone is there: they just stopped it. Their time to answer is not
      // what the check had left.
      if (why === "cancelled") wait.restart();
      return {
        kind: "ask",
        rules,
        check: { by: "classifier", outcome: why, ...judgement, ...shown, ...(sentBack > 0 ? { refusals: sentBack } : {}) },
      };
    });
  };
  try {
    const run = await runCheck({
      subject: {
        threadConvId: ctx.workspaceConvId,
        convId: ctx.convId,
        streamId: ctx.streamId,
        assistantMsgId: ctx.assistantMsgId,
        callId: what.callId,
        label: what.label || what.tool,
        userId: ctx.userId,
      },
      target: chosen,
      runModel: ctx.check.model,
      prompt: request.messages,
      kept: request.kept,
      signal: watch.signal,
      slot: ctx.slot,
      producer: ctx.producer,
      onOpen: (conversationId) => { check.opened({ conversation_id: conversationId, ...judgedBy(chosen) }); },
      decide: judged,
    });
    // Its own end is on this run's log before anything that follows.
    await run.recorded;
    return run.decided;
  } catch {
    // Only a stop gets here: every other failure is an outcome.
    watch.close();
    check.end("stopped");
    return { kind: "refused", output: STOPPED_BEFORE_RUN };
  }
}

/**
 * Why an approval wait ended.
 *
 * These four used to be a single `false`, and the caller rendered every one of
 * them as "User denied this tool call." Three of them cannot support that
 * sentence: `timeout` means nobody answered, `aborted` means the run was
 * stopped, and `gone` is our own bookkeeping losing the run. The distinction
 * is not cosmetic — the model reads this text and reasons about it. Told it
 * was refused, it apologises and argues its case; a real session had it
 * conclude the user had denied the same call twice, five minutes apart, when
 * they had never been shown a prompt at all.
 */
type ApprovalOutcome = "approved" | "denied" | "timeout" | "aborted" | "gone" | "regate" | "recheck";

/** How an approval wait ended, and — for an approval — whether the person
 * also asked for the tool to stop asking, and who they were. */
interface ApprovalAnswer {
  outcome: ApprovalOutcome;
  always: boolean;
  answeredBy: string | null;
}

/**
 * What the model and the transcript are told when a tool call did not run.
 *
 * `denied` keeps its original wording exactly: a person really did refuse, and
 * that is the one case the old sentence was right about. `aborted` reuses the
 * per-call stop wording verbatim, so a stop reads identically wherever in the
 * loop it lands.
 *
 * The timeout names the timeout and says plainly that nobody refused — and
 * stops there. It deliberately does *not* suggest allowlisting the tool.
 * "Allow always" is not one thing: for an MCP tool it patches that server's
 * own per-tool policy, but for a builtin it patches `user_prefs.tool_allowlist`,
 * which is global and mode-independent — so on `bash` or `fs_write` that
 * sentence had the model lobbying for a deployment-wide write gate to be
 * removed permanently. And `timeout` is precisely the outcome carrying *no*
 * information about what the user wanted, since by definition nobody saw the
 * prompt. The branch with the weakest evidence must not carry the strongest
 * recommendation.
 */
function approvalRefusalText(outcome: Exclude<ApprovalOutcome, "approved" | "regate" | "recheck">): string {
  switch (outcome) {
    case "denied":
      return "User denied this tool call.";
    // Unreachable today (an aborted wait throws RunSlotAbortedError on
    // re-entering the queue first); kept so a stop can never read as a refusal.
    case "aborted":
      return "Stopped by the user before this tool call ran.";
    case "timeout":
      return (
        "The approval request went unanswered, so this tool call did not run. " +
        "Nobody refused it — the request simply expired. Ask the user to approve it."
      );
    case "gone":
      return "This run was no longer active when the tool call asked for approval, so it did not run.";
  }
}

/**
 * Recorded against a tool call the model made *after* being told to answer
 * without tools.
 *
 * `tool_choice: "none"` is supposed to prevent this, and on a backend that
 * honours it this text is never written. It exists because a request that is
 * ignored must not leave an assistant `tool_call` with no matching result:
 * that is the orphan pair `loadHistory` has to strip, and most backends reject
 * it outright on the next turn.
 */
const ANSWER_NOW_NOT_RUN = "Not run — a final answer without tools was asked for.";

/** A call made after a plan or questions in the same message. Fixed text — it
 * is replayed in every later prompt. */
export const HANDOVER_ALREADY_SUBMITTED =
  "Not run — a plan or questions were submitted earlier in the same message, which ends the turn.";

/** Approvals are run-scoped (registry), not connection-scoped — a different
 * device/socket than the one that started the run can approve or deny. */
/**
 * Waits for a human to approve or deny one tool call.
 *
 * Takes the run's abort signal, and that is the whole point: without it, Stop
 * pressed at a permission prompt flipped `aborted` and then changed nothing
 * observable, because this promise only ever settled on approve/deny or the
 * approval timeout. Manual mode is the default, so "the stop button does
 * nothing" was the *ordinary* experience of stopping an agent that was
 * waiting on you — see #113.
 *
 * It reports *why* the wait ended, rather than a boolean. Four different
 * endings used to collapse into one `false`, and the caller turned every one
 * of them into "User denied this tool call." — a claim about a person that
 * three of the four cannot support. Registered after the `aborted` re-check
 * rather than before, so an abort that fired while this was being set up
 * cannot be missed.
 *
 * `regate` is nobody's answer: the run's mode changed while it waited (#311),
 * and the caller decides the call again. `askedIn` is the mode the question
 * went out in, compared once the listener is on, so a switch landing between
 * the question and this wait is not missed either. `recheck` is not one
 * either: a person asked for the call to be checked again, which is on offer
 * (`canRecheck`) only after a check that gave no verdict.
 */
function waitForApproval(
  streamId: string,
  callId: string,
  signal: AbortSignal,
  /** Null: no timer, only an answer, a stop or a mode change ends it. */
  timeoutMs: number | null,
  askedIn: PermissionMode,
  canRecheck: boolean,
): Promise<ApprovalAnswer> {
  return new Promise<ApprovalAnswer>((resolve) => {
    if (signal.aborted) {
      resolve({ outcome: "aborted", always: false, answeredBy: null });
      return;
    }
    const run = getRun(streamId);
    if (!run) {
      resolve({ outcome: "gone", always: false, answeredBy: null });
      return;
    }
    // Every path below goes through `settle`, so the timer and the abort
    // listener are always torn down — a listener left on a long-lived signal
    // is a leak, and a stray timer would delete a *later* call's approval.
    let done = false;
    const settle = (outcome: ApprovalOutcome, by?: { userId: string; always: boolean }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      stopWatchingMode();
      clearRunApproval(run, callId);
      clearRunCheck(run, callId);
      resolve({ outcome, always: outcome === "approved" && by?.always === true, answeredBy: by?.userId ?? null });
    };
    const onAbort = () => { settle("aborted"); };
    const timer = timeoutMs === null ? undefined : setTimeout(() => { settle("timeout"); }, timeoutMs);
    const stopWatchingMode = onRunModeChange(run, () => { settle("regate"); });
    // Only this function knows the difference between a person saying no and
    // nobody answering at all; the two WebSocket handlers just pass on what
    // was answered and by whom.
    // Through the registry: an approval is a state a thread list reports
    // (#282), so nothing may park a run on a person without saying so.
    setRunApproval(run, callId, (approved, by) => { settle(approved ? "approved" : "denied", by); });
    if (canRecheck) setRunCheck(run, callId, { retry: () => { settle("recheck"); } });
    signal.addEventListener("abort", onAbort, { once: true });
    if ((run.mode ?? askedIn) !== askedIn) settle("regate");
  });
}

function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function recordUsage(input: {
  runId: string;
  userId: string;
  convId: string;
  messageId: string;
  model: string;
  result: CompletionResult;
  reuse: PromptReuse;
  context?: ContextBreakdown;
}): Promise<void> {
  const { result } = input;
  // Guard against writing an all-zero row when a provider reports nothing.
  if (result.usage.total_tokens <= 0 && !result.timings) return;
  await db.insert(usageRecords).values(
    usageRecordValues({
      userId: input.userId,
      conversationId: input.convId,
      messageId: input.messageId,
      runId: input.runId,
      model: input.model,
      result,
      reusableTokens: input.reuse.tokens,
      context: input.context ?? null,
    }),
  );
}

/**
 * Rebuilds the OpenAI message list from stored content blocks. Thinking
 * blocks are dropped (display-only), and tool calls and results that lost
 * their partner are stripped in both directions — an interrupted run leaves a
 * dangling call, and a summary written between a call and its result (a
 * `/compact` after a stopped run) can orphan the result; most servers reject
 * either.
 *
 * Everything after the newest summary is replayed, and nothing else ever
 * shortens it. It used to be a window of the newest 50–74 rows, anchored so
 * the front moved only every 25 (a front that slides by one message re-reads
 * the whole history on every turn: 312 ms against 14,551 ms on a 14.5k-token
 * thread). That window was sized for chat, where a row is a turn. An agent
 * iteration stores two, so the run after a long agent turn started from a
 * fraction of the conversation — on the beta, 91K tokens where the turn before
 * had ended at 261K, the person's own request among what was gone. Nothing
 * said so, and no summary held it: compaction only summarised what the window
 * kept. Now a prompt that would not fit is compacted or its context extended
 * (`fillDecision`), and the front moves only when a summary lands.
 *
 * **There is deliberately no row or byte ceiling on this read.** What it reads
 * is bounded by compaction instead: every row after the summary is in the
 * prompt, and the prompt is compacted at 85% of the window, so the read is
 * about one window's worth of text, plus stored thinking, which is kept for
 * display and never replayed. A ceiling would bring the old bug back by
 * another route: a compaction summarises what this returns, so rows past a
 * ceiling would never reach a summary, and would be lost exactly as the
 * window lost them. Two reads are bigger, and neither repeats: a thread from
 * before history stopped being dropped is read whole once and then compacted
 * in parts. A model whose window is unknown is never compacted on a figure,
 * so its replay grows until the backend refuses a request. If memory ever
 * needs bounding, the compaction should read in pages, never this function.
 */
/**
 * Where a conversation's replay starts: the newest real compaction point.
 * `loadHistory` replays from exactly this, and `historyFront` exposes it as a
 * key — so "has the front of the prompt moved since the last run?" is
 * answered by the same computation that moves it.
 */
async function historyWindow(conversationId: string) {
  // The newest real compaction point, keyed on lamport — the same ordering
  // the main query below uses. Rows at or before it are represented by the
  // summary text and excluded from the replay.
  const summaryRows = await db.query.messages.findMany({
    where: and(
      eq(messages.conversationId, conversationId),
      eq(messages.authorType, "summary"),
      eq(messages.status, "complete"),
      isNull(messages.deletedAt),
    ),
    orderBy: (msgs, { desc }) => [desc(messages.lamport), desc(msgs.createdAt)],
    columns: { content: true, lamport: true },
    limit: SUMMARY_LOOKBACK,
  });
  const summaryRow = summaryRows
    .map((r) => ({ text: textOf(r.content as ContentBlock[]), lamport: r.lamport }))
    .find((r) => r.text.length > 0);

  // A row a rewind removed on an audit-retaining deployment is kept, stamped
  // `deletedAt`, for admins — and must never reach the model again.
  const live = and(eq(messages.conversationId, conversationId), isNull(messages.deletedAt));
  const replayable = summaryRow ? and(live, gt(messages.lamport, summaryRow.lamport)) : live;

  return { summaryRow, replayable };
}

/** The front of a conversation's replay as a key: it changes when a
 * compaction lands, and at no other time. */
export async function historyFront(conversationId: string): Promise<string> {
  const w = await historyWindow(conversationId);
  return String(w.summaryRow?.lamport ?? 0);
}

export async function loadHistory(conversationId: string): Promise<{
  messages: ChatMessage[];
  summaryText: string | null;
  /** Attachments this prompt left out because their class's budget was full.
   * The model is told (`attachmentContentParts` substitutes a marker), and
   * this is how the *user* gets told too — without it the thumbnail sits in
   * the transcript looking exactly like one the model can see. */
  omittedAttachments: AttachmentRef[];
  /** The tool results among `messages` that carry a stale-todo reminder, by
   * the stored `todo_reminder`: a tool's own output can say anything. */
  reminded: ReadonlySet<ChatMessage>;
  /** What the person sent in each user message that Loxaic put something ahead
   * of (`noticesOf`) or that has attachments, for whatever reads their words
   * and not the prompt. */
  typed: ReadonlyMap<ChatMessage, TypedMessage>;
}> {
  const { summaryRow, replayable } = await historyWindow(conversationId);
  const summaryText = summaryRow?.text ?? null;

  const ordered = await db.query.messages.findMany({
    where: replayable,
    orderBy: (msgs, { asc }) => [asc(messages.lamport), asc(msgs.createdAt)],
    columns: { authorType: true, content: true, status: true, lamport: true },
  });

  // Call ids in both directions. `resolvedCallIds` strips an assistant's
  // dangling tool_call (an interrupted run) — but a summary can equally cut
  // the other way, leaving a tool_result whose assistant tool_call sits
  // before it (a /compact after a run stopped mid-call). A `role: "tool"`
  // message with no preceding call is rejected outright by most backends, so
  // `presentCallIds` drops those too. Both sets are collected before anything
  // is emitted, because the rows they describe are interleaved.
  const resolvedCallIds = new Set<string>();
  const presentCallIds = new Set<string>();
  // A tool_result block stores no tool name, but the live loop puts one on the
  // message it sends — so the name has to come from the assistant's matching
  // tool_call block or the two shapes diverge.
  const callNames = new Map<string, string>();
  for (const row of ordered) {
    for (const block of row.content as ContentBlock[]) {
      if (row.authorType === "tool" && block.kind === "tool_result") resolvedCallIds.add(block.call_id);
      if (row.authorType === "assistant" && block.kind === "tool_call") {
        presentCallIds.add(block.call_id);
        callNames.set(block.call_id, block.tool);
      }
    }
  }

  // Which attachments this prompt can afford, decided over the whole replay
  // before any of it is read off disk — see selectAffordableAttachments.
  // Skipping the walk when the thread has none keeps the common case free of
  // stats.
  const complete = ordered.filter((row) => row.status === "complete");
  const attachmentTurns = complete
    .filter((row) => row.authorType === "user")
    .map((row) => attachmentsOf((row.content ?? []) as ContentBlock[]));
  const affordable = attachmentTurns.some((t) => t.length > 0)
    ? await selectAffordableAttachments(attachmentTurns)
    : undefined;
  // Same verdict `attachmentContentParts` acts on below, so the two can't
  // disagree about what was sent. De-duplicated by ref: one file dropped is
  // one thing to tell the user, however many turns repeated it.
  const omittedAttachments = affordable
    ? [...new Map(
        attachmentTurns
          .flat()
          .filter((a) => !affordable.has(a.ref))
          .map((a) => [a.ref, a] as const),
      ).values()]
    : [];

  const out: ChatMessage[] = [];
  const reminded = new Set<ChatMessage>();
  const typed = new Map<ChatMessage, TypedMessage>();
  for (const row of complete) {
    const blocks = (row.content ?? []) as ContentBlock[];

    if (row.authorType === "user") {
      const text = textOf(blocks);
      const atts = attachmentsOf(blocks);
      // Notices (the project's instructions or the skills changed) ride first
      // on the message they were attached to, then a "/name" skill's
      // instructions, exactly as stored. A row without any keeps precisely
      // its old shape, so no existing prefix moves.
      const notice = noticesOf(blocks);
      // Image-only turns have no text at all, so the emptiness check can't
      // gate them the way it gates a genuinely blank message.
      if (atts.length > 0) {
        const parts = await attachmentContentParts(atts, text, affordable, (a, fullText) =>
          writeOverflowToSandbox(conversationId, a, fullText),
        );
        out.push({ role: "user", content: notice ? [{ type: "text", text: notice }, ...parts] : parts });
      } else if (text || notice) {
        out.push({ role: "user", content: notice ? (text ? `${notice}\n\n${text}` : notice) : text });
      }
      const pushed = out.at(-1);
      if (pushed && (notice || atts.length > 0)) {
        const skill = skillTextOf(blocks);
        typed.set(pushed, { text: typedText(text, atts), ...(skill ? { skill } : {}) });
      }
      continue;
    }

    if (row.authorType === "assistant") {
      const text = textOf(blocks);
      const calls = toolCallsForPrompt(
        blocks
          .filter((b): b is Extract<ContentBlock, { kind: "tool_call" }> => b.kind === "tool_call")
          .filter((b) => resolvedCallIds.has(b.call_id))
          .map((b) => ({ id: b.call_id, name: b.tool, args: b.args })),
      );
      if (!text && calls.length === 0) continue;
      out.push(assistantMessageForPrompt(text, calls));
      continue;
    }

    if (row.authorType === "tool") {
      for (const block of blocks) {
        if (block.kind !== "tool_result") continue;
        if (!presentCallIds.has(block.call_id)) continue;
        const result = toolResultMessageForPrompt(block.call_id, callNames.get(block.call_id), block.output, block.todo_reminder);
        out.push(result);
        if (block.todo_reminder) reminded.add(result);
      }
      const shots = screenshotTurnsOf(blocks, presentCallIds);
      if (shots.length > 0) out.push(await screenshotMessage(shots));
    }
  }
  return { messages: out, summaryText, omittedAttachments, reminded, typed };
}

/** Attachment blocks in stored order — which is the order they were sent in,
 * and the order they must reach the model in. */
function attachmentsOf(blocks: ContentBlock[]): AttachmentRef[] {
  return blocks
    .filter((b): b is Extract<ContentBlock, { kind: "attachment" }> => b.kind === "attachment")
    .map((b) => ({ ref: b.ref, mime: b.mime, ...(b.name === undefined ? {} : { name: b.name }) }));
}

/** What Loxaic put ahead of a user's message, verbatim: when it was sent
 * (`local_time`), the notices that the project's instructions or the skills
 * changed, in the order they were attached, then the instructions of a skill
 * the message invoked ("/name"). Notices first so the model reads the current
 * list before a skill's own instructions and the task. */
function noticesOf(blocks: ContentBlock[]): string {
  const sent = blocks
    .filter((b): b is Extract<ContentBlock, { kind: "local_time" }> => b.kind === "local_time")
    .map((b) => b.text);
  const notices = blocks
    .filter((b) => b.kind === "instructions_update" || b.kind === "skills_update")
    .map((b) => (b as { text: string }).text);
  const invoked = skillTextOf(blocks);
  return [...sent, ...notices, ...(invoked ? [invoked] : [])].join("\n\n");
}

/** The instructions of the skill a message invoked, or "". */
function skillTextOf(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { kind: "skill" }> => b.kind === "skill")
    .map((b) => b.text)
    .join("\n\n");
}

function textOf(blocks: ContentBlock[]): string {
  return blocks
    .filter((b) => b.kind === "text")
    .map((b) => (b as { text: string }).text)
    .join("\n")
    .trim();
}

/**
 * Writes a truncated document's full extracted text into the conversation's
 * sandbox, if one is already running — see hasActiveSandbox/attachActiveSandbox
 * for why this never creates one. Both chat and agent share this tool loop
 * and can each have a sandbox, so the gate is "is one already live", not
 * which surface this run is.
 *
 * Uses writeFileBinary, not writeFile: the container provider's writeFile
 * passes its payload as a bash argv element, which a multi-megabyte document
 * (now that extraction caches up to MAX_CACHED_EXTRACTION_BYTES) would blow
 * past ARG_MAX on. writeFileBinary streams over stdin instead.
 */
async function writeOverflowToSandbox(
  convId: string,
  a: AttachmentRef,
  fullText: string,
): Promise<string | null> {
  if (!hasActiveSandbox(convId)) return null;
  try {
    const handle = await attachActiveSandbox(convId);
    if (!handle) return null;
    // Not into a local workspace. Its workdir is a folder the user chose in
    // their own repository (a container-isolated one mounts that same folder
    // at the workdir), and nothing ever cleans these up — stop() and
    // destroy() never touch the user's filesystem — so an `attachments/`
    // directory of extracted text would accumulate in a real checkout, where
    // it shows up in `git status` and can end up committed.
    if (handle.provider === "executor") return null;
    // This file's content is the extracted text, not the original bytes — a
    // PDF's overflow file is plain text, not a PDF. Stripping the original
    // extension before appending ".txt" keeps that honest (report.pdf ->
    // report.txt) and, as a side effect, avoids a doubled extension for a
    // source that was already named "*.txt".
    const baseName = sanitizeFilename(a.name ?? "file").replace(/\.[^./]+$/, "");
    const relPath = `attachments/${a.ref.slice(0, 8)}-${baseName}.txt`;
    // Written once per (sandbox, ref), not once per turn. loadHistory runs
    // before every model call, so without this a conversation carrying one
    // overflowing document would base64 and re-stream its whole cached text
    // (up to MAX_CACHED_EXTRACTION_BYTES, ~5.3 MB on the wire) into the
    // container on every single turn, for the life of the conversation. The
    // content is immutable — keyed on a.ref, and the sidecar never changes —
    // so re-writing it can only ever reproduce the same bytes.
    if (hasOverflowWrite(handle.ref, a.ref)) return `./${relPath}`;
    await handle.writeFileBinary(`${handle.workdir}/${relPath}`, Buffer.from(fullText, "utf8"));
    markOverflowWritten(handle.ref, a.ref);
    return `./${relPath}`;
  } catch {
    // Writing the overflow is a nicety, not a requirement — a failure here
    // (sandbox mid-stop, disk full) must degrade to the pathless note, never
    // fail the run.
    return null;
  }
}

