/**
 * `/v1/devices/:id/local-models/*` — a device's own Host Models screen,
 * through the host (#371).
 *
 * The device's owner manages its models from any of their clients: each
 * request is forwarded over the device's socket as an `admin` call, and the
 * device answers it with its own local-model routes, if its allowlist lets it
 * (node/admin-allowlist.ts). The answer comes back with the device's status
 * and body, so a client reads it exactly as it reads the host's own.
 *
 * Owner only: an admin can switch a device off, never manage the files on
 * someone's machine. Anyone else gets the same 404 a missing device gets.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate } from "../auth/middleware";
import { callNode, DeviceOfflineError, NodeCallError } from "../devices/registry.ts";
import { canManageDevice } from "../devices/policy.ts";
import { getDeviceRecord } from "../devices/store.ts";
import type { AdminParams, AdminResult } from "../node/protocol.ts";

const PREFIX = "/v1/devices/:id/local-models";
/** A forwarded request waits this long for the device. Downloads and loads
 * answer at once and are then polled, like the host's own. */
const FORWARD_TIMEOUT_MS = 60_000;
const NOT_FOUND = { error: "Device not found" } as const;

function queryOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === null || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

async function forward(request: FastifyRequest<{ Params: { id: string; "*"?: string } }>, reply: FastifyReply) {
  const userId = await authenticate(request, reply);
  const device = await getDeviceRecord(request.params.id);
  if (!device || !canManageDevice(device, userId)) return reply.code(404).send(NOT_FOUND);
  if (device.adminDisabled) {
    return reply.code(409).send({ error: `"${device.name}" was switched off by an admin.` });
  }
  const rest = request.params["*"];
  const params: AdminParams = {
    method: request.method as AdminParams["method"],
    path: rest ? `/${rest}` : "",
    query: queryOf(request.query),
    ...(request.body !== undefined ? { body: request.body } : {}),
  };
  try {
    const result = (await callNode(device.id, "admin", params, { timeoutMs: FORWARD_TIMEOUT_MS })) as AdminResult | null;
    const status = typeof result?.status === "number" && result.status >= 200 && result.status < 600 ? result.status : 502;
    return await reply.code(status).send(result?.body ?? null);
  } catch (err) {
    if (err instanceof DeviceOfflineError) return reply.code(409).send({ error: err.message });
    if (err instanceof NodeCallError) return reply.code(err.code === "refused" ? 403 : 502).send({ error: err.message });
    throw err;
  }
}

export function deviceLocalModelRoutes(app: FastifyInstance) {
  // No HEAD twin of the GETs: the device takes only these four methods, and
  // would refuse a forwarded HEAD as malformed.
  for (const method of ["GET", "POST", "PATCH", "DELETE"] as const) {
    app.route({ method, url: PREFIX, handler: forward, exposeHeadRoute: false });
    app.route({ method, url: `${PREFIX}/*`, handler: forward, exposeHeadRoute: false });
  }
}
