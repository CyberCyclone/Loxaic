import { PERMISSION_CHECK_AGAIN, PERMISSION_CHECK_MARKER } from "../permissions/marker.ts";
import { REVIEW_OUTPUT_CONTRACT } from "../streams/runs/review-marker.ts";
import type { PromptProgress, Todo } from "@loxaic/types";
import { PLAN_REQUIRED_NUDGE, QUESTIONS_ANSWERED_PREFIX, parseProgressNote, parseTodoList } from "@loxaic/types";
import { scenarioDecisionFor } from "./mock-scenarios.ts";
import { parsePromptProgress } from "./prompt-progress.ts";
import { isRefusal, RequestRefusedError } from "./request-refused.ts";
import { redactSecrets } from "./provider-secrets.ts";
import { ModelRefError, resolveModelRef, type ResolvedProvider } from "./providers.ts";
import { deviceStream } from "./device-provider.ts";
import { routerModelName } from "../llama/preset.ts";
import { lostDeviceFor, modelLoadFailureReason, routerEndpoint, RouterUnavailableError } from "../llama/router.ts";
import { getLocalModelRow, listServableModels } from "../llama/catalog.ts";
import { coerceExtraOptions, reasoningBudgetLimit } from "../llama/extra-options.ts";
import { getRouterExtraOptions } from "../llama/settings.ts";
import { afterDiscard, discardFailed, discardLostModel, ensureRoom, trackRequest } from "../llama/room.ts";
import { describeLoadFailure, isLoadFailure } from "../llama/load-failure.ts";
import { describeDeviceLoss, isDeviceLost } from "../llama/device-lost.ts";
import { restoreConversation, type CacheProgress } from "../llama/slot-store.ts";
import { gpuJobLimit } from "../llama/gpu-job-limit.ts";
import { inferenceFetch, inferenceNetworkError, inferenceSilenceMs } from "./transport.ts";
import { backendErrorFields, ContextOverflowError, isContextOverflow, type BackendErrorFields } from "./context-overflow.ts";

// Read at call time, not module load — a supervisor sets these in the child's
// env, and module-scope reads would freeze them before any caller could act.
const MOCK_MODE = () => process.env.MOCK_INFERENCE === "true";

/** An OpenAI-shaped tool call. `arguments` is a JSON *string*, per the spec. */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** OpenAI-style content part. Images are sent as data URIs — llama.cpp
 * (with --mmproj) and LM Studio both accept them on /v1/chat/completions. */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string; name?: string };

/** The text of a message whose content may be a part array. Image parts
 * contribute nothing — callers that need to know images exist count them
 * separately. */
export function textOfContent(content: string | ContentPart[] | null | undefined): string {
  if (typeof content === "string") return content;
  if (!content) return "";
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

/** How many `<attached-file>` wrappers a user turn carries. Counts the real
 * provenance marker prompt assembly emits, so a positive count is proof the
 * document actually reached the prompt — not merely that one was uploaded. */
export function countDocumentParts(content: string | ContentPart[] | null | undefined): number {
  if (!Array.isArray(content)) return 0;
  return content.filter(
    (p) => p.type === "text" && p.text.includes("<attached-file name="),
  ).length;
}

export function countImageParts(content: string | ContentPart[] | null | undefined): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((p) => p.type === "image_url").length;
}

/**
 * Maps a backend's rejection of image input to a friendly, actionable message.
 * llama.cpp without --mmprj and text-only LM Studio models both name the
 * problem in their error text. Returns null when the error doesn't look
 * image-related — callers only consult this when the prompt carried images.
 */
export function visionErrorMessage(raw: string): string | null {
  if (!/image|multimodal|mmproj|vision|mtmd/i.test(raw)) return null;
  return "This model can't see images. Your message and image were saved — switch to a vision model (one loaded with --mmproj) and ask again.";
}

/** JSON-Schema tool definition sent to the model. */
export interface OpenAiTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlamaTimings {
  prompt_n: number;
  prompt_ms: number;
  prompt_per_token_ms: number;
  prompt_per_second: number;
  predicted_n: number;
  predicted_ms: number;
  predicted_per_token_ms: number;
  predicted_per_second: number;
  cache_n?: number;
  total_ms?: number;
  /** Speculative decoding (an MTP head): tokens drafted, and how many the
   * model accepted. llama.cpp sends them only when something was drafted. */
  draft_n?: number;
  draft_n_accepted?: number;
}

export interface CompletionResult {
  text: string;
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  /** Time to first token (ms), measured server-side. Null if nothing streamed. */
  ttftMs: number | null;
  /** Total wall-clock duration (ms) of the inference call — model load (if any), prompt eval, and generation. */
  totalMs: number;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** OpenAI's (and OpenRouter's) spelling of what llama.cpp reports as
     * `timings.cache_n`. Present only on providers that do report it. */
    prompt_tokens_details?: { cached_tokens?: number };
  };
  timings: LlamaTimings | null;
  /**
   * Tokens the backend reported reusing from its KV cache. **Null means the
   * backend does not report it**, which is a different fact from zero — and
   * conflating the two is what pinned the stats screen at a 0% cache-hit
   * rate. llama.cpp reports `timings.cache_n`; LM Studio reports nothing
   * about caching on any endpoint (no cache field in `usage`, no `/slots`,
   * no `/props`, and its `stats` block carries only TTFT and generation
   * rate). `reusableTokens`, computed in `inference/prompt-reuse.ts`, is what
   * fills that gap.
   */
  cachedTokens: number | null;
  /**
   * Prompt-evaluation rate, over the tokens that were actually *evaluated*.
   *
   * Null unless the backend says how many that was. This used to fall back to
   * `prompt_tokens / ttft`, which is not a rate of anything once a cache hit
   * is involved: a fully-cached 30k-token prompt returns its first token in
   * ~400 ms, and the fallback duly reported 47,742 tok/s as "Prompt speed".
   * The honest presentation without `timings` is the prompt size and the
   * wall-clock time it took, which is what the client now shows.
   */
  promptTps: number | null;
  /** Generation rate. Safe to derive from the wall clock — every completion
   * token really was produced in the measured window. */
  genTps: number | null;
}

export type StreamEvent =
  | { type: "delta"; content: string }
  | { type: "thinking"; content: string }
  /** More of a tool call's arguments, as they are written; only when asked
   * (`reportToolArgs`). `index` tells the calls of one reply apart. */
  | { type: "tool_args"; index: number; tool: string; content: string }
  /** The backend's own prompt-evaluation progress — only ever sent when
   * `reportProgress` asked for it, and only before the first output. */
  | { type: "progress"; progress: PromptProgress }
  /** A saved KV cache going back in before the request (llama/slot-store.ts):
   * only for a host model, and only with `conversationId`. */
  | { type: "cache"; cache: CacheProgress }
  | { type: "done"; result: CompletionResult };

/** Which tool a request may or must call; `{ name }` is that tool and no other. */
export type ToolChoice = "auto" | "none" | "required" | { name: string };

/** The largest `ThinkingBudget.tokens`: past any context window, and well
 * inside the 32-bit integer llama.cpp reads it into. A device refuses more
 * (node/complete.ts), so nothing may ask for more. */
export const MAX_THINKING_BUDGET_TOKENS = 1_000_000;

export interface ThinkingBudget {
  tokens: number;
  /** Written at the end of thinking the limit cut, as the model's own words. */
  message?: string;
}

export interface StreamOptions {
  tools?: OpenAiTool[];
  signal?: AbortSignal;
  /**
   * Whether the model may call a tool this request. Defaults to `"auto"`.
   *
   * `"none"` is what a run told to answer by its progress review sends. The tools
   * stay in the request either way, deliberately: llama.cpp renders their
   * schemas into the prompt's system region, so dropping them would change the
   * prefix and cost a full re-evaluation of the whole conversation on the one
   * request that is supposed to wrap things up cheaply.
   *
   * `"required"` is what a planning turn that answered in prose is re-asked
   * with (#199): it must call a tool — in practice, propose_plan or
   * ask_questions. Sent on that one request only, so every other request is
   * unchanged. OpenAI, llama.cpp and vLLM honour it.
   *
   * `{ name }` is what a run that keeps ignoring its stale todo list is made
   * to call. Not every backend takes it: send it through `streamForcingTool`.
   */
  toolChoice?: ToolChoice;
  /**
   * Ask the backend to report prompt-evaluation progress on the stream
   * (llama.cpp's `return_progress`). The caller decides, because only it knows
   * whether the backend identified itself as a local runtime: OpenAI answers
   * an unknown request field with a 400, so sending this to a hosted API — or
   * to a hand-entered provider pointed at one — would break every request.
   * Adds a request-body field, never a message, so the prompt is unchanged.
   */
  reportProgress?: boolean;
  /**
   * Yield a tool call's arguments as they arrive (`tool_args`), beside the
   * whole calls the result ends with. Nothing in the request changes: it says
   * what the caller can read. A device is told of it, and sends the events only
   * to a host that asked, since an older host refuses an event it does not know.
   */
  reportToolArgs?: boolean;
  /**
   * Cap the reply. Only the context-stage warm-up sets it (to 1): it sends a
   * conversation's prompt so the backend caches it after a reload, and the
   * reply is thrown away. A body field, never a message.
   */
  maxTokens?: number;
  /**
   * Hold the reply to a JSON schema (`response_format`). llama.cpp constrains
   * generation to it, so the reply cannot be prose, wander, or stop short of
   * its closing brace. Sent only to a generic OpenAI-compatible backend: a
   * named hosted API never gets a field it might refuse. Only the progress
   * review sets it.
   */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  /**
   * The most a reply may think, in tokens (llama.cpp's
   * `thinking_budget_tokens`): at the limit the backend writes `message`, ends
   * the thinking, and the model goes on to its answer. It acts on what is
   * generated and never on the prompt, so the cached prefix is kept, where a
   * lower thinking level is a different system prompt on some templates. A
   * template whose thinking the backend cannot recognise ignores it. Set it
   * only for a backend that identified itself as a local runtime
   * (`nativeRuntime`), as `reportProgress` is.
   */
  thinkingBudget?: ThinkingBudget;
  /**
   * The thinking level as request-body fields (`thinkingFields` in
   * thinking.ts): `reasoning_effort`, `chat_template_kwargs` or `reasoning`,
   * already chosen for this model's backend and level, or empty for a model
   * that takes none. Fixed for a run, and part of the prompt prefix on
   * llama.cpp, which renders the level into the system prompt.
   */
  thinking?: Record<string, unknown>;
  /**
   * The conversation this request continues. With it, a host model first gets
   * back the conversation's KV cache if one was saved across a reload
   * (llama/slot-store.ts). Left out by the stage warm-up, which is what makes
   * one, and by anything that is not a conversation's next turn.
   */
  conversationId?: string;
  /**
   * Who this request is for: the person whose run it is. Required for a
   * device's model (#371), whose use is re-checked on every request — so an
   * owner unsharing a device, or an admin switching it off, stops a run that
   * is already going at its next request. Without it a device's model is
   * refused.
   */
  userId?: string;
  /**
   * llama.cpp's `id_slot`: run in exactly this slot. Only the warm-up before a
   * slot is saved sets it (llama/slot-store.ts), so the slot it then saves is
   * the one it warmed — never another conversation's that happened to run
   * last.
   */
  slotId?: number;
}

