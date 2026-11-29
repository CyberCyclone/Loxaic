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

/** A node failure as it crosses to the host: the message, and a code where the
 * host acts on it rather than only showing it. */
export function toNodeFailure(err: unknown, signal: AbortSignal): NodeCallFailure {
  if (err instanceof NodeCallFailure) return err;
  if (signal.aborted || (err instanceof Error && err.name === "AbortError")) return new NodeCallFailure("Cancelled.", "aborted");
  if (err instanceof NodeRefusal) return new NodeCallFailure(err.message, err.code);
  if (err instanceof ContextOverflowError) return new NodeCallFailure(err.message, "context_overflow");
  if (err instanceof ModelRefError) {
    const code: NodeErrorCode =
      err.code === "local_model_no_room" ? "no_room" : err.code === "local_model_unavailable" || err.code === "no_local_model" ? "unavailable" : "refused";
    return new NodeCallFailure(err.message, code);
  }
  return new NodeCallFailure(err instanceof Error ? err.message : String(err));
}

export interface NodeService {
  handle(method: NodeMethod, params: unknown, signal: AbortSignal, onChunk: (event: unknown) => void): Promise<unknown>;
}

export function createNodeService(deps: {
  admin: FastifyInstance;
  secret: string;
  /** How many completions this node runs at once; one more waits on the
   * router, and beyond that the node answers "busy". */
  slots: () => number | null;
}): NodeService {
  let running = 0;

  async function complete(params: unknown, signal: AbortSignal, onChunk: (event: unknown) => void): Promise<null> {
    const checked = checkCompleteParams(params);
    if (running >= (deps.slots() ?? 1) + 1) {
      throw new NodeCallFailure("This device is answering as many requests as it can. Try again shortly.", "busy");
    }
    running += 1;
    try {
      for await (const event of streamCompletion(checked.model, checked.messages, { ...checked.options, signal })) {
        onChunk(event);
      }
      return null;
    } finally {
      running -= 1;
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
