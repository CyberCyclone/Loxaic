import type { FastifyInstance } from "fastify";
import { db, eq } from "@loxaic/db";
import { user } from "@loxaic/db/schema";
import { authenticate } from "../auth/middleware";
import { INVISIBLE_CHARS } from "@loxaic/types";

export const MAX_ACCOUNT_NAME_CHARS = 80;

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
  if (INVISIBLE_CHARS.test(name)) return { error: "name cannot contain control or invisible formatting characters" };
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