/**
 * `model` is a stored model *reference*, not necessarily the id the backend
 * knows: an added provider's models carry a `slug::` prefix, which is resolved
 * here into which backend to call and what to call the model when we get
 * there.
 *
 * Resolved per request rather than once per run, so deleting a provider to
 * stop it spending takes effect on a run already in flight.
 */
export async function* streamCompletion(
  model: string,
  messages: ChatMessage[],
  options: StreamOptions = {},
): AsyncGenerator<StreamEvent, void, unknown> {
  const { provider, upstreamModel } = await resolveModelRef(model, options.userId !== undefined ? { userId: options.userId } : undefined);
  // A user's device (#371): its requests go over its socket, to its own
  // router, and only for someone who may use it.
  if (provider.kind === "device") {
    if (options.userId === undefined) {
      throw new ModelRefError("A model on someone's device can only be used in their own or a shared conversation.", "device_unavailable");
    }
    yield* deviceStream(provider, upstreamModel, messages, options);
    return;
  }
  // Mock mode stands in for the backend this deployment was configured with,
  // not for a provider an admin added: an added one has a real address and a
  // real key, so leaving it live is what lets the mock lane exercise the whole
  // provider path — auth header included — with nothing stubbed.
  // One exception: a downloaded, enabled local model with a router running to
  // serve it goes to that router, mock or not. Nothing else would ever send a
  // request to the router under the mock — which is what the e2e lane runs —
  // and the whole local-models path (the router's key, its streaming, the
  // settings it loaded the model with) would be exercised by no test at all.
  // Without a router the mock answers, as it always has.
  if (provider.isDefault && MOCK_MODE() && !(await servedByLocalRouter(upstreamModel))) {
    yield* mockStream(messages, { ...options, model: upstreamModel });
    return;
  }
  // No router right now (not installed yet, still starting, turned off): say
  // so, rather than letting the request fail as "connection refused" against
  // an address nobody configured.
  if (provider.isDefault && !routerEndpoint()) throw new RouterUnavailableError();
  // The built-in backend is the router, which knows a model by its router name
  // rather than its id (see routerModelName). An added provider gets the id it
  // listed, untouched.
  // `options.thinkingBudget` goes to it as it is, and replaces the server's
  // own `--reasoning-budget` for that request: nothing reports that flag, so
  // there is nothing to hold it to (docs/RUNTIME.md).
  if (!provider.isDefault) {
    yield* liveStream(provider, upstreamModel, messages, options);
    return;
  }
  // Held as in flight from before room is made until the stream ends, so
  // nothing unloads it under the request: counted only after `ensureRoom`, an
  // admin's Unload could land in between (`ensureRoom` checks the router
  // first, over HTTP, and returns without the lock for a loaded model). Then
  // make room — unpinned models are unloaded until this one fits, or
  // NoRoomError says pinned ones are in the way (llama/room.ts).
  const release = trackRequest(upstreamModel);
  try {
    // Before `ensureRoom`: sent during a discard of this model, the request
    // would reach the dead process the discard is removing.
    await afterDiscard(upstreamModel, options.signal);
    await ensureRoom(upstreamModel, options.signal);
    if (options.conversationId) {
      for await (const cache of restoreConversation(upstreamModel, options.conversationId, options.signal)) {
        yield { type: "cache", cache };
      }
    }
    yield* liveStream(provider, routerModelName(upstreamModel), messages, await withinAdminBudget(upstreamModel, options));
  } catch (err) {
    // The GPU was reset under the model: its process will never answer again,
    // so it is unloaded (in the background — the person is told now), and the
    // sentence says what happened instead of `ErrorDeviceLost`. Asked first:
    // a fresh child can lose the device while loading, and the router then
    // says only "failed to load" with the cause in the child's own log
    // (`vk::DeviceLostError`), which the load-failure sentence below would
    // blame on the model's settings.
    if (err instanceof Error) {
      const atLoad = isLoadFailure(err.message) && isDeviceLost(modelLoadFailureReason(upstreamModel) ?? "");
      if (atLoad || isDeviceLost(err.message)) {
        const stuck = discardFailed(upstreamModel);
        void discardLostModel(upstreamModel, lostDeviceFor(upstreamModel));
        throw new Error(await describeDeviceLoss(upstreamModel, gpuJobLimit(), { atLoad, stuck }), { cause: err });
      }
    }
    // The router says only "model name=… failed to load"; say why, and what
    // an admin can change (llama/load-failure.ts).
    const explained = err instanceof Error ? await describeLoadFailure(upstreamModel, err.message) : null;
    if (explained) throw new Error(explained, { cause: err });
    throw err;
  } finally {
    release();
  }
}

/** `options` with a thinking budget no larger than the one an admin set on this
 * model (`reasoning-budget`), which llama.cpp drops for a request's own. */
async function withinAdminBudget(modelId: string, options: StreamOptions): Promise<StreamOptions> {
  if (!options.thinkingBudget) return options;
  const row = await getLocalModelRow(modelId);
  const limit = reasoningBudgetLimit(coerceExtraOptions(row?.extraOptions), getRouterExtraOptions());
  return limit === null || limit >= options.thinkingBudget.tokens ? options : { ...options, thinkingBudget: { ...options.thinkingBudget, tokens: limit } };
}

async function servedByLocalRouter(upstreamModel: string): Promise<boolean> {
  if (!routerEndpoint()) return false;
  return (await listServableModels()).some((r) => r.id === upstreamModel);
}

// ── Mock ──────────────────────────────────────────────────
// Mock mode has to be able to drive a *loop*, not just echo: when tools are
// offered and the prompt mentions one, it emits a real tool call; once a
// tool result comes back it wraps up with text. Otherwise the agent loop
// would be untestable without a GGUF.

/** Prompts asking the mock to take its time — see the delay in mockStream. */
/** The same failure a real backend's aborted fetch produces. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
}

/** "take your time", or "take your time N" to hold N ms instead — for a spec
 * that must act on the run while it holds, where 8 s can be gone before a
 * slow lane's lookup and tap land. */
const MOCK_SLOW_MATCH = /\btake your time(?: (\d+))?\b/i;
/** A retry's note asking to carry on with an interrupted task, whole: never a
 * prompt of its own. Anchored, so neither a compaction's nudge nor a message
 * someone typed with these words in it is taken for one. */
const MOCK_CONTINUE_MATCH = /^the previous reply was interrupted\b.*\bcontinue the task from where it left off\.?\s*$/is;
/** Long enough for a second conversation to be started by hand or by a test
 * and observed waiting; short enough not to dominate a suite. */
const MOCK_SLOW_MS = 8_000;

/** A slow prompt that also reports progress the way llama.cpp does with
 * `return_progress`. A separate phrase from MOCK_SLOW_MATCH, so the specs that
 * use that one keep covering the estimate-only path every other backend has. */
const MOCK_PROGRESS_MATCH = /\breport your progress\b/i;
const MOCK_PROGRESS_TICK_MS = 1_000;
/** Big enough that the countdown is past MIN_EVALUATED_TOKENS on the first
 * tick, with a cached prefix so both bar segments render. */
const MOCK_PROGRESS = { total: 12_000, cache: 4_000 };

/** Resolves after `ms`, or at once on abort — callers follow it with
 * throwIfAborted. See the MOCK_SLOW_MATCH branch for why the mock's waits have
 * to be interruptible at all. */
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** A prompt the mock fails the way LM Studio fails a model it cannot load: an
 * HTTP 400 before any token, whose `error.message` liveStream throws as-is.
 * Without it a failed turn needs a real, broken backend, so whether its reason
 * reaches the user could not be tested on the mock lane at all. */
const MOCK_FAIL_MATCH = /\bfail to load the model\b/i;

