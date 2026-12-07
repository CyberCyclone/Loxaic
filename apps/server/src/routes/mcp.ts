import type { FastifyInstance } from "fastify";
import { and, db, eq, isUniqueViolation } from "@loxaic/db";
import { mcpServers } from "@loxaic/db/schema";
import { authenticate } from "../auth/middleware";
import { assertPublicUrl } from "../agent/executor.ts";
import { BUILTIN_CATALOG, catalogEntry } from "../mcp/catalog.ts";
import {
  closeServerClients,
  dropEntry,
  listServerTools,
  redactionsFor,
  type McpServerRow,
} from "../mcp/client-manager.ts";
import { reconcileTools, type ToolPolicies, type ToolPolicy } from "../mcp/change-detection.ts";
import {
  ADMIN_REQUIRED_CODE,
  ADMIN_REQUIRED_MESSAGE,
  McpAdminRequiredError,
  runsHostCommand,
  stdioPolicy,
} from "../mcp/host-commands.ts";
import { isValidSlug, namespaceTool } from "../mcp/naming.ts";
import { decryptSecrets, encryptSecrets, redact, secretKeys } from "../mcp/secrets.ts";
import { isAdmin } from "../streams/authz.ts";

async function findOwnedServer(id: string, userId: string) {
  return db.query.mcpServers.findFirst({
    where: and(eq(mcpServers.id, id), eq(mcpServers.ownerId, userId)),
  });
}

/** What the API exposes about a server row — never the secret blob. Rows are
 * only ever listed to their owner, so the caller's role is the owner's. */
function toApi(row: McpServerRow, ownerIsAdmin: boolean) {
  const { secrets, ...rest } = row;
  const blocked = stdioPolicy(row, ownerIsAdmin) === "admin_required" ? ADMIN_REQUIRED_CODE : null;
  return { ...rest, secretKeys: secretKeys(secrets), blocked };
}

function adminRequired(reply: { code(n: number): unknown }) {
  reply.code(403);
  return { error: ADMIN_REQUIRED_MESSAGE, code: ADMIN_REQUIRED_CODE };
}

/** The secret names a catalog row may hold: the ones its entry declares. A
 * null (clearing) is allowed for any name, so an older row can be tidied. */
function undeclaredSecret(patch: Record<string, unknown>, declared: readonly { env: string }[]): string | null {
  const allowed = new Set(declared.map((k) => k.env));
  return Object.entries(patch).find(([key, value]) => value !== null && !allowed.has(key))?.[0] ?? null;
}

/** Whether a stdio patch changes what the server runs. Compared against the
 * row rather than refused on sight: a form that sends every field back on a
 * rename must not read as an attempt to change the command. Both sides are
 * normalised the way the edit form normalises what it sends back (args trimmed,
 * empty ones dropped; env values as trimmed strings, in any key order). A
 * secret is part of the child's environment, so setting one changes it too. */
function changesLaunch(existing: McpServerRow, body: Record<string, unknown>): boolean {
  if (typeof body.command === "string" && body.command.trim() !== (existing.command ?? "").trim()) return true;
  if (Array.isArray(body.args) && !sameList(launchArgs(body.args), launchArgs(existing.args))) return true;
  const env = asOptionalRecord(body.env);
  if (env && !sameEnv(env, asOptionalRecord(existing.env) ?? {})) return true;
  const secrets = asOptionalRecord(body.secrets);
  if (secrets && Object.values(secrets).some((v) => typeof v === "string" && v.length > 0)) return true;
  return false;
}

function launchArgs(value: unknown): string[] {
  return Array.isArray(value) ? value.map((a) => String(a).trim()).filter(Boolean) : [];
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameEnv(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && String(a[k]).trim() === String(b[k]).trim())
  );
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Whether a server is on, by default, in each kind of conversation. */
const SURFACE_DEFAULT_KEYS = ["onInChat", "onInAgent", "onInRoutines"] as const;
type SurfaceDefaults = Partial<Record<(typeof SURFACE_DEFAULT_KEYS)[number], boolean>>;

