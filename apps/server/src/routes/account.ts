import type { FastifyInstance } from "fastify";
import { db, eq } from "@loxaic/db";
import { user } from "@loxaic/db/schema";
import { authenticate } from "../auth/middleware";

export const MAX_ACCOUNT_NAME_CHARS = 80;

/**
 * What a name others see may not hold: control characters (C0, DEL, C1), the
 * bidi controls that reverse or isolate text, zero-width spaces and word
 * joiners that hide it, the BOM, and the line and paragraph separators. Not
 * U+200C or U+200D (zero-width non-joiner and joiner): scripts and emoji
 * sequences need them, and they hide nothing a plain space could not.
 */
const HIDDEN_CHARS = /[\p{Cc}\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u2028\u2029]/u;

/**
 * A display name as typed: trimmed, or the reason it can't be used. Control
 * characters are refused rather than stripped, so what is stored is exactly
 * what the person sees they typed.
 */
export function parseAccountName(value: unknown): { name: string } | { error: string } {
  if (typeof value !== "string") return { error: "name must be a string" };
  const name = value.trim();
  if (name.length === 0) return { error: "name cannot be empty" };
  if (name.length > MAX_ACCOUNT_NAME_CHARS) return { error: `name must be at most ${String(MAX_ACCOUNT_NAME_CHARS)} characters` };
  if (HIDDEN_CHARS.test(name)) return { error: "name cannot contain control or invisible formatting characters" };
  return { name };
}

/**
 * The account's own details that its owner may change. Only the display name
 * for now: it used to be a per-device setting, so the same person showed
 * under a different name on each device they used.
 */
export function accountRoutes(app: FastifyInstance) {
  app.patch("/v1/account", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const body = (request.body ?? {}) as { name?: unknown };
    const parsed = parseAccountName(body.name);
    if ("error" in parsed) {
      reply.code(400);
      return parsed;
    }
    const rows = await db
      .update(user)
      .set({ name: parsed.name, updatedAt: new Date() })
      .where(eq(user.id, userId))
      .returning({ name: user.name });
    const row = rows.at(0);
    // Deleted between authenticating and the update.
    if (!row) {
      reply.code(404);
      return { error: "account not found" };
    }
    return { name: row.name };
  });
}