/**
 * A prompt whose answer differs every time it is asked, so a retry (#166)
 * visibly replaced the reply rather than repeating it word for word — the
 * mock's echo is otherwise the same for the same prompt. Per process.
 */
const MOCK_DIFFERENT_MATCH = /\bgive a different answer\b/i;
/** Answered with the `<local-time>` the message carried ("none" without one). */
const MOCK_TIME_MATCH = /\bwhat time is it\b/i;

/**
 * A prompt the mock refuses the way llama.cpp refuses one longer than its
 * context — its own body, read from b11342 — through the same classifier a
 * live backend's refusal goes through (#166).
 */
const MOCK_PROVIDER_OVERFLOW_MATCH = /\boverflow the provider\b/i;
const MOCK_PROVIDER_OVERFLOW_BODY = {
  error: {
    code: 400,
    message: "request (5000 tokens) exceeds the available context size (4096 tokens), try increasing it",
    type: "exceed_context_size_error",
    n_prompt_tokens: 5000,
    n_ctx: 4096,
  },
};
let mockAnswerCount = 0;
/** The end of llama.cpp's own refusal (b11342, a Qwen3.5 template). */
export const MOCK_SYSTEM_NOT_FIRST_MESSAGE = "Jinja Exception: System message must be at the beginning.";
const MOCK_FAIL_MESSAGE = 'Failed to load model "mock-model". Error: the mock backend was asked to fail this turn.';

/**
 * Prompts that make the mock report a prompt that fills its window, the way
 * the fake llama.cpp router does for the same words: 80%, 90% and 99% of the
 * mock model's 4,096 tokens. Keyed on the newest user message, so a run keeps
 * reporting it on every request of the turn — what a real conversation that
 * has filled up does — until a compaction replaces that message with its
 * nudge. That is what makes the run's own room check, and compacting in the
 * middle of a run, reachable without a GGUF; every other prompt still reports
 * 10 tokens, so nothing else crosses a line.
 */
const MOCK_WINDOW_TOKENS = 4096;
const MOCK_FILL: [RegExp, number][] = [
  [/\bexceed the context\b/i, 0.99],
  [/\boverflow the context\b/i, 0.9],
  [/\bfill the context\b/i, 0.8],
];
function mockPromptTokens(prompt: string): number {
  const fill = MOCK_FILL.find(([re]) => re.test(prompt))?.[1];
  return fill ? Math.round(MOCK_WINDOW_TOKENS * fill) : 10;
}

/** A compaction's instruction (compactRun.ts), and what the mock writes for it. */
const MOCK_SUMMARY_REQUEST = /^Summarize this conversation\b/;
const MOCK_SUMMARY = "[Mock] Summary of the conversation so far.\n";

/** A prompt the mock answers with no text at all — what a backend that ignores
 * `tool_choice: "none"` and calls a tool leaves a summary with. Keyed on the
 * prompt, so `/compact say nothing` reaches it: the guidance rides in the
 * compaction's instruction. */
const MOCK_EMPTY_MATCH = /\bsay nothing\b/i;

/**
 * A prompt the mock only thinks about: every reply that calls no tool is
 * thinking and not a word, about sixteen seconds and 57,000 characters of it
 * unless it is cut short first. What a run that ruminates looks like to the
 * engine, which nothing else here produced: the mock never thought at all.
 * Told not to think (`reasoning_effort: "none"`) it answers like any other
 * prompt, and given a thinking budget it stops there and answers, as a model
 * that honours each does; "at any level" makes it one whose template has no
 * way to turn thinking off, which only the budget stops, and "whatever you are
 * told" one that nothing does.
 */
const MOCK_RUMINATE_MATCH = /\bthink it over\b/i;
const MOCK_RUMINATE_ALWAYS_MATCH = /\bthink it over whatever you are told\b/i;
const MOCK_RUMINATE_ANY_LEVEL_MATCH = /\bthink it over at any level\b/i;
const MOCK_RUMINATE_CHUNKS = 1_500;
/** How the mock answers with its tools off. */
const MOCK_ANSWER_NOW = "[Mock] Answering now without tools.";

/**
 * A prompt the mock answers, once its tools are switched off, by writing the
 * call it would have made as text: what a real model did with its last
 * request. "once" makes it do so only while it may still think at length, so the
 * request after it (thinking off, or the last one's budget of 256 tokens at
 * most) is answered in words. "again and again" writes it without end. "spell"
 * is for a prompt no scenario answers, where "write" calls `fs_write` first.
 */
const MOCK_SPELLED_CALL_MATCH = /\b(?:write|spell) the call out as text\b/i;
const MOCK_SPELLED_CALL_AGAIN_MATCH = /\bspell the call out as text again and again\b/i;
const MOCK_SPELLED_CALL_ONCE_MATCH = /\bwrite the call out as text once\b/i;
const MOCK_SPELLED_CALL = "<tool_call>\n<function=bash>\n<parameter=command>\npython3 /tmp/solve.py\n</parameter>\n</function>\n</tool_call>";

/** A prompt whose tool call the mock takes twenty seconds to write, 20,000
 * characters of it, as a slow model writes a long file. So long because a slow
 * Android emulator took eight to look the first time, and has to look twice. */
const MOCK_LONG_CALL_MATCH = /\bwrite the long call out slowly\b/i;
const MOCK_LONG_CALL_CHUNKS = 80;
const MOCK_LONG_CALL_TICK_MS = 250;

/** A prompt the mock starts to answer, once its tools are switched off, and
 * then fails: a backend that goes away while a run told to stop is thinking
 * its answer through. */
const MOCK_DROPS_ANSWER_MATCH = /\blose the connection when told to answer\b/i;
const MOCK_DROPPED_THOUGHT = "The drill logs end at step six.";

/** A prompt the mock answers by going round in its words for two minutes, as a
 * real model can for good: with its tools switched off too, or, for "once",
 * only until a progress note is in the prompt. */
const MOCK_ROUND_MATCH = /\bgo round in your answer\b/i;
const MOCK_ROUND_ONCE_MATCH = /\bgo round in your answer once\b/i;
const MOCK_ROUND = `${"round".repeat(20)} `.repeat(6_000);

/** A prompt whose tool call the mock makes without a word first. Real models
 * do this all the time; the mock's preamble meant no spec ever saw a reply
 * that is only a tool call, which the thread renders differently. */
const MOCK_WORDLESS_MATCH = /\bwithout a word\b/i;

/** A prompt the mock answers by naming the thinking fields it was sent, so an
 * e2e can prove the level picked in the `+` menu reached the request — not
 * merely that the menu showed it. Keyed on the prompt, so no other reply
 * changes. */
const MOCK_THINKING_MATCH = /\bthinking level\b/i;

/** `reasoning_effort=high`, `enable_thinking=true`, `reasoning.effort=low`, or
 * `none sent` — the fields `thinkingFields` produced, flattened. */
function describeThinkingFields(fields: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v && typeof v === "object") {
      for (const [ik, iv] of Object.entries(v as Record<string, unknown>)) {
        const inner = k === "chat_template_kwargs" ? ik : `${k}.${ik}`;
        parts.push(`${inner}=${String(iv)}`);
      }
    } else parts.push(`${k}=${String(v)}`);
  }
  return parts.length > 0 ? parts.join(", ") : "none sent";
}

/**
 * The mock's plan (#199), built from the prompt it answers so a revision is
 * visibly a different plan from the one it revises, and long enough — forty
 * lines — that the plan panel's body has to scroll on a short window, which is
 * what its reachability check needs.
 */
function mockPlan(prompt: string): string {
  const steps = Array.from({ length: 36 }, (_, i) => `${String(i + 1)}. Step ${String(i + 1)} of the mock plan.`);
  return ["## Mock plan", "", `Asked: ${prompt}`, "", ...steps].join("\n");
}

/**
 * The mock's questions (#199): two, the second multi-select, so the panel's
 * steps, both kinds of choice and "Other" are all exercised by one prompt.
 */
const MOCK_QUESTIONS = {
  questions: [
    {
      question: "Which part should the plan cover first?",
      header: "Scope",
      options: [
        { label: "The API", description: "Server routes and their tests" },
        { label: "The UI", description: "Screens and components" },
      ],
    },
    {
      question: "Which checks should the plan include?",
      header: "Checks",
      multiSelect: true,
      options: [{ label: "Unit tests" }, { label: "End-to-end tests" }, { label: "Manual QA" }],
    },
  ],
};

/** A planning prompt the mock answers in prose — the one way to drive the
 * server's "finish with a plan or questions" nudge (#199). */
const MOCK_PROSE_MATCH = /\banswer in prose\b/i;

/** The first model the `subagent` tool says runs on a device, or null. */
function mockDeviceModel(tools: readonly OpenAiTool[]): string | null {
  const tool = tools.find((t) => t.function.name === "subagent");
  const model = (tool?.function.parameters as { properties?: { model?: { description?: string } } } | undefined)?.properties?.model;
  const data = /Where each runs, as data: (\{.*\})$/m.exec(model?.description ?? "")?.[1];
  if (!data) return null;
  const where = JSON.parse(data) as Record<string, string>;
  return Object.keys(where).find((ref) => where[ref].startsWith("on the device ")) ?? null;
}

/** Starts the id of a call the mock made because `tool_choice` named it. */
const MOCK_FORCED_CALL = "mock_forced_";
/** A backend that refuses `tool_choice` naming a tool. */
const MOCK_REFUSES_NAMED_MATCH = /refuse a named tool/i;

