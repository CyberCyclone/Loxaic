/**
 * A model request to a user's device (#371): sent over the device's socket as
 * a `complete` call, answered by the device's own `streamCompletion` as a
 * stream of the same `StreamEvent`s a host model produces.
 *
 * What comes back is a claim — the device is its owner's computer, and a
 * shared device answers other people's conversations — so each event is held
 * to its shape before anything reads it (`checkStreamEvent`), and anything
 * else ends the request. A device's failure comes back as the error class the
 * engine acts on: a context overflow compacts, a missing model or no room is
 * a refusal, and a device that drops is "not connected".
 */
import type { PromptProgress } from "@loxaic/types";
import { DeviceOfflineError, NodeCallError, streamNodeCall } from "../devices/registry.ts";
import type { CompleteParams } from "../node/protocol.ts";
import { ContextOverflowError } from "./context-overflow.ts";
import { RequestRefusedError } from "./request-refused.ts";
import { inferenceSilenceMs } from "./transport.ts";
import type { ChatMessage, CompletionResult, LlamaTimings, StreamEvent, StreamOptions, ToolCall } from "./provider.ts";
import { ModelRefError, type ResolvedProvider } from "./providers.ts";

/** The largest piece of text one event may carry. A reply is many events. */
const MAX_EVENT_TEXT = 1024 * 1024;
const MAX_TOOL_CALLS = 128;

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function text(v: unknown, max = MAX_EVENT_TEXT): string | null {
  return typeof v === "string" && v.length <= max ? v : null;
}

function checkProgress(raw: unknown): PromptProgress | null {
  if (!isObject(raw)) return null;
  const total = count(raw.total_tokens);
  const cached = count(raw.cached_tokens);
  const processed = count(raw.processed_tokens);
  const elapsed = count(raw.elapsed_ms);
  if (total === null || cached === null || processed === null || elapsed === null) return null;
  const remaining = raw.remaining_ms === null ? null : count(raw.remaining_ms);
  if (remaining === null && raw.remaining_ms !== null) return null;
  // Built from the checked values alone: this reaches every viewer of the
  // conversation, and nothing else the device sent may ride along.
  return { total_tokens: total, cached_tokens: cached, processed_tokens: processed, elapsed_ms: elapsed, remaining_ms: remaining };
}

function checkToolCalls(raw: unknown): ToolCall[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_TOOL_CALLS) return null;
  const out: ToolCall[] = [];
  for (const c of raw) {
    if (!isObject(c) || typeof c.id !== "string" || !isObject(c.function)) return null;
    const name = text(c.function.name, 256);
    const args = text(c.function.arguments);
    if (name === null || args === null) return null;
    out.push({ id: c.id.slice(0, 256), type: "function", function: { name, arguments: args } });
  }
  return out;
}

function checkTimings(raw: unknown): LlamaTimings | null {
  if (!isObject(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = count(v);
    if (n !== null) out[k] = n;
  }
  const required = ["prompt_n", "prompt_ms", "prompt_per_token_ms", "prompt_per_second", "predicted_n", "predicted_ms", "predicted_per_token_ms", "predicted_per_second"];
  return required.every((k) => k in out) ? (out as unknown as LlamaTimings) : null;
}

function checkResult(raw: unknown): CompletionResult | null {
  if (!isObject(raw) || !isObject(raw.usage)) return null;
  const content = text(raw.content, 64 * MAX_EVENT_TEXT);
  const fullText = text(raw.text, 64 * MAX_EVENT_TEXT);
  const toolCalls = checkToolCalls(raw.toolCalls);
  const totalMs = count(raw.totalMs);
  const usage = raw.usage;
  const prompt = count(usage.prompt_tokens);
  const completion = count(usage.completion_tokens);
  const total = count(usage.total_tokens);
  if (content === null || fullText === null || toolCalls === null || totalMs === null || prompt === null || completion === null || total === null) {
    return null;
  }
  const details = isObject(usage.prompt_tokens_details) ? count(usage.prompt_tokens_details.cached_tokens) : null;
  return {
    text: fullText,
    content,
    toolCalls,
    finishReason: typeof raw.finishReason === "string" ? raw.finishReason.slice(0, 64) : null,
    ttftMs: count(raw.ttftMs),
    totalMs,
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: total,
      ...(details !== null ? { prompt_tokens_details: { cached_tokens: details } } : {}),
    },
    timings: raw.timings === null ? null : checkTimings(raw.timings),
    cachedTokens: count(raw.cachedTokens),
    promptTps: count(raw.promptTps),
    genTps: count(raw.genTps),
  };
}

/**
 * One event from a device, checked; null when it is not one a host model
 * could produce. `cache` events are not accepted: a device never restores a
 * saved KV cache (#371, v1), so one could only be invented.
 */