/**
 * The per-kind defaults a create or update body asks for. Refused rather than
 * ignored when malformed, on both routes: a client that believed it turned
 * GitHub off for every chat must be told it did not.
 */
function readSurfaceDefaults(body: Record<string, unknown>): { error: string } | { values: SurfaceDefaults } {
  const values: SurfaceDefaults = {};
  for (const key of SURFACE_DEFAULT_KEYS) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return { error: `${key} must be true or false` };
    values[key] = value;
  }
  return { values };
}

/** Merge a secrets patch over the stored blob: string sets, null deletes. */
function mergeSecrets(existingBlob: string | null, patch: Record<string, unknown>): string | null {
  let merged: Record<string, string> = existingBlob ? decryptSecrets(existingBlob) : {};
  for (const [key, value] of Object.entries(patch)) {
    // A null clears the secret; rebuilt without the key rather than deleted,
    // since a computed `delete` is disallowed here.
    if (value === null) merged = Object.fromEntries(Object.entries(merged).filter(([k]) => k !== key));
    else if (typeof value === "string" && value.length > 0) merged[key] = value;
  }
  return Object.keys(merged).length > 0 ? encryptSecrets(merged) : null;
}

function sanitizePolicyPatch(existing: ToolPolicies, patch: Record<string, unknown>): ToolPolicies {
  const out: ToolPolicies = { ...existing };
  for (const [toolName, raw] of Object.entries(patch)) {
    const p = asOptionalRecord(raw);
    if (!p) continue;
    const prev: ToolPolicy = out[toolName] ?? { enabled: true, approval: "ask", readOnly: false };
    out[toolName] = {
      enabled: typeof p.enabled === "boolean" ? p.enabled : prev.enabled,
      approval: p.approval === "allow" ? "allow" : p.approval === "ask" ? "ask" : prev.approval,
      readOnly: typeof p.readOnly === "boolean" ? p.readOnly : prev.readOnly,
      // Re-saving a policy acknowledges the change badge.
      changed: false,
      missing: prev.missing,
    };
  }
  return out;
}

async function vetHttpUrl(rawUrl: string, allowPrivateNetwork: boolean): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return "url is not a valid URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "url must be http or https";
  if (!allowPrivateNetwork) {
    try {
      await assertPublicUrl(url);
    } catch (err) {
      return (err as Error).message;
    }
  }
  return null;
}