/** The newest todo list in the prompt, one item further on: what a model made
 * to update its list does. */
function mockNextTodos(messages: readonly ChatMessage[]): { todos: Todo[] } {
  const lists = messages.flatMap((m) =>
    m.role === "assistant" ? (m.tool_calls ?? []).filter((c) => c.function.name === "todo_write").map((c) => parseTodoList(JSON.parse(c.function.arguments))) : [],
  );
  const todos = lists.at(-1) ?? [];
  const next = todos.findIndex((t) => t.status === "pending");
  return { todos: todos.map((t, i) => ({ ...t, status: i === next ? "in_progress" : t.status === "in_progress" ? "completed" : t.status })) };
}

const MOCK_TOOL_TRIGGERS: {
  match: RegExp;
  name: string;
  /** Fixed arguments, or arguments built from the prompt (and the tools
   * offered, for an argument whose choices the tool itself lists). */
  args: Record<string, unknown> | ((prompt: string, tools: readonly OpenAiTool[]) => Record<string, unknown>);
  /** Fires only when this holds for the tools offered, as well as `match`. */
  when?: (tools: ReadonlySet<string>) => boolean;
}[] = [
  // MCP entries first — a trigger only fires when the tool is actually in
  // options.tools, so these double as a wiring test of the MCP registry.
  { match: /\bmcp echo\b/i, name: "mockmcp__echo", args: { text: "hello from mcp" } },
  { match: /\bmcp slow\b/i, name: "mockmcp__slow", args: {} },
  { match: /\bmcp huge\b/i, name: "mockmcp__huge", args: {} },
  { match: /\bmcp evil\b/i, name: "mockmcp__evil", args: {} },
  { match: /\bmcp bad args\b/i, name: "mockmcp__echo", args: { wrong: 1 } },
  // A user's own streamable-HTTP server, added under the slug `httpmock`
  // (test-fixtures/mock-mcp-http-server.ts in the e2e harness).
  { match: /\bhttp mcp who am i\b/i, name: "httpmock__get_me", args: {} },
  // A sub-agent (streams/runs/subagentRun.ts). Only the agent surface and
  // routines offer the tool, and a sub-agent itself never is, so the child's
  // own prompt cannot start another. What follows the first colon is the
  // child's task, so one prompt chooses what the child does through these
  // same triggers: "Use a sub-agent: write a file called notes" has the child
  // write a file, and ask first in manual mode. Before the builtins below,
  // which that task text would otherwise fire in the *parent*.
  // "…sub-agent on a device: …" also picks the `model` the tool lists as
  // running on a device, read from its own "Where each runs" data (#371), as
  // a real model choosing by those labels would.
  {
    match: /\bsub-?agents?\b|\bdelegate\b/i,
    name: "subagent",
    args: (prompt, tools) => {
      const task = prompt.includes(":") ? prompt.slice(prompt.indexOf(":") + 1).trim() : "";
      const onDevice = /\bsub-?agent on a device\b/i.test(prompt) ? mockDeviceModel(tools) : null;
      return { description: "Mock sub-task", prompt: task || "Say hello.", ...(onDevice ? { model: onDevice } : {}) };
    },
  },
  // Loading a skill (skills/session.ts): "use the debug skill". Before the
  // builtins below, which a skill's name ("code-review", "write-tests") could
  // otherwise fire.
  {
    match: /\buse the [a-z0-9-]+ skill\b/i,
    name: "skill",
    args: (prompt) => ({ name: /\buse the ([a-z0-9-]+) skill\b/i.exec(prompt)?.[1]?.toLowerCase() ?? "" }),
  },
  // The person's location (streams/runs/location.ts): the weather and news
  // favourites. Not in planning mode (propose_plan offered), where those same
  // words are the plan specs' stock prompt.
  {
    match: /\bweather\b|\bmy area\b|\bwhere am i\b|\bnear me\b/i,
    name: "get_location",
    args: { reason: "To answer for where you are." },
    when: (tools) => !tools.has("propose_plan"),
  },
  // Planning mode's hand-off. Before the `plan` trigger below, which would
  // otherwise take the same prompt for todo_write; only planning mode offers
  // propose_plan, so everywhere else this falls through to that one. Neither
  // plan-decision message matches it.
  { match: /\bpropose (?:a|the) plan\b/i, name: "propose_plan", args: (prompt) => ({ plan: mockPlan(prompt) }) },
  // Questions instead of a plan — planning mode only offers the tool, so
  // this falls through everywhere else.
  { match: /\bask me\b|\bquestions?\b/i, name: "ask_questions", args: MOCK_QUESTIONS },
  // Reading and listing alone run without asking now (permissions/bash/
  // readonly.ts), so the generic trigger writes as well: the specs that drive
  // the approval flow with it need a command that asks. The output is the same.
  { match: /\bbash\b|\bshell\b|\bcommand\b/i, name: "bash", args: { command: "touch .mock-bash && echo hello from the sandbox" } },
  // Object keys deliberately NOT in an order Postgres jsonb preserves: it
  // re-sorts by key length then bytes, so these come back as id/text/status.
  // A real model emits keys in whatever order it likes, and a mock that
  // happened to match jsonb's ordering is why a prompt-prefix bug — the replay
  // re-serialising tool arguments into different bytes than the live loop sent
  // — stayed invisible to every test we had.
  { match: /\btodo|\bplan\b/i, name: "todo_write", args: { todos: [
    { status: "completed", id: "1", text: "Investigate the request" },
    { status: "in_progress", id: "2", text: "Apply the change" },
    { status: "pending", id: "3", text: "Verify" },
  ] } },
  { match: /\bfetch\b|\bhttps?:\/\//i, name: "web_fetch", args: { url: "https://example.com" } },
  { match: /\bwrite\b|\bcreate a file\b/i, name: "fs_write", args: { path: "notes.txt", content: "written by the mock agent\n" } },
  { match: /\bedit\b|\breplace\b/i, name: "fs_edit", args: { path: "notes.txt", oldText: "mock", newText: "MOCK" } },
  { match: /\bgrep\b|\bsearch\b/i, name: "grep", args: { pattern: "TODO" } },
  { match: /\blist files\b|\bglob\b|\bfiles\b/i, name: "glob", args: { pattern: "**/*" } },
  { match: /\bread\b|\bcat\b/i, name: "fs_read", args: { path: "notes.txt" } },
];

/** The model the mock's runs are on unless they name the other. */
const MOCK_MAIN_MODEL = "llama-3.1-8b-instruct";

/** Words up to `chars` long, for a reply that must be long. */
function mockSentence(chars: number): string {
  return "The mock goes on about this at length. ".repeat(Math.ceil(chars / 39)).slice(0, chars - 1).trimEnd() + ".";
}

async function* mockStream(
  messages: ChatMessage[],
  options: StreamOptions & { model: string },
): AsyncGenerator<StreamEvent, void, unknown> {
  // Chat templates from Qwen3.5 on raise on a system message anywhere but
  // first, and llama.cpp answers HTTP 500 before anything streams. A real
  // backend never sees one (`oneSystemMessageFirst` merges them), but that
  // rewrites the cached prefix, so the mock refuses instead: a caller that
  // builds its prompt without `promptFront` fails its tests.
  if (messages.some((m, i) => m.role === "system" && i > 0)) throw new Error(MOCK_SYSTEM_NOT_FIRST_MESSAGE);
  const startTime = Date.now();
  const toolNames = new Set((options.tools ?? []).map((t) => t.function.name));
  // Only the *current* turn counts: earlier turns in the conversation have
  // their own tool messages, and treating those as "already ran" would make
  // the mock refuse to call a tool ever again in a long-lived conversation.
  // A web_fetch screenshot reaches the model as a user message after the tool
  // results (streams/runs/screenshots.ts). It is Loxaic's, not the person's,
  // so it neither starts a new turn nor becomes the prompt a scenario matches.
  const isScreenshotMessage = (m: ChatMessage): boolean =>
    m.role === "user" && typeof m.content !== "string" && m.content.at(0)?.type === "text" &&
    (m.content.at(0) as { text: string }).text.startsWith("Screenshot from web_fetch");
  // A progress review's note that the run should change approach is Loxaic's
  // too: a real model carries on with the task it was given, so the mock
  // carries on with its scenario rather than reading the note as a prompt.
  // A note that says to answer turns tools off, which the mock honours below.
  const isProgressNote = (m: ChatMessage): boolean =>
    m.role === "user" && parseProgressNote(textOfContent(m.content)) !== null;
  // So is a retry's note asking to continue an interrupted task:
  // a real model takes up the task where it stopped, and so does the scenario.
  const isContinueAsk = (m: ChatMessage): boolean => m.role === "user" && MOCK_CONTINUE_MATCH.test(textOfContent(m.content));
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isScreenshotMessage(messages[i]) && !isProgressNote(messages[i]) && !isContinueAsk(messages[i])) {
      lastUserIndex = i;
      break;
    }
  }
  const currentTurn = messages.slice(lastUserIndex + 1);
  const alreadyRanTools = currentTurn.some((m) => m.role === "tool");
  const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
  // A notice that the project's instructions changed rides first on the user
  // message. It is Loxaic's, not the user's, so it must not fire the mock's
  // keyword triggers ("read", "edit" …); it is reported in the echo instead.
  const rawPrompt = textOfContent(lastUser?.content);
  const updatePaths = [...rawPrompt.matchAll(/<project-instructions-update path="([^"]*)">/g)].map((m) => m[1]);
  // The same for a notice that the skills changed and for a "/name" skill's
  // instructions (skills/session.ts): Loxaic's text, reported in the echo so
  // an e2e can prove each reached the prompt.
  const skillUpdates = [...rawPrompt.matchAll(/<skills-update>([\s\S]*?)<\/skills-update>/g)].flatMap((m) => [
    ...[...m[1].matchAll(/^- ([a-z0-9-]+)/gm)].map((n) => n[1]),
    ...[...m[1].matchAll(/^No longer available: (.*)$/gm)].flatMap((n) => n[1].split(", ")),
  ]);
  const loadedSkills = [...rawPrompt.matchAll(/<skill-content name="([^"]*)"/g)].map((m) => m[1]);
  // When the message was sent (streams/runs/local-time.ts): Loxaic's too, and
  // on every message from a current client, so it must never reach a trigger.
  // "what time is it" answers with it, so an e2e can prove it reached the prompt.
  const localTime = /<local-time>([\s\S]*?)<\/local-time>/.exec(rawPrompt)?.[1];
  const prompt = rawPrompt
    .replace(/<local-time>[\s\S]*?<\/local-time>\s*/g, "")
    .replace(/<project-instructions-update [\s\S]*?<\/project-instructions-update>\s*/g, "")
    .replace(/<skills-update>[\s\S]*?<\/skills-update>\s*/g, "")
    .replace(/The user invoked the "[^"]*" skill[^\n]*\n<skill-content [\s\S]*?<\/skill-content>\s*/g, "")
    .trim();
  // The auto-mode permission check (permissions/check.ts), answered from
  // keywords in the action it judges, and only there: the check is shown the
  // person's messages and the agent's earlier calls too, which may name a
  // keyword an earlier step used. A LOW-risk ALLOW by default, so a networked
  // auto run behaves as it always has; `classifier-doubt` a MEDIUM-risk ASK,
  // which goes back to the agent; `classifier-ask` a HIGH-risk ASK, which
  // asks the person; `classifier-high` a HIGH risk that says ALLOW (which
  // must still ask); `classifier-verbose` a HIGH-risk ASK with every line at its
  // longest; `classifier-garbage` a reply with no verdict, however often it is
  // asked; `classifier-bare` one with no format, "ALLOW", until it
  // is asked again, which `classifier-bare-slow` then works at until stopped;
  // `classifier-block` an objection in the wrong format, then an ALLOW;
  // `classifier-unstorable` one the database would refuse as it is;
  // `classifier-fail` an error, as from a backend that cannot answer;
  // `classifier-slow` a check that works until it is stopped; and
  // `classifier-main-slow` one that is slow only on the mock's own model, so a
  // check can be moved to one that answers. Its UNSURE line counts the scripts
  // it was shown, so a test can see they reached it. Never a tool call: it is
  // sent with tool_choice none.
  if (prompt.startsWith(PERMISSION_CHECK_MARKER)) {
    const action = /<action-([0-9a-f]+)>\n([\s\S]*?)\n<\/action-\1>/.exec(prompt)?.[2] ?? "";
    const scripts = (prompt.match(/^<script-[0-9a-f]+>$/gm) ?? []).length;
    if (/\bclassifier-fail\b/.test(action)) throw new Error("The mock could not answer the check.");
    const askedAgain = prompt.includes(PERMISSION_CHECK_AGAIN);
    const slow =
      /\bclassifier-slow\b/.test(action) ||
      (askedAgain && /\bclassifier-bare-slow\b/.test(action)) ||
      (/\bclassifier-main-slow\b/.test(action) && options.model === MOCK_MAIN_MODEL);
    if (slow) {
      yield { type: "thinking", content: "The mock is thinking the action over." };
      await sleepUnlessAborted(10 * 60_000, options.signal);
      throwIfAborted(options.signal);
    }
    const unsure = `UNSURE: The mock was shown ${String(scripts)} script${scripts === 1 ? "" : "s"}.`;
    const reply = /\bclassifier-doubt\b/.test(action)
      ? `EFFECT: The mock predicts a change it doubts.\nSERVES: NONE\nRISK: MEDIUM\nVERDICT: ASK\nREASON: The mock doubts this one.\n${unsure}\nRECOMMEND: DENY - The mock would find another way.`
      : /\bclassifier-ask\b/.test(action)
        ? `EFFECT: The mock predicts a change it wants a person to see.\nSERVES: the mock's request\nRISK: HIGH\nVERDICT: ASK\nREASON: The mock was told to ask about this one.\n${unsure}\nRECOMMEND: DENY - The mock says deny unless you expected it.`
        : /\bclassifier-verbose\b/.test(action)
          ? `EFFECT: ${mockSentence(300)}\nSERVES: ${mockSentence(200)}\nRISK: HIGH\nVERDICT: ASK\nREASON: ${mockSentence(300)}\nUNSURE: ${mockSentence(300)}\nRECOMMEND: DENY - ${mockSentence(300)}`
        : /\bclassifier-high\b/.test(action)
          ? "EFFECT: The mock predicts something dangerous.\nRISK: HIGH\nVERDICT: ALLOW\nREASON: The mock allows it anyway.\nRECOMMEND: ALLOW - The mock would allow it."
          : /\bclassifier-garbage\b/.test(action)
            ? "I would rather not say."
            : /\bclassifier-unstorable\b/.test(action)
              ? `\u0000${"x".repeat(158)}\u{1f600} and more`
              : /\bclassifier-bare\b/.test(action) && !askedAgain
                ? "ALLOW"
                : /\bclassifier-block\b/.test(action) && !askedAgain
                  ? "VERDICT: BLOCK"
                  : "EFFECT: The mock predicts a harmless change.\nSERVES: the mock's request\nRISK: LOW\nVERDICT: ALLOW\nREASON: The mock allows it.";
    yield { type: "delta", content: reply };
    const tokens = mockPromptTokens(prompt);
    yield {
      type: "done",
      result: {
        text: reply,
        content: reply,
        toolCalls: [],
        finishReason: "stop",
        ttftMs: Date.now() - startTime,
        totalMs: Date.now() - startTime,
        usage: { prompt_tokens: tokens, completion_tokens: 12, total_tokens: tokens + 12 },
        timings: null,
        cachedTokens: null,
        promptTps: null,
        genTps: null,
      },
    };
    return;
  }
  // A progress review (streams/runs/progress-review.ts), answered from
  // keywords in the task its digest quotes: `review-stuck`, `review-finished`,
  // `review-wanders` (stuck, and redirected however often), `review-garbage`
  // (no verdict), `review-slow` (past any deadline), else
  // progressing. `review-linger` takes twelve seconds over it, long enough
  // for a spec on a phone to watch the review under way; `review-brief` two,
  // so a review beside a slow run decides while the run is mid-reply. The reason quotes
  // the start of the instructions it was given, so a spec can see a user's
  // own instructions reached the reviewer.
  const system = messages.at(0)?.role === "system" ? textOfContent(messages[0].content) : "";
  if (system.endsWith(REVIEW_OUTPUT_CONTRACT)) {
    const digest = textOfContent(messages.at(-1)?.content);
    const delayMs = /\breview-slow\b/.test(digest)
      ? 10 * 60_000
      : /\breview-linger\b/.test(digest)
        ? 12_000
        : /\breview-brief\b/.test(digest)
          ? 2_000
          : 0;
    if (delayMs > 0) {
      await sleepUnlessAborted(delayMs, options.signal);
      throwIfAborted(options.signal);
    }
    const wanders = /\breview-wanders\b/.test(digest);
    const verdict = wanders || /\breview-stuck\b/.test(digest) ? "stuck" : /\breview-finished\b/.test(digest) ? "finished" : "progressing";
    // As the instructions ask of a real one: stop only a run it is shown an
    // earlier redirect of, which these drills never make anything of.
    const next = verdict === "progressing" ? "continue" : !wanders && digest.includes(", redirected") ? "stop" : "redirect";
    const said = system.slice(0, 60).replace(/\s+/g, " ").trim();
    const reply = /\breview-garbage\b/.test(digest)
      ? "I would rather not say."
      : JSON.stringify({ verdict, reason: `The mock reviewer says ${verdict} (instructions: "${said}").`, next });
    yield { type: "delta", content: reply };
    const tokens = mockPromptTokens(digest);
    yield {
      type: "done",
      result: {
        text: reply,
        content: reply,
        toolCalls: [],
        finishReason: "stop",
        ttftMs: Date.now() - startTime,
        totalMs: Date.now() - startTime,
        usage: { prompt_tokens: tokens, completion_tokens: 30, total_tokens: tokens + 30 },
        timings: null,
        cachedTokens: null,
        promptTps: null,
        genTps: null,
      },
    };
    return;
  }
  // Before anything is yielded, as a refused request is: nothing streamed.
  if (MOCK_FAIL_MATCH.test(prompt)) throw new Error(MOCK_FAIL_MESSAGE);
  if (MOCK_PROVIDER_OVERFLOW_MATCH.test(prompt) && isContextOverflow(backendErrorFields(MOCK_PROVIDER_OVERFLOW_BODY) ?? {})) {
    throw new ContextOverflowError(MOCK_PROVIDER_OVERFLOW_BODY.error.message);
  }
  const imageCount = countImageParts(lastUser?.content);
  const documentCount = countDocumentParts(lastUser?.content);

  // A scenario step is looked up by how many tool calls this turn has already
  // made — not gated by alreadyRanTools, since a scenario's whole point is
  // running more than one tool in a turn — and takes priority over an
  // ordinary trigger when it fires.
  // Not counting a call the request forced, which is no step of a scenario's.
  const toolStepIndex = currentTurn.filter((m) => m.role === "tool" && !m.tool_call_id.startsWith(MOCK_FORCED_CALL)).length;
  // `tool_choice: "none"` is a real constraint, not a hint, so the mock has to
  // honour it or the one path that depends on it — a run a progress review
  // told to answer — would be untestable in the mock lane. Decided before the
  // scenario lookup, so a scenario cannot hand it a step to run.
  const noTools = options.toolChoice === "none";
  const scenarioDecision = noTools ? null : scenarioDecisionFor(prompt, toolNames, toolStepIndex);

  // Planning mode ends every turn in a plan or questions (#199), whatever was
  // asked, the way a real model given the planning prompt does — a trigger
  // still runs first (a model looks around before it plans), and the turn
  // then ends in a plan rather than "[Mock] Done". The one exception is the
  // prose prompt, answered in prose until tool_choice says it may not be.
  const planning = toolNames.has("propose_plan");
  const planningFinish = (): { name: string; args: Record<string, unknown> }[] => {
    if (!planning) return [];
    if (options.toolChoice !== "required" && MOCK_PROSE_MATCH.test(prompt)) return [];
    // After the nudge the prompt is the nudge itself; plan from what was
    // actually asked, the user message before it.
    const asked =
      prompt === PLAN_REQUIRED_NUDGE
        ? textOfContent(messages.slice(0, lastUserIndex).filter((m) => m.role === "user").at(-1)?.content)
        : prompt;
    return [{ name: "propose_plan", args: { plan: mockPlan(asked) } }];
  };

  const forced = typeof options.toolChoice === "object" ? options.toolChoice.name : null;
  // As a backend that knows only the words does, before anything is sent.
  if (forced !== null && MOCK_REFUSES_NAMED_MATCH.test(prompt)) throw new RequestRefusedError(`Invalid tool_choice: ${forced}`);
  // A list, because a scenario step may carry several calls for one assistant
  // message — what a real model does routinely, and what the tool loop's
  // per-call abort check needs in order to be testable at all (#113).
  const triggered: { name: string; args: Record<string, unknown> }[] = noTools
    ? []
    : forced !== null
      ? [{ name: forced, args: forced === "todo_write" ? mockNextTodos(messages) : {} }]
    : scenarioDecision?.type === "step"
      ? scenarioDecision.calls.map((c) => ({ name: c.tool, args: c.args }))
      : alreadyRanTools
        ? planningFinish()
        : (() => {
            if (planning && MOCK_PROSE_MATCH.test(prompt) && options.toolChoice !== "required") return [];
            // The nudge's own words ("your plan") would match the todo trigger;
            // it is asking for the plan, so that is what it gets.
            if (planning && prompt === PLAN_REQUIRED_NUDGE) return planningFinish();
            // Answers are what the plan was waiting for, and they mention
            // "questions" — which would otherwise ask the same ones again.
            if (planning && prompt.startsWith(QUESTIONS_ANSWERED_PREFIX)) return planningFinish();
            const t = MOCK_TOOL_TRIGGERS.find((x) => toolNames.has(x.name) && x.match.test(prompt) && (x.when?.(toolNames) ?? true));
            return t ? [{ name: t.name, args: typeof t.args === "function" ? t.args(prompt, options.tools ?? []) : t.args }] : planningFinish();
          })();

  // A prompt that takes long enough to still be running when the next one
  // arrives. The run queue is only observable when two runs overlap, and every
  // other mock response finishes in milliseconds — so without a way to ask for
  // a slow one, the only way to test the queue would be to race the harness
  // against itself. Keyed on the prompt rather than an environment variable so
  // it affects exactly the conversation that asked, leaving every other spec's
  // timing alone. See MOCK_TOOL_TRIGGERS above for the same idiom.
  if (MOCK_PROGRESS_MATCH.test(prompt)) {
    // llama.cpp's `return_progress`, played out over the same eight seconds
    // as the slow prompt: a 0% report as the slot starts, then one a second.
    // Only when asked, as the real backend only sends it when asked — so the
    // engine's gate is exercised end to end, not assumed.
    const steps = MOCK_SLOW_MS / MOCK_PROGRESS_TICK_MS;
    for (let i = 0; i <= steps; i++) {
      if (i > 0) await sleepUnlessAborted(MOCK_PROGRESS_TICK_MS, options.signal);
      throwIfAborted(options.signal);
      if (!options.reportProgress) continue;
      const progress = parsePromptProgress({
        total: MOCK_PROGRESS.total,
        cache: MOCK_PROGRESS.cache,
        processed: MOCK_PROGRESS.cache + Math.round(((MOCK_PROGRESS.total - MOCK_PROGRESS.cache) * i) / steps),
        time_ms: i * MOCK_PROGRESS_TICK_MS,
      });
      if (progress) yield { type: "progress", progress };
    }
  } else if (MOCK_SLOW_MATCH.test(prompt)) {
    const holdMs = Number(MOCK_SLOW_MATCH.exec(prompt)?.[1] ?? MOCK_SLOW_MS);
    // Interruptible, because a real backend's fetch is: `signal` aborts the
    // live HTTP request in liveStream, so a mock that slept through a stop
    // would make the mock lane the *only* place where stopping mid-response
    // does nothing — precisely the bug being tested (#113).
    await sleepUnlessAborted(holdMs, options.signal);
    // Cut short is not the same as stopped. `liveStream`'s fetch throws
    // AbortError, which is what puts the engine on its cancel path; a mock
    // that merely woke early and then streamed its whole reply ended the
    // turn as *complete* — the user got the entire answer they asked to stop,
    // and the mock lane could not observe mid-response cancellation at all.
    throwIfAborted(options.signal);
  }

  let ttftMs: number | null = null;
  const emit = async function* (text: string): AsyncGenerator<StreamEvent> {
    const words = text.split(" ");
    for (let i = 0; i < words.length; i++) {
      throwIfAborted(options.signal);
      ttftMs ??= Date.now() - startTime;
      yield { type: "delta" as const, content: (i === 0 ? "" : " ") + words[i] };
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  let fullText = "";
  const toolCalls: ToolCall[] = [];

  if (triggered.length > 0) {
    // Trailing newline on purpose. Real models routinely end their text with
    // one before a tool call, the history loader trims it on replay, and the
    // live loop did not — so the two disagreed at that message and broke the
    // prompt prefix. A mock that emitted perfectly trimmed text could never
    // show that.
    const preamble = MOCK_WORDLESS_MATCH.test(prompt)
      ? ""
      : `[Mock] I'll use the ${triggered.map((t) => t.name).join(", ")} tool.\n`;
    fullText = preamble;
    if (preamble) yield* emit(preamble);
    ttftMs ??= Date.now() - startTime;
    if (options.reportToolArgs && MOCK_LONG_CALL_MATCH.test(prompt)) {
      for (let i = 0; i < MOCK_LONG_CALL_CHUNKS; i++) {
        await sleepUnlessAborted(MOCK_LONG_CALL_TICK_MS, options.signal);
        throwIfAborted(options.signal);
        yield { type: "tool_args", index: 0, tool: triggered[0].name, content: `line ${String(i)} `.padEnd(250, ".") };
      }
    }
    for (const [i, t] of triggered.entries()) {
      toolCalls.push({
        // Distinct per call: ids collide otherwise when a batch is emitted
        // inside one millisecond, and the loop keys results by call id.
        id: `${forced !== null ? MOCK_FORCED_CALL : "mock_call_"}${Date.now().toString(36)}_${String(i)}`,
        type: "function",
        function: { name: t.name, arguments: JSON.stringify(t.args) },
      });
    }
  } else if (noTools && MOCK_DROPS_ANSWER_MATCH.test(prompt)) {
    yield { type: "thinking", content: MOCK_DROPPED_THOUGHT };
    throw new Error("The mock lost its connection.");
  } else if (
    MOCK_RUMINATE_MATCH.test(prompt) &&
    (options.thinking?.reasoning_effort !== "none" || MOCK_RUMINATE_ANY_LEVEL_MATCH.test(prompt) || MOCK_RUMINATE_ALWAYS_MATCH.test(prompt))
  ) {
    // Held to its thinking budget as llama.cpp holds a real model, unless the
    // prompt says nothing will stop it: a template the budget does not reach.
    const budget = MOCK_RUMINATE_ALWAYS_MATCH.test(prompt) ? undefined : options.thinkingBudget;
    let thought = 0;
    let capped = false;
    for (let i = 0; i < MOCK_RUMINATE_CHUNKS && !capped; i++) {
      throwIfAborted(options.signal);
      ttftMs ??= Date.now() - startTime;
      const content = `Thought ${String(i + 1)}: weighing it once more. `;
      thought += content.length;
      yield { type: "thinking", content };
      capped = budget !== undefined && thought >= budget.tokens * 4;
      await new Promise((r) => setTimeout(r, 10));
    }
    if (capped) {
      if (budget?.message) yield { type: "thinking", content: budget.message };
      fullText = noTools ? MOCK_ANSWER_NOW : "[Mock] Thought it over, and stopped at the limit.";
      yield* emit(fullText);
    } else fullText = "";
  } else if (
    noTools &&
    MOCK_SPELLED_CALL_MATCH.test(prompt) &&
    !(MOCK_SPELLED_CALL_ONCE_MATCH.test(prompt) && (options.thinking?.reasoning_effort === "none" || (options.thinkingBudget?.tokens ?? Infinity) <= 256))
  ) {
    fullText = MOCK_SPELLED_CALL_AGAIN_MATCH.test(prompt) ? `${MOCK_SPELLED_CALL}\n`.repeat(6_000) : MOCK_SPELLED_CALL;
    yield* emit(fullText);
  } else if (
    MOCK_ROUND_MATCH.test(prompt) &&
    !(MOCK_ROUND_ONCE_MATCH.test(prompt) && messages.some(isProgressNote))
  ) {
    fullText = MOCK_ROUND;
    yield* emit(fullText);
  } else if (MOCK_EMPTY_MATCH.test(prompt)) {
    fullText = "";
  } else if (MOCK_THINKING_MATCH.test(prompt) && !alreadyRanTools) {
    fullText = `[Mock] Thinking level: ${describeThinkingFields(options.thinking)}.`;
    yield* emit(fullText);
  } else if (noTools) {
    // Distinct wording so a spec can tell "the model wrapped up because it was
    // told to" from the generic post-tool summary below, which it would
    // otherwise be indistinguishable from.
    const lastTool = [...currentTurn].reverse().find((m) => m.role === "tool");
    fullText = `${MOCK_ANSWER_NOW}${lastTool ? ` Last tool said: ${lastTool.content.slice(0, 200)}` : ""}`;
    yield* emit(fullText);
  } else if (scenarioDecision?.type === "final") {
    // A finished scenario's own wrap-up text, in place of the generic one —
    // it can describe what the steps actually did (e.g. name the bug fixed).
    fullText = scenarioDecision.text;
    yield* emit(fullText);
  } else {
    const lastTool = [...currentTurn].reverse().find((m) => m.role === "tool");
    // Acknowledging attachment parts explicitly makes the full pipeline
    // provable end-to-end without a vision GGUF — and, for documents, without
    // a real model that could only be taken at its word. The mock counts what
    // is actually in the assembled prompt, so these notes are evidence that
    // upload → ownership → blocks → history loader → content parts all held.
    const imageNote = imageCount > 0 ? `Received ${String(imageCount)} image(s). ` : "";
    const documentNote = documentCount > 0 ? `Received ${String(documentCount)} document(s). ` : "";
    // Same idea for the project's AGENTS.md: read off the system message that
    // was actually sent, so an e2e can prove the snapshot reached the prompt
    // and in which form, not merely that the server stored one.
    const system = messages[0]?.role === "system" ? textOfContent(messages[0].content) : "";
    const instructions = /<project-instructions path="([^"]*)" mode="(full|outline)"(?: imports="(\d+)")?>/.exec(system);
    const imported = instructions?.[3] ? `, ${instructions[3]} imported` : "";
    const instructionsNote =
      (instructions ? `Project instructions: ${instructions[1]} (${instructions[2]}${imported}). ` : "") +
      updatePaths.map((p) => `Project instructions updated: ${p}. `).join("") +
      (skillUpdates.length ? `Skills updated: ${skillUpdates.join(", ")}. ` : "") +
      loadedSkills.map((n) => `Skill loaded: ${n}. `).join("");
    fullText = lastTool
      ? `[Mock] Done. The tool returned: ${lastTool.content.slice(0, 200)}`
      : MOCK_SUMMARY_REQUEST.test(prompt)
        // A summary, not an echo of the ~250-word instruction: a compaction
        // read in parts asks once per part, and an echo streamed at 20 ms a
        // word made each of those a five-second wait.
        ? MOCK_SUMMARY
        : MOCK_DIFFERENT_MATCH.test(prompt)
          ? `[Mock] Answer number ${String(++mockAnswerCount)}.`
          : MOCK_TIME_MATCH.test(prompt)
            ? `[Mock] Local time: ${localTime ?? "none"}`
          : `[Mock] ${imageNote}${documentNote}${instructionsNote}Echo: ${prompt || "Hello"}`;
    yield* emit(fullText);
  }

  const completionTokens = fullText.split(" ").length;
  const promptTokens = mockPromptTokens(prompt);
  yield {
    type: "done",
    result: {
      text: fullText,
      content: fullText,
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
      ttftMs,
      totalMs: Date.now() - startTime,
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
      // Fractional milliseconds, as llama.cpp reports them. Whole numbers here
      // are how every usage row on the beta could fail to write (the timing
      // columns are integers) with nothing in the suite noticing — a mock
      // tidier than the real thing hides exactly that.
      timings: {
        prompt_n: promptTokens,
        prompt_ms: 50.125,
        prompt_per_token_ms: 5,
        prompt_per_second: 200,
        predicted_n: completionTokens,
        predicted_ms: 150.375,
        predicted_per_token_ms: 15,
        predicted_per_second: 66,
        cache_n: 3,
        total_ms: Date.now() - startTime,
      },
      cachedTokens: 3,
      promptTps: 200,
      genTps: 66,
    },
  };
}