export function checkStreamEvent(raw: unknown): StreamEvent | null {
  if (!isObject(raw)) return null;
  switch (raw.type) {
    case "delta":
    case "thinking": {
      const content = text(raw.content);
      return content === null ? null : { type: raw.type, content };
    }
    case "tool_args": {
      const content = text(raw.content);
      // As long as `checkToolCalls` lets the finished call's name be.
      const tool = text(raw.tool, 256);
      const index = count(raw.index);
      return content === null || tool === null || index === null || !Number.isInteger(index) || index >= MAX_TOOL_CALLS ? null : { type: "tool_args", index, tool, content };
    }
    case "progress": {
      const progress = checkProgress(raw.progress);
      return progress ? { type: "progress", progress } : null;
    }
    case "done": {
      const result = checkResult(raw.result);
      return result ? { type: "done", result } : null;
    }
    default:
      return null;
  }
}

/** The request as the device is sent it: never a conversation id or a slot. */
export function completeParams(upstreamModel: string, messages: ChatMessage[], options: StreamOptions): CompleteParams {
  return {
    model: upstreamModel,
    messages,
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
    ...(options.reportProgress ? { reportProgress: true } : {}),
    ...(options.reportToolArgs ? { reportToolArgs: true } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.jsonSchema ? { jsonSchema: options.jsonSchema } : {}),
    ...(options.thinkingBudget ? { thinkingBudget: options.thinkingBudget } : {}),
    ...(options.thinking && Object.keys(options.thinking).length > 0 ? { thinking: options.thinking } : {}),
  };
}

/** A device's failure as the error the engine acts on. Only a Stop on this
 * side is an AbortError (which the engine reads as the person stopping): a
 * device that cancels on its own is a failure, said as one. */
export function deviceError(err: unknown, provider: ResolvedProvider, signal?: AbortSignal): Error {
  if (err instanceof Error && err.name === "AbortError") return err;
  if (err instanceof DeviceOfflineError) return err;
  if (err instanceof NodeCallError) {
    switch (err.code) {
      case "context_overflow":
        return new ContextOverflowError(err.message);
      case "no_room":
        // Not `local_model_no_room`: that one tells the person to have an
        // admin unpin a host model, and this is the device's own memory.
        return new ModelRefError(`"${provider.name}": ${err.message}`, "device_no_room");
      case "unavailable":
        return new ModelRefError(err.message, "device_offline");
      case "aborted":
        if (signal?.aborted) return Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
        return new Error(`"${provider.name}" stopped the reply on its side.`);
      case "refused":
        return new RequestRefusedError(err.message);
      case "runtime_down":
        return new Error(`"${provider.name}" can't run models right now: ${err.message} Restart it from Settings › Devices › Manage models.`);
      case "busy":
        return new Error(`"${provider.name}" is busy answering other requests. Try again shortly.`);
      default:
        return new Error(err.message);
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

export async function* deviceStream(
  provider: ResolvedProvider,
  upstreamModel: string,
  messages: ChatMessage[],
  options: StreamOptions,
): AsyncGenerator<StreamEvent, void, unknown> {
  if (!provider.deviceId) throw new Error("Not a device provider");
  let finished = false;
  // How much of each call has come: the finished reply is held to as much
  // (`checkToolCalls`), but only once all of it has been kept.
  const args = new Map<number, number>();
  try {
    // When something of the reply last came, as in `liveStream`: an event with
    // nothing in it is the connection and not the model. A call being written
    // can be silence too: an older build passes none of it on, and a newer one
    // only what its own llama.cpp tells of.
    let heardAt = Date.now();
    let processed = -1;
    const silence = { ms: inferenceSilenceMs(!!options.tools?.length), heardAt: () => heardAt };
    const stream = streamNodeCall(provider.deviceId, "complete", completeParams(upstreamModel, messages, options), options.signal, silence);
    for await (const raw of stream) {
      const event = checkStreamEvent(raw);
      // Nothing follows a reply's `done`: more text, or a second result,
      // would be appended to or replace one already accepted.
      if (!event || finished) throw new Error(`"${provider.name}" sent something that is not part of a reply.`);
      let heard = event.type === "done";
      if (event.type === "delta" || event.type === "thinking") heard = event.content !== "";
      else if (event.type === "progress") {
        heard = event.progress.processed_tokens > processed;
        processed = Math.max(processed, event.progress.processed_tokens);
      } else if (event.type === "tool_args") {
        heard = event.content !== "" || !args.has(event.index);
        const sent = (args.get(event.index) ?? 0) + event.content.length;
        if (sent > MAX_EVENT_TEXT) throw new Error(`"${provider.name}" sent a tool call that is too long.`);
        args.set(event.index, sent);
      }
      if (event.type === "done") finished = true;
      yield event;
      // Read after the event was handed on, whose reader may take a while.
      if (heard) heardAt = Date.now();
    }
  } catch (err) {
    throw deviceError(err, provider, options.signal);
  }
  if (!finished) throw new Error(`"${provider.name}" ended the reply before it was finished.`);
}
