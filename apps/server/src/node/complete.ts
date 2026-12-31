/**
 * The node's side of a `complete` call (#371): check what the host asked for,
 * then run it through the node's own `streamCompletion` — the same path a
 * host model takes on a host (room is made, a model is loaded, a load failure
 * is explained), against the node's own router and models.
 *
 * The node does not trust the host. Everything in the request is re-checked
 * here, and only the shapes a real request has get through:
 * - the model is a bare id that is a downloaded, enabled model on this device
 *   (a `slug::` reference would reach a provider configured on this machine,
 *   with this machine's key);
 * - images are `data:` URLs only, so llama.cpp is never told to fetch an
 *   address on the device's own network;
 * - the thinking fields are the three request fields thinking levels use.
 * No conversation id and no slot id are taken: saved KV caches stay off for
 * device models (v1), and nobody else's prompt cache is written to this disk.
 */
import { parseModelRef } from "@loxaic/types";
import { MAX_THINKING_BUDGET_TOKENS, type ChatMessage, type ContentPart, type OpenAiTool, type StreamOptions } from "../inference/provider.ts";
import type { NodeErrorCode } from "./protocol.ts";

export class NodeRefusal extends Error {
  readonly code: NodeErrorCode;
  constructor(message: string, code: NodeErrorCode = "refused") {
    super(message);
    this.name = "NodeRefusal";
    this.code = code;
  }
}

const MAX_MESSAGES = 10_000;
const MAX_TOOLS = 512;
const MAX_BUDGET_MESSAGE = 1_000;
const THINKING_KEYS = new Set(["reasoning_effort", "chat_template_kwargs", "reasoning"]);

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function contentParts(raw: unknown): string | ContentPart[] {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) throw new NodeRefusal("A message's content is not text.");
  return raw.map((part): ContentPart => {
    if (!isObject(part)) throw new NodeRefusal("A message part is malformed.");
    if (part.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    if (part.type === "image_url" && isObject(part.image_url) && typeof part.image_url.url === "string") {
      if (!part.image_url.url.startsWith("data:image/")) {
        throw new NodeRefusal("This device only accepts images sent inline, not by address.");
      }
      return { type: "image_url", image_url: { url: part.image_url.url } };
    }
    throw new NodeRefusal("A message part is malformed.");
  });
}

function toolCalls(raw: unknown): Extract<ChatMessage, { role: "assistant" }>["tool_calls"] {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new NodeRefusal("A message's tool calls are malformed.");
  return raw.map((call) => {
    if (!isObject(call) || typeof call.id !== "string" || !isObject(call.function)) {
      throw new NodeRefusal("A tool call is malformed.");
    }
    const fn = call.function;
    if (typeof fn.name !== "string" || typeof fn.arguments !== "string") throw new NodeRefusal("A tool call is malformed.");
    return { id: call.id, type: "function" as const, function: { name: fn.name, arguments: fn.arguments } };
  });
}

export function checkMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) throw new NodeRefusal("The request has no messages.");
  return raw.map((m): ChatMessage => {
    if (!isObject(m)) throw new NodeRefusal("A message is malformed.");
    switch (m.role) {
      case "system":
        if (typeof m.content !== "string") throw new NodeRefusal("A system message is not text.");
        return { role: "system", content: m.content };
      case "user":
        return { role: "user", content: contentParts(m.content) };
      case "assistant": {
        if (m.content !== null && typeof m.content !== "string") throw new NodeRefusal("An assistant message is not text.");
        const calls = toolCalls(m.tool_calls);
        return calls ? { role: "assistant", content: m.content, tool_calls: calls } : { role: "assistant", content: m.content };
      }
      case "tool":
        if (typeof m.content !== "string" || typeof m.tool_call_id !== "string") throw new NodeRefusal("A tool result is malformed.");
        return typeof m.name === "string"
          ? { role: "tool", content: m.content, tool_call_id: m.tool_call_id, name: m.name }
          : { role: "tool", content: m.content, tool_call_id: m.tool_call_id };
      default:
        throw new NodeRefusal("A message has an unknown role.");
    }
  });
}