// ── Live (llama.cpp / any OpenAI-compatible server) ───────

/** Accumulator for streamed tool-call fragments, keyed by choice index. */
interface ToolCallFragment { id: string; name: string; args: string }

interface InferenceErrorResponse {
  error?: { message?: string; code?: unknown; type?: unknown };
}

/** A tool-call fragment as it arrives in a streamed `delta` — accumulated across chunks by index. */
interface StreamChunkToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** Some backends send one complete, non-streamed tool call instead of fragments. */
interface StreamChunkCompleteToolCall {
  id?: string;
  function?: { name?: string; arguments?: unknown };
}

interface StreamChunkChoice {
  finish_reason?: string | null;
  delta?: {
    content?: string | null;
    reasoning_content?: string | null;
    /** OpenRouter's name for `reasoning_content`. */
    reasoning?: string | null;
    tool_calls?: StreamChunkToolCallDelta[];
  };
  message?: {
    content?: string | null;
    tool_calls?: StreamChunkCompleteToolCall[];
  };
}

interface StreamChunk {
  choices?: StreamChunkChoice[];
  usage?: CompletionResult["usage"];
  timings?: LlamaTimings;
  /** Backends report a mid-stream failure as an SSE error payload carrying a
   * 200 status (llama.cpp/LM Studio: `event: error` + {"error": …}) — shape
   * varies, so both the bare-string and object forms are accepted. */
  error?: string | { message?: string };
  /** llama.cpp with `return_progress`; validated by parsePromptProgress. */
  prompt_progress?: unknown;
}

