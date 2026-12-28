/**
 * What a device node does with each call from the host (#371): `complete`
 * runs one model request through the node's own `streamCompletion`; `admin`
 * runs one of its local-model admin routes, if the allowlist lets it.
 */
import type { FastifyInstance } from "fastify";
import { NODE_CALLER_HEADER } from "../auth/middleware";
import { ContextOverflowError } from "../inference/context-overflow.ts";
import { streamCompletion } from "../inference/provider.ts";
import { ModelRefError } from "../inference/providers.ts";
import { RequestRefusedError } from "../inference/request-refused.ts";
import { RouterUnavailableError, runtimeView } from "../llama/router.ts";
import { checkAdminRequest } from "./admin-allowlist.ts";
import { checkCompleteParams, NodeRefusal } from "./complete.ts";
import type { AdminResult, NodeErrorCode, NodeMethod } from "./protocol.ts";

export class NodeCallFailure extends Error {
  readonly code: NodeErrorCode | undefined;
  constructor(message: string, code?: NodeErrorCode) {
    super(message);
    this.name = "NodeCallFailure";
    this.code = code;
  }
}

/**
 * Why this device's llama.cpp is not running, for its owner on another machine.
 * Not the server's own sentence, which sends "an admin" to "Settings > Host
 * models" — on a device the owner is the one to act, on the device's own
 * Manage models screen, and the runtime's recorded reason is what they need.
 */
export function deviceRuntimeLine(view: { state: string; reason: string | null }): string {
  if (view.state === "installing" || view.state === "starting") return "its llama.cpp is still starting. Try again in a moment.";
  const reason = view.reason?.trim();
  return reason ? `its llama.cpp isn't running (${reason.replace(/[.\s]+$/, "")}).` : "its llama.cpp isn't running.";
}

/** A node failure as it crosses to the host: the message, and a code where the
 * host acts on it rather than only showing it. */
export function toNodeFailure(err: unknown, signal: AbortSignal): NodeCallFailure {
  if (err instanceof NodeCallFailure) return err;
  if (signal.aborted || (err instanceof Error && err.name === "AbortError")) return new NodeCallFailure("Cancelled.", "aborted");
  if (err instanceof NodeRefusal) return new NodeCallFailure(err.message, err.code);
  if (err instanceof ContextOverflowError) return new NodeCallFailure(err.message, "context_overflow");
  if (err instanceof RequestRefusedError) return new NodeCallFailure(err.message, "refused");
  if (err instanceof RouterUnavailableError) return new NodeCallFailure(deviceRuntimeLine(runtimeView()), "runtime_down");
  if (err instanceof ModelRefError) {
    const code: NodeErrorCode =
      err.code === "local_model_no_room" ? "no_room" : err.code === "local_model_unavailable" || err.code === "no_local_model" ? "unavailable" : "refused";
    return new NodeCallFailure(err.message, code);
  }
  return new NodeCallFailure(err instanceof Error ? err.message : String(err));
}

/**
 * Whether the node takes one more completion on `model`, given the completions
 * in flight by model and the counts it told the host (`slots`: null when it
 * could not say, which the host reads as 1). The host keeps one model's runs
 * on the device at a time (scheduler `admissible`); the node does not trust it
 * to, so it holds:
 * - each model to its own slots plus one: one more waits on the router;
 * - the whole device to `ceiling` plus one, `ceiling` being the highest count
 *   it told the host for any model, which is the most an honest host has in
 *   flight at once;
 * - at most two models at once: the host's, and the one before it while a
 *   stopped run's completion is still being cancelled here after the host has
 *   let it go. More would have the router load models side by side.
 * Past any of these the node answers "busy".
 */
export function nodeAdmits(
  running: ReadonlyMap<string, number>,
  model: string,
  slots: (model: string) => number | null,
  ceiling: number,
): boolean {
  const own = running.get(model) ?? 0;
  if (own >= (slots(model) ?? 1) + 1) return false;
  if (own === 0 && running.size >= 2) return false;
  let total = 0;
  for (const n of running.values()) total += n;
  return total < ceiling + 1;
}

export interface NodeService {
  handle(method: NodeMethod, params: unknown, signal: AbortSignal, onChunk: (event: unknown) => void): Promise<unknown>;
}

export function createNodeService(deps: {
  admin: FastifyInstance;
  secret: string;
  /** How many completions this node runs at once on a model, as it told the
   * host; null when it could not say. */
  slots: (model: string) => number | null;
  /** The highest of those counts across its models (`highestSlots`): what the
   * whole device is held to. */
  ceiling: () => number;
}): NodeService {
  /** Completions in flight, by model: each model held to its own slots, the
   * device to the highest of them (`nodeAdmits`). */
  const running = new Map<string, number>();

  async function complete(params: unknown, signal: AbortSignal, onChunk: (event: unknown) => void): Promise<null> {
    const checked = checkCompleteParams(params);
    const model = checked.model;
    if (!nodeAdmits(running, model, deps.slots, deps.ceiling())) {
      throw new NodeCallFailure("This device is answering as many requests as it can. Try again shortly.", "busy");
    }
    running.set(model, (running.get(model) ?? 0) + 1);
    try {
      for await (const event of streamCompletion(model, checked.messages, { ...checked.options, signal })) {
        onChunk(event);
      }
      return null;
    } finally {
      const left = (running.get(model) ?? 1) - 1;
      if (left > 0) running.set(model, left);
      else running.delete(model);
    }
  }

  async function admin(params: unknown): Promise<AdminResult> {
    const check = checkAdminRequest(params);
    if (!check.ok) throw new NodeCallFailure(check.reason, "refused");
    const search = new URLSearchParams(check.query).toString();
    const res = await deps.admin.inject({
      method: check.method,
      url: `/v1/admin/local-models${check.path}${search ? `?${search}` : ""}`,
      headers: { [NODE_CALLER_HEADER]: deps.secret },
      ...(check.body !== undefined ? { payload: check.body as Record<string, unknown> } : {}),
    });
    let body: unknown = null;
    try {
      body = res.body ? JSON.parse(res.body) : null;
    } catch {
      body = { error: "The device answered with something that is not JSON." };
    }
    return { status: res.statusCode, body };
  }

  return {
    async handle(method, params, signal, onChunk) {
      try {
        // Compared as a string: the method is the host's claim, whatever
        // the type says.
        const name: string = method;
        if (name === "complete") return await complete(params, signal, onChunk);
        if (name === "admin") return await admin(params);
        throw new NodeCallFailure("Unknown call.", "refused");
      } catch (err) {
        throw toNodeFailure(err, signal);
      }
    },
  };
}