function checkTools(raw: unknown): OpenAiTool[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_TOOLS) throw new NodeRefusal("The tools are malformed.");
  return raw.map((t) => {
    if (!isObject(t) || t.type !== "function" || !isObject(t.function)) throw new NodeRefusal("A tool is malformed.");
    const fn = t.function;
    if (typeof fn.name !== "string" || typeof fn.description !== "string" || !isObject(fn.parameters)) {
      throw new NodeRefusal("A tool is malformed.");
    }
    return { type: "function", function: { name: fn.name, description: fn.description, parameters: fn.parameters } };
  });
}

export interface CheckedCompletion {
  model: string;
  messages: ChatMessage[];
  options: Omit<StreamOptions, "signal" | "conversationId" | "slotId">;
}

/** A host's `complete` params, checked; throws a `NodeRefusal` saying why not. */
export function checkCompleteParams(raw: unknown): CheckedCompletion {
  if (!isObject(raw)) throw new NodeRefusal("Malformed request.");
  const model = raw.model;
  if (typeof model !== "string" || model.length === 0 || model.length > 256) throw new NodeRefusal("Malformed request.");
  // Only this device's own models: never a provider configured here, and never
  // "whichever model comes first".
  if (parseModelRef(model).providerSlug !== null || model === "default") {
    throw new NodeRefusal(`"${model}" is not a model on this device.`, "unavailable");
  }
  const options: CheckedCompletion["options"] = {};
  const tools = checkTools(raw.tools);
  if (tools) options.tools = tools;
  if (raw.toolChoice !== undefined) {
    const choice = raw.toolChoice;
    if (choice === "auto" || choice === "none" || choice === "required") options.toolChoice = choice;
    else if (isObject(choice) && typeof choice.name === "string" && tools?.some((t) => t.function.name === choice.name)) options.toolChoice = { name: choice.name };
    else throw new NodeRefusal("Malformed request.");
  }
  if (raw.reportProgress !== undefined) options.reportProgress = raw.reportProgress === true;
  if (raw.reportToolArgs !== undefined) options.reportToolArgs = raw.reportToolArgs === true;
  if (raw.maxTokens !== undefined) {
    if (typeof raw.maxTokens !== "number" || !Number.isInteger(raw.maxTokens) || raw.maxTokens < 1) throw new NodeRefusal("Malformed request.");
    options.maxTokens = raw.maxTokens;
  }
  if (raw.jsonSchema !== undefined) {
    const js = raw.jsonSchema;
    if (!isObject(js) || typeof js.name !== "string" || !isObject(js.schema)) throw new NodeRefusal("Malformed request.");
    options.jsonSchema = { name: js.name, schema: js.schema };
  }
  if (raw.thinkingBudget !== undefined) {
    const budget = raw.thinkingBudget;
    if (!isObject(budget) || typeof budget.tokens !== "number" || !Number.isInteger(budget.tokens) || budget.tokens < 1 || budget.tokens > MAX_THINKING_BUDGET_TOKENS) throw new NodeRefusal("Malformed request.");
    if (budget.message !== undefined && (typeof budget.message !== "string" || budget.message.length > MAX_BUDGET_MESSAGE)) throw new NodeRefusal("Malformed request.");
    options.thinkingBudget = { tokens: budget.tokens, ...(budget.message !== undefined ? { message: budget.message } : {}) };
  }
  if (raw.thinking !== undefined) {
    if (!isObject(raw.thinking)) throw new NodeRefusal("Malformed request.");
    const thinking: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw.thinking)) {
      if (!THINKING_KEYS.has(k)) throw new NodeRefusal(`This device does not accept the request field "${k}".`);
      thinking[k] = v;
    }
    options.thinking = thinking;
  }
  return { model, messages: checkMessages(raw.messages), options };
}
