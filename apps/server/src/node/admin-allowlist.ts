/**
 * Which of its own local-model admin requests a device node accepts from the
 * host (#371). The host forwards them for the device's owner, but the node does
 * not trust the host: a compromised or malicious host must not be able to make
 * the owner's machine run a binary of its choosing, take process arguments, or
 * hold a credential that passed through the host.
 *
 * So, refused whatever their body:
 * - custom runtime builds (an arbitrary binary from an arbitrary URL);
 * - extra llama.cpp options, on the runtime or on a model (process arguments);
 * - the HuggingFace token (a credential);
 * - context stages (v1: a device's models have none).
 * Everything else is the ordinary download-and-run surface, and the routes
 * themselves validate every value as they do for a host's admin.
 */
import type { AdminParams } from "./protocol.ts";

const METHODS = new Set(["GET", "POST", "PATCH", "DELETE"]);

/** `METHOD path` → the body keys that request may carry, or `null` for no body
 * check (a GET, or a body the route itself fully validates). */
const ALLOWED = new Map<string, readonly string[] | null>([
  ["GET ", null],
  ["POST /runtime/restart", null],
  ["GET /runtime/versions", null],
  ["POST /runtime/versions/download", null],
  ["DELETE /runtime/versions", null],
  ["POST /runtime/select", null],
  ["POST /runtime/revert", null],
  ["GET /runtime/options", null],
  // `cpuAcknowledged` is the owner confirming the CPU warning, which the
  // settings route requires alongside `backend: "cpu"`; a boolean, not an
  // argument, path or credential.
  ["PATCH /settings", ["backend", "cpuAcknowledged", "devices", "modelsMax"]],
  ["GET /hf/search", null],
  ["GET /hf/mtp-heads", null],
  ["GET /hf/details", null],
  // The owner asking the device to measure a repo's quants where it has no
  // sandbox: the same say-so as on the host.
  ["POST /hf/measure", ["repo"]],
  ["POST /downloads", null],
  ["POST /pause", null],
  ["POST /resume", null],
  ["POST /cancel", null],
  ["PATCH /model", ["id", "enabled", "pinned", "displayName", "loadSettings"]],
  ["POST /model/load", null],
  ["POST /model/unload", null],
  ["POST /estimate", null],
  ["POST /model/mtp-head", null],
  ["DELETE /model/mtp-head", null],
  ["DELETE /model", null],
]);

/** What `select` may name: an official release only, never a custom build. */
function selectsOfficial(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return true;
  const kind = (body as Record<string, unknown>).kind;
  return kind === undefined || kind === "bundled" || kind === "official";
}

const MAX_QUERY_KEYS = 16;
const MAX_QUERY_VALUE = 1024;

export type AdminCheck =
  | { ok: true; method: AdminParams["method"]; path: string; query: Record<string, string>; body: unknown }
  | { ok: false; reason: string };

/** Check one forwarded request. The path must match an allowed route exactly
 * (no `..`, no prefixes), and a body only carry the keys that route allows. */
export function checkAdminRequest(raw: unknown): AdminCheck {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "Malformed request." };
  const p = raw as Record<string, unknown>;
  if (typeof p.method !== "string" || !METHODS.has(p.method)) return { ok: false, reason: "Malformed request." };
  if (typeof p.path !== "string") return { ok: false, reason: "Malformed request." };
  const method = p.method as AdminParams["method"];
  const key = `${method} ${p.path}`;
  if (!ALLOWED.has(key)) {
    return { ok: false, reason: "This device does not accept that change from the host. Make it on the device itself." };
  }
  const query: Record<string, string> = {};
  if (p.query !== undefined) {
    if (p.query === null || typeof p.query !== "object" || Array.isArray(p.query)) return { ok: false, reason: "Malformed request." };
    const entries = Object.entries(p.query as Record<string, unknown>);
    if (entries.length > MAX_QUERY_KEYS) return { ok: false, reason: "Malformed request." };
    for (const [k, v] of entries) {
      if (typeof v !== "string" || v.length > MAX_QUERY_VALUE) return { ok: false, reason: "Malformed request." };
      query[k] = v;
    }
  }
  const keys = ALLOWED.get(key) ?? null;
  if (keys && p.body !== undefined) {
    if (p.body === null || typeof p.body !== "object" || Array.isArray(p.body)) return { ok: false, reason: "Malformed request." };
    const refused = Object.keys(p.body).filter((k) => !keys.includes(k));
    if (refused.length > 0) {
      return { ok: false, reason: `This device does not accept ${refused.join(", ")} from the host. Change it on the device itself.` };
    }
  }
  if (key === "POST /runtime/select" && !selectsOfficial(p.body)) {
    return { ok: false, reason: "This device only runs official llama.cpp builds when asked through the host." };
  }
  return { ok: true, method, path: p.path, query, body: p.body };
}