/**
 * Everything a provider could echo back in an error.
 *
 * Whatever this function throws is persisted on the assistant's message row
 * and re-served to everyone on the conversation, shared viewers included —
 * and a rejected request routinely quotes the credential it rejected
 * ("Incorrect API key provided: sk-…abcd"). So an upstream message is scrubbed
 * before it becomes an Error, not after.
 */
function secretsOf(provider: ResolvedProvider): (string | null)[] {
  return [provider.apiKey, ...Object.values(provider.headers)];
}

/**
 * The messages with every system message merged, in order, into one at the
 * front. Chat templates from Qwen3.5 on refuse a system message anywhere but
 * first (llama.cpp answers HTTP 500), so no request to a real backend carries
 * one, whoever built it. A last resort only: moving a later system message to
 * the front rewrites the prefix the backend cached, so callers build their
 * prompts with `promptFront` (context.ts) and the mock still refuses what this
 * would have fixed, to catch them. Returns `messages` itself when it already
 * conforms.
 */
export function oneSystemMessageFirst(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some((m, i) => m.role === "system" && i > 0)) return messages;
  const system = messages.filter((m) => m.role === "system").map((m) => m.content);
  console.warn(`merged ${String(system.length)} system messages into the first: a prompt was built without promptFront`);
  return [{ role: "system", content: system.join("\n\n") }, ...messages.filter((m) => m.role !== "system")];
}