export function mcpRoutes(app: FastifyInstance) {
  app.get("/v1/mcp/servers", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const rows = await db.select().from(mcpServers).where(eq(mcpServers.ownerId, userId));
    const admin = await isAdmin(userId);
    return rows.map((row) => toApi(row, admin));
  });

  app.get("/v1/mcp/catalog", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const rows = await db.select().from(mcpServers).where(eq(mcpServers.ownerId, userId));
    const configured = new Set(rows.map((r) => r.builtinKey).filter(Boolean));
    return BUILTIN_CATALOG.map((entry) => ({
      key: entry.key,
      name: entry.name,
      slug: entry.slug,
      description: entry.description,
      transport: entry.transport,
      secretKeys: entry.secretKeys,
      configured: configured.has(entry.key),
    }));
  });

  app.post("/v1/mcp/servers", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const defaults = readSurfaceDefaults(body);
    if ("error" in defaults) {
      reply.code(400);
      return { error: defaults.error };
    }

    const admin = await isAdmin(userId);
    const secretsPatch = asOptionalRecord(body.secrets);
    let insert: Partial<typeof mcpServers.$inferInsert>;
    if (typeof body.builtinKey === "string") {
      const entry = catalogEntry(body.builtinKey);
      if (!entry) {
        reply.code(400);
        return { error: `Unknown builtin "${body.builtinKey}"` };
      }
      const undeclared = secretsPatch ? undeclaredSecret(secretsPatch, entry.secretKeys) : null;
      if (undeclared) {
        reply.code(400);
        return { error: `${entry.name} takes no secret named "${undeclared}"` };
      }
      insert = {
        name: entry.name,
        slug: entry.slug,
        transport: entry.transport,
        builtinKey: entry.key,
      };
    } else {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      const transport = body.transport;
      if (!name) {
        reply.code(400);
        return { error: "name is required" };
      }
      if (!isValidSlug(slug)) {
        reply.code(400);
        return { error: "slug must match [a-z0-9][a-z0-9-]{0,31} and not be a builtin tool name" };
      }
      if (transport !== "stdio" && transport !== "http") {
        reply.code(400);
        return { error: "transport must be 'stdio' or 'http'" };
      }
      const allowPrivateNetwork = body.allowPrivateNetwork === true;
      if (transport === "stdio") {
        if (!admin) return adminRequired(reply);
        if (typeof body.command !== "string" || !body.command.trim()) {
          reply.code(400);
          return { error: "command is required for stdio servers" };
        }
      } else {
        if (typeof body.url !== "string" || !body.url.trim()) {
          reply.code(400);
          return { error: "url is required for http servers" };
        }
        const urlError = await vetHttpUrl(body.url, allowPrivateNetwork);
        if (urlError) {
          reply.code(400);
          return { error: urlError, ssrf: true };
        }
      }
      insert = {
        name,
        slug,
        transport,
        command: typeof body.command === "string" ? body.command.trim() : null,
        args: Array.isArray(body.args) ? body.args.map(String) : null,
        url: typeof body.url === "string" ? body.url.trim() : null,
        headers: asOptionalRecord(body.headers) ?? null,
        env: asOptionalRecord(body.env) ?? null,
        allowPrivateNetwork,
      };
    }

    const [row] = await db
      .insert(mcpServers)
      .values({
        ...insert,
        ...defaults.values,
        ownerId: userId,
        secrets: secretsPatch ? mergeSecrets(null, secretsPatch) : null,
        enabled: body.enabled !== false,
      } as typeof mcpServers.$inferInsert)
      .returning()
      // Drizzle's `.returning()` type doesn't reflect that the duplicate-slug
      // catch below yields zero rows — cast to what actually comes back.
      .catch((err: unknown) => {
        if (isUniqueViolation(err, "mcp_servers_owner_slug_idx")) {
          return [];
        }
        throw err;
      }) as (typeof mcpServers.$inferSelect | undefined)[];
    if (!row) {
      reply.code(409);
      return { error: "A server with that slug already exists" };
    }
    return toApi(row, admin);
  });

  app.patch<{ Params: { id: string } }>("/v1/mcp/servers/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const existing = await findOwnedServer(request.params.id, userId);
    if (!existing) {
      reply.code(404);
      return { error: "Not found" };
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patch: Partial<typeof mcpServers.$inferInsert> = {};

    const defaults = readSurfaceDefaults(body);
    if ("error" in defaults) {
      reply.code(400);
      return { error: defaults.error };
    }

    const admin = await isAdmin(userId);
    // A non-admin keeps every control over their own stdio row except what
    // makes it run: they can rename it, set its tools, switch it off and
    // delete it, but not switch it on or change its command, env or secrets.
    // What they send back unchanged is not written either, so the form's
    // trimming never rewrites what an admin set.
    const launchFrozen = runsHostCommand(existing) && !admin;
    if (launchFrozen) {
      if ((body.enabled === true && !existing.enabled) || changesLaunch(existing, body)) return adminRequired(reply);
    }
    const catalog = existing.builtinKey ? catalogEntry(existing.builtinKey) : undefined;
    if (catalog) {
      // An empty one is what an edit form sends back; it clears the column.
      const env = asOptionalRecord(body.env);
      if (env && Object.keys(env).length > 0) {
        reply.code(400);
        return { error: `${catalog.name} takes no environment variables` };
      }
      const secretsBody = asOptionalRecord(body.secrets);
      const undeclared = secretsBody ? undeclaredSecret(secretsBody, catalog.secretKeys) : null;
      if (undeclared) {
        reply.code(400);
        return { error: `${catalog.name} takes no secret named "${undeclared}"` };
      }
    }

    if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
    if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
    Object.assign(patch, defaults.values);
    if (!launchFrozen) {
      if (typeof body.command === "string" && existing.builtinKey === null) patch.command = body.command.trim();
      if (Array.isArray(body.args) && existing.builtinKey === null) patch.args = body.args.map(String);
      if (asOptionalRecord(body.env)) patch.env = asOptionalRecord(body.env);
    }
    if (asOptionalRecord(body.headers)) patch.headers = asOptionalRecord(body.headers);

    const allowPrivateNetwork =
      typeof body.allowPrivateNetwork === "boolean" ? body.allowPrivateNetwork : existing.allowPrivateNetwork;
    if (typeof body.allowPrivateNetwork === "boolean") patch.allowPrivateNetwork = body.allowPrivateNetwork;
    if (typeof body.url === "string" && existing.transport === "http") {
      const urlError = await vetHttpUrl(body.url, allowPrivateNetwork);
      if (urlError) {
        reply.code(400);
        return { error: urlError, ssrf: true };
      }
      patch.url = body.url.trim();
    } else if (body.allowPrivateNetwork === false && existing.url) {
      const urlError = await vetHttpUrl(existing.url, false);
      if (urlError) {
        reply.code(400);
        return { error: urlError, ssrf: true };
      }
    }

    const secretsPatch = asOptionalRecord(body.secrets);
    if (secretsPatch) patch.secrets = mergeSecrets(existing.secrets, secretsPatch);

    const policyPatch = asOptionalRecord(body.toolPolicies);
    if (policyPatch) {
      patch.toolPolicies = sanitizePolicyPatch(existing.toolPolicies ?? {}, policyPatch);
    }

    // Any config change invalidates cached connections via the updatedAt stamp.
    // Not a change that is only per-kind defaults: those decide whether a
    // connected server is offered, which the registry reads from the row, so
    // restamping would respawn a stdio child and skip the connect-failure
    // cache for nothing — three times over on the /mcp screen's three switches.
    const touchesConnection = Object.keys(patch).some(
      (key) => !(SURFACE_DEFAULT_KEYS as readonly string[]).includes(key),
    );
    if (touchesConnection || Object.keys(patch).length === 0) patch.updatedAt = new Date();
    const [updated] = await db.update(mcpServers).set(patch).where(eq(mcpServers.id, existing.id)).returning();
    if (touchesConnection) await closeServerClients(existing.id);
    return toApi(updated, admin);
  });

  app.delete<{ Params: { id: string } }>("/v1/mcp/servers/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const existing = await findOwnedServer(request.params.id, userId);
    if (!existing) {
      reply.code(404);
      return { error: "Not found" };
    }
    // Hard delete, unlike routines' soft-disable: stored credentials must not
    // outlive the user's intent to remove the server.
    await closeServerClients(existing.id);
    await db.delete(mcpServers).where(eq(mcpServers.id, existing.id));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/v1/mcp/servers/:id/test", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const existing = await findOwnedServer(request.params.id, userId);
    if (!existing) {
      reply.code(404);
      return { error: "Not found" };
    }

    // Force a fresh connect + listing rather than serving a cached tool list.
    await dropEntry(userId, existing.id);
    try {
      const tools = await listServerTools(userId, existing);
      const reconciled = reconcileTools(
        {
          toolPolicies: existing.toolPolicies ?? {},
          knownTools: existing.knownTools ?? {},
        },
        tools,
      );
      await db
        .update(mcpServers)
        .set({ toolPolicies: reconciled.toolPolicies, knownTools: reconciled.knownTools })
        .where(eq(mcpServers.id, existing.id));

      return {
        ok: true,
        changedTools: reconciled.changedTools,
        tools: tools.map((t) => ({
          name: t.name,
          namespacedName: namespaceTool(existing.slug, t.name),
          description: t.description,
          annotations: t.annotations ?? null,
          policy: reconciled.toolPolicies[t.name],
        })),
      };
    } catch (err) {
      if (err instanceof McpAdminRequiredError) return { ok: false, error: err.message, code: err.code };
      return { ok: false, error: redact((err as Error).message, redactionsFor(existing)) };
    }
  });
}