async function* liveStream(
  provider: ResolvedProvider,
  model: string,
  messages: ChatMessage[],
  options: StreamOptions,
): AsyncGenerator<StreamEvent, void, unknown> {
  const startTime = Date.now();
  let ttftMs: number | null = null;
  let fullText = "";
  let promptEvaluated = false;

  const body: Record<string, unknown> = {
    model,
    messages: oneSystemMessageFirst(messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  // llama.cpp only exposes native tool calling when started with --jinja;
  // without tools we send no tool fields at all so plain chat is unaffected.
  if (options.tools?.length) {
    body.tools = options.tools;
    const choice = options.toolChoice ?? "auto";
    body.tool_choice = typeof choice === "string" ? choice : { type: "function", function: { name: choice.name } };
    // llama.cpp after b13562 tells the model about "none" and a named tool in
    // the last user message, hundreds of steps back in a long run: everything
    // after it would be read again, and once more on the next request. Builds
    // without the field ignore it. Only to a backend known to be local, as
    // `return_progress` is.
    if (choice !== "auto" && (provider.isDefault || (options.reportProgress && provider.preset === null))) body.prompt_hints = false;
  }
  // The preset check is a second lock behind the caller's: a named hosted API
  // never gets a field it would refuse, whatever the caller believed.
  if (options.reportProgress && provider.preset === null) body.return_progress = true;
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
  if (options.jsonSchema && provider.preset === null) {
    body.response_format = { type: "json_schema", json_schema: { name: options.jsonSchema.name, strict: true, schema: options.jsonSchema.schema } };
  }
  if (options.thinkingBudget && provider.preset === null) {
    body.thinking_budget_tokens = options.thinkingBudget.tokens;
    if (options.thinkingBudget.message !== undefined) body.reasoning_budget_message = options.thinkingBudget.message;
  }
  if (options.slotId !== undefined && provider.preset === null) body.id_slot = options.slotId;
  // Merged last but never over the fields above: none of them is a thinking
  // field, and thinkingFields only ever produces those.
  for (const [k, v] of Object.entries(options.thinking ?? {})) if (!(k in body)) body[k] = v;

  // Not the global fetch: see transport.ts for the 300-second cut-off it has.
  const response = await inferenceFetch(`${provider.apiBase}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...provider.headers,
      // Last, so a custom header can never displace it — the write path
      // refuses `authorization` too, and one of the two has to be the rule
      // rather than both being a convention.
      ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: options.signal,
    // A redirect would carry the Authorization header to wherever it points.
    redirect: "error",
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    // OpenAI-compatible backends (LM Studio, llama.cpp) wrap the real reason in
    // {"error":{"message":"..."}} — surface just that instead of the raw body,
    // so the client can show it directly rather than a JSON dump.
    let message = errText;
    let fields: BackendErrorFields | null = null;
    try {
      const parsed = JSON.parse(errText) as InferenceErrorResponse;
      fields = backendErrorFields(parsed);
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty (but present) message should still fall back to errText; ?? would keep the empty string instead.
      message = parsed.error?.message || errText;
    } catch {
      // Not JSON — use the raw text as-is.
    }
    // A rejected credential is the admin's problem, not the user's, and the
    // upstream wording ("Incorrect API key provided", "No auth credentials
    // found") tells whoever is reading the transcript nothing they can act on.
    // Replaced rather than appended to, so no part of the vendor's own text —
    // which may quote the key — reaches the conversation.
    if (!provider.isDefault && (response.status === 401 || response.status === 403)) {
      throw new Error(
        `The "${provider.name}" provider rejected this server's API key. Ask an admin to check it in Settings → Model providers.`,
      );
    }
    const text = redactSecrets(message || `Inference error ${String(response.status)}`, secretsOf(provider));
    // Longer than the model's context: the run offers a way out of this one.
    if (isContextOverflow(fields ?? { message })) throw new ContextOverflowError(text);
    if (isRefusal(response.status, message)) throw new RequestRefusedError(text);
    throw new Error(text);
  }

  if (!response.body) throw new Error("Inference response has no body");

  // undici types its body chunks as `any`; they are bytes.
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let buffer = "";
  let lastUsage: CompletionResult["usage"] | null = null;
  let lastTimings: LlamaTimings | null = null;
  let finishReason: string | null = null;
  const fragments = new Map<number, ToolCallFragment>();
  // When something of the reply last came. Comments and empty chunks keep the
  // connection, and the transport's own timeout with it, alive for good. Not
  // every backend tells of a tool call before all of it is written.
  const silenceMs = inferenceSilenceMs(!!options.tools?.length);
  let heardAt = Date.now();
  let processed = -1;

  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        // A connection lost mid-reply surfaces here, as undici's "terminated".
        throw inferenceNetworkError(err, options.signal);
      }
      const { done, value } = chunk;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      let heard = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data: ")) continue;
        const jsonStr = trimmed.slice(6);
        if (jsonStr === "[DONE]") continue;

        let parsed: StreamChunk;
        try {
          parsed = JSON.parse(jsonStr) as StreamChunk;
        } catch {
          continue; // partial or non-JSON keepalive
        }

        // Backends report failures mid-stream as an SSE error payload with a
        // 200 status (llama.cpp/LM Studio: `event: error` + {"error": …}).
        // Swallowing it would end the turn as a silent empty message.
        if (parsed.error) {
          const detail =
            typeof parsed.error === "string" ? parsed.error : (parsed.error.message ?? JSON.stringify(parsed.error));
          const text = redactSecrets(`Inference backend error: ${detail}`, secretsOf(provider));
          // A context filled mid-reply arrives this way from llama.cpp.
          if (isContextOverflow(backendErrorFields(parsed) ?? {})) throw new ContextOverflowError(text);
          throw new Error(text);
        }

        // Before anything else in the chunk, and deliberately not touching
        // ttftMs: a progress chunk also carries an empty assistant delta
        // (`content: null`), which is not output. Reported until a report says
        // the whole prompt is evaluated, and not after — llama.cpp's last one
        // can ride on the first token's chunk again, and "evaluating" after
        // the answer has begun would be false.
        //
        // Not "until output starts". A request whose last message is the
        // assistant's (a context-stage switch re-reading the conversation
        // ends on its last reply) is a prefill to llama.cpp, which echoes that
        // text back as content before it evaluates anything. Gated on output,
        // every report after the 0% one was dropped and the re-read sat at 0%
        // for its whole length.
        if (parsed.prompt_progress !== undefined && !promptEvaluated) {
          const progress = parsePromptProgress(parsed.prompt_progress);
          if (progress) {
            // The same report again is no more of the prompt read.
            if (progress.processed_tokens > processed) heard = true;
            processed = Math.max(processed, progress.processed_tokens);
            yield { type: "progress", progress };
            if (progress.processed_tokens >= progress.total_tokens) promptEvaluated = true;
          }
        }

        const choice = parsed.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (choice?.finish_reason || parsed.usage) heard = true;

        // Reasoning models (and llama.cpp with a reasoning template) stream
        // chain-of-thought separately from the answer.
        const delta = choice?.delta;
        // `reasoning_content` is llama.cpp's and LM Studio's spelling;
        // OpenRouter uses `reasoning` for the same thing. Neither backend
        // sends both, so taking whichever is present costs nothing.
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        if (typeof reasoning === "string" && reasoning.length > 0) {
          ttftMs ??= Date.now() - startTime;
          heard = true;
          yield { type: "thinking", content: reasoning };
        }

        if (delta?.content) {
          ttftMs ??= Date.now() - startTime;
          fullText += delta.content;
          heard = true;
          yield { type: "delta", content: delta.content };
        }

        // Tool calls arrive as fragments: the id and name land on the first
        // chunk for an index, the JSON arguments dribble in across many.
        if (Array.isArray(delta?.tool_calls)) {
          ttftMs ??= Date.now() - startTime;
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === "number" ? tc.index : 0;
            const cur = fragments.get(idx) ?? { id: "", name: "", args: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            const more = typeof tc.function?.arguments === "string" ? tc.function.arguments : "";
            cur.args += more;
            if (more || tc.id || tc.function?.name) heard = true;
            fragments.set(idx, cur);
            if (options.reportToolArgs && cur.name) yield { type: "tool_args", index: idx, tool: cur.name, content: more };
          }
        }

        // Some builds send a complete, non-streamed message instead.
        const message = choice?.message;
        if (Array.isArray(message?.tool_calls)) {
          heard = true;
          message.tool_calls.forEach((tc, i) => {
            fragments.set(i, {
              id: tc.id ?? "",
              name: tc.function?.name ?? "",
              args: typeof tc.function?.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments ?? {}),
            });
          });
        }
        if (typeof message?.content === "string" && message.content && !fullText) {
          fullText = message.content;
          heard = true;
          yield { type: "delta", content: message.content };
        }

        if (parsed.usage) lastUsage = parsed.usage;
        if (parsed.timings) lastTimings = parsed.timings;
      }
      // Read after the events were handed on: what their reader took is not
      // the backend's silence.
      if (heard) heardAt = Date.now();
      else if (Date.now() - heardAt >= silenceMs) {
        throw new Error("The model server kept the connection open but sent nothing of its reply, so the request was given up on.");
      }
    }
  } finally {
    // Cancel, not just release. Any early exit — a mid-stream SSE error, a
    // throw in the consumer's loop — otherwise leaves the request in flight:
    // undici pauses the socket on backpressure, a read-from stream is not
    // cancelled when it is garbage collected, and the only timeout left is
    // the hour-long ceiling. The backend would keep generating for nobody.
    // Cancelling a body that already finished is a no-op.
    await reader.cancel().catch(() => undefined);
  }

  const totalMs = Date.now() - startTime;
  if (lastTimings) lastTimings.total_ms = totalMs;

  const toolCalls: ToolCall[] = [...fragments.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, f]) => f.name)
    .map(([idx, f]) => ({
      id: f.id || `call_${String(idx)}_${Date.now().toString(36)}`,
      type: "function" as const,
      function: { name: f.name, arguments: f.args || "{}" },
    }));

  const usage = lastUsage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  // Prompt eval finishes right when the first token (reasoning or content)
  // comes back, so ttftMs is a reasonable stand-in for prompt-eval duration;
  // whatever's left of the total is generation.
  const genMs = ttftMs !== null ? totalMs - ttftMs : null;
  // No wall-clock fallback: see CompletionResult.promptTps.
  const promptTps = lastTimings?.prompt_per_second ?? null;
  const genTps =
    lastTimings?.predicted_per_second ??
    (genMs && genMs > 0 && usage.completion_tokens > 0 ? (usage.completion_tokens / genMs) * 1000 : null);

  yield {
    type: "done",
    result: {
      text: fullText,
      content: fullText,
      toolCalls,
      finishReason: finishReason ?? (toolCalls.length ? "tool_calls" : null),
      ttftMs,
      totalMs,
      usage,
      timings: lastTimings,
      // llama.cpp's figure first, then the OpenAI-shaped one a hosted provider
      // reports. Still null — never 0 — when neither is present: "the backend
      // does not report this" is a different fact from "nothing was cached",
      // and storing the second for the first is what pinned the stats screen
      // at a permanent 0% hit rate.
      cachedTokens: lastTimings?.cache_n ?? usage.prompt_tokens_details?.cached_tokens ?? null,
      promptTps,
      genTps,
    },
  };
}
