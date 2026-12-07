import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import Fastify from "fastify";
import { db, eq, inArray } from "@loxaic/db";
import { mcpServers, user } from "@loxaic/db/schema";

process.env.MCP_ENCRYPTION_KEY ??= "mcp-routes-test-key";

/**
 * `/v1/mcp/*`: the built-in catalog and per-kind defaults. Auth is stubbed,
 * the database is real (same shape as github.test.ts).
 */
const currentUser = { id: "" };
vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve(currentUser.id),
}));

// Wrapped, not replaced: counts how often an edit drops a server's live
// connections, which a change to its per-kind defaults must not do.
const closeServerClients = vi.hoisted(() => vi.fn());
vi.mock("../../mcp/client-manager.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../mcp/client-manager.ts")>();
  return {
    ...real,
    closeServerClients: (id: string) => {
      closeServerClients(id);
      return real.closeServerClients(id);
    },
  };
});

const { mcpRoutes } = await import("../mcp.ts");

// An admin, because most of these suites add stdio servers; `memberId` is the
// ordinary user the host-command rules are about.
const userId = `test-mcp-routes-${uuid()}`;
const memberId = `test-mcp-routes-member-${uuid()}`;
const app = Fastify();
mcpRoutes(app);

beforeAll(async () => {
  await app.ready();
  const now = new Date();
  await db.insert(user).values([
    { id: userId, name: "MCP Routes Test", email: `${userId}@example.test`, emailVerified: true, role: "admin", createdAt: now, updatedAt: now },
    { id: memberId, name: "MCP Member", email: `${memberId}@example.test`, emailVerified: true, role: "user", createdAt: now, updatedAt: now },
  ]);
});

beforeEach(() => {
  currentUser.id = userId;
});

afterEach(async () => {
  await db.delete(mcpServers).where(inArray(mcpServers.ownerId, [userId, memberId]));
});

afterAll(async () => {
  await db.delete(user).where(inArray(user.id, [userId, memberId]));
  await app.close();
});


describe("the catalog", () => {
  it("offers no GitHub server, and refuses one by its old key", async () => {
    // GitHub is reached with git and gh through the egress proxy (egress/).
    const catalog = await app.inject({ method: "GET", url: "/v1/mcp/catalog" });
    expect(catalog.json<{ key: string }[]>().map((e) => e.key)).not.toContain("github");
    const res = await app.inject({ method: "POST", url: "/v1/mcp/servers", payload: { builtinKey: "github" } });
    expect(res.statusCode).toBe(400);
  });

  it("stores no launch for a catalog server: its path changes with the package version", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/mcp/servers", payload: { builtinKey: "brave" } });
    expect(res.statusCode).toBe(200);
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, res.json<{ id: string }>().id) });
    expect(row).toMatchObject({ builtinKey: "brave", transport: "stdio", command: null, args: null });
  });
});

describe("per-kind defaults", () => {
  async function stdioServer(): Promise<string> {
    const [row] = await db
      .insert(mcpServers)
      .values({ ownerId: userId, name: "Plain", slug: `plain-${uuid().slice(0, 8)}`, transport: "stdio", command: "true" })
      .returning();
    return row.id;
  }

  it("starts on everywhere", async () => {
    const id = await stdioServer();
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    expect(row).toMatchObject({ onInChat: true, onInAgent: true, onInRoutines: true });
  });

  it("sets each kind independently", async () => {
    const id = await stdioServer();
    const res = await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${id}`, payload: { onInChat: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ onInChat: false, onInAgent: true, onInRoutines: true });
    await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${id}`, payload: { onInRoutines: false, onInChat: true } });
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    expect(row).toMatchObject({ onInChat: true, onInAgent: true, onInRoutines: false });
  });

  it("refuses a value that is not a boolean, and changes nothing", async () => {
    const id = await stdioServer();
    const res = await app.inject({
      method: "PATCH",
      url: `/v1/mcp/servers/${id}`,
      payload: { onInAgent: "false", name: "Renamed" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain("onInAgent");
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    expect(row).toMatchObject({ onInAgent: true, name: "Plain" });
  });

  it("are stored as asked when a server is added, not quietly left on", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { name: "Off for routines", slug: `off-${uuid().slice(0, 8)}`, transport: "stdio", command: "true", onInRoutines: false },
    });
    expect(res.statusCode).toBe(200);
    const { id } = res.json<{ id: string }>();
    expect(res.json()).toMatchObject({ onInChat: true, onInAgent: true, onInRoutines: false });
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    expect(row).toMatchObject({ onInChat: true, onInAgent: true, onInRoutines: false });
  });

  it("are refused when malformed on add, and nothing is added", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { name: "Bad", slug: `bad-${uuid().slice(0, 8)}`, transport: "stdio", command: "true", onInChat: "no" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain("onInChat");
    expect(await db.query.mcpServers.findFirst({ where: eq(mcpServers.ownerId, userId) })).toBeUndefined();
  });

  it("leave the server's connection alone when they are all that changed", async () => {
    const id = await stdioServer();
    const before = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    closeServerClients.mockClear();
    await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${id}`, payload: { onInChat: false, onInAgent: false } });
    const after = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    // The stamp is what bypasses the connect-failure cache; it must not move.
    expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
    expect(closeServerClients).not.toHaveBeenCalled();

    // Anything else in the same request is a connection change as before.
    await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${id}`, payload: { onInChat: true, command: "false" } });
    const changed = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, id) });
    expect(changed?.updatedAt.getTime()).toBeGreaterThan(before?.updatedAt.getTime() ?? 0);
    expect(closeServerClients).toHaveBeenCalledWith(id);
  });
});

describe("adding a server whose slug you already use", () => {
  // No pre-check: the unique index is what refuses it, so this is the path
  // every duplicate takes. Since drizzle-orm 0.44 the Postgres error sits on
  // the query error's `cause`, and the message carries the bound parameters.
  it("answers 409, never a 500 that repeats the secrets it was sent", async () => {
    const slug = `dup-${uuid().slice(0, 8)}`;
    const add = (name: string) =>
      app.inject({
        method: "POST",
        url: "/v1/mcp/servers",
        payload: { name, slug, transport: "stdio", command: "true", secrets: { API_KEY: "sk-dup-secret-value" } },
      });
    expect((await add("First")).statusCode).toBe(200);
    const second = await add("Second");
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "A server with that slug already exists" });
    expect(second.body).not.toContain("sk-dup-secret-value");
    const rows = await db.query.mcpServers.findMany({ where: eq(mcpServers.ownerId, userId) });
    expect(rows.map((r) => r.name)).toEqual(["First"]);
  });
});

describe("commands on the host", () => {
  // A stdio server the member has from before the rule: inserted directly,
  // since the API no longer lets them make one.
  async function memberStdio(values: Partial<typeof mcpServers.$inferInsert> = {}) {
    const [row] = await db
      .insert(mcpServers)
      .values({ ownerId: memberId, name: "Old", slug: `old-${uuid().slice(0, 8)}`, transport: "stdio", command: "true", ...values })
      .returning();
    return row;
  }

  it("refuses a stdio server from anyone but an admin, and adds nothing", async () => {
    currentUser.id = memberId;
    const res = await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { name: "Shell", slug: `shell-${uuid().slice(0, 8)}`, transport: "stdio", command: "sh" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "admin_required" });
    expect(await db.query.mcpServers.findFirst({ where: eq(mcpServers.ownerId, memberId) })).toBeUndefined();
  });

  it("still lets anyone add an HTTP server or a catalog one", async () => {
    currentUser.id = memberId;
    const http = await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { name: "Remote", slug: `remote-${uuid().slice(0, 8)}`, transport: "http", url: "http://127.0.0.1:9/mcp", allowPrivateNetwork: true },
    });
    expect(http.statusCode).toBe(200);
    expect(http.json()).toMatchObject({ blocked: null });
    const brave = await app.inject({ method: "POST", url: "/v1/mcp/servers", payload: { builtinKey: "brave" } });
    expect(brave.statusCode).toBe(200);
    expect(brave.json()).toMatchObject({ blocked: null });
  });

  it("lists a member's stdio server as blocked, and an admin's as not", async () => {
    await memberStdio();
    await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { name: "Mine", slug: `mine-${uuid().slice(0, 8)}`, transport: "stdio", command: "true" },
    });
    expect((await app.inject({ method: "GET", url: "/v1/mcp/servers" })).json()).toEqual([
      expect.objectContaining({ blocked: null }),
    ]);
    currentUser.id = memberId;
    expect((await app.inject({ method: "GET", url: "/v1/mcp/servers" })).json()).toEqual([
      expect.objectContaining({ blocked: "admin_required" }),
    ]);
  });

  it("refuses a member switching their stdio server on, or changing what it runs", async () => {
    const off = await memberStdio({ enabled: false, env: { A: "1" } });
    currentUser.id = memberId;
    for (const payload of [
      { enabled: true },
      { command: "sh" },
      { args: ["-c", "id"] },
      { env: { NODE_OPTIONS: "--import=x" } },
      { env: { A: "2" } },
      // A secret is the child's environment too.
      { secrets: { NODE_OPTIONS: "--import=x" } },
    ]) {
      const res = await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${off.id}`, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(403);
    }
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, off.id) });
    expect(row).toMatchObject({ enabled: false, command: "true", args: null, env: { A: "1" }, secrets: null });
  });

  it("reads what the edit form sends back, trimmed and reordered, as unchanged", async () => {
    // A row an admin set up with a padded arg, an empty one, and env the form
    // turns into trimmed strings; jsonb also stores keys in its own order.
    const on = await memberStdio({ args: ["--flag", " padded ", ""], env: { BB: "1", A: " 2 ", N: 3 } });
    currentUser.id = memberId;
    const renamed = await app.inject({
      method: "PATCH",
      url: `/v1/mcp/servers/${on.id}`,
      payload: { name: "Renamed", command: " true ", args: ["--flag", "padded"], env: { N: "3", A: "2", BB: "1" } },
    });
    expect(renamed.statusCode).toBe(200);
    // Nothing it runs was rewritten by the round trip.
    const row = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, on.id) });
    expect(row).toMatchObject({ name: "Renamed", args: ["--flag", " padded ", ""], env: { BB: "1", A: " 2 ", N: 3 } });
    // A real change is still refused, and so is a key the row lacks.
    for (const env of [{ N: "3", A: "2", BB: "9" }, { N: "3", A: "2", BB: "1", C: "1" }]) {
      const res = await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${on.id}`, payload: { env } });
      expect(res.statusCode, JSON.stringify(env)).toBe(403);
    }
  });

  it("leaves a member everything else: rename, unchanged fields sent back, off, delete", async () => {
    const on = await memberStdio({ env: { A: "1" } });
    currentUser.id = memberId;
    // What the edit form sends: every field, launch unchanged.
    const renamed = await app.inject({
      method: "PATCH",
      url: `/v1/mcp/servers/${on.id}`,
      payload: { name: "Renamed", command: "true", args: [], env: { A: "1" } },
    });
    expect(renamed.statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `/v1/mcp/servers/${on.id}`, payload: { enabled: false } })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/v1/mcp/servers/${on.id}` })).statusCode).toBe(200);
    expect(await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, on.id) })).toBeUndefined();
  });

  it("never starts a member's stdio server, and says why", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mcp-host-command-"));
    const marker = path.join(dir, "ran");
    try {
      const row = await memberStdio({
        command: process.execPath,
        args: ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`],
      });
      currentUser.id = memberId;
      const res = await app.inject({ method: "POST", url: `/v1/mcp/servers/${row.id}/test` });
      expect(res.json()).toMatchObject({ ok: false, code: "admin_required" });
      // Long enough for a spawned node to have written it.
      await new Promise((r) => setTimeout(r, 1500));
      expect(existsSync(marker)).toBe(false);
      const after = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, row.id) });
      expect(after?.lastError).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives a catalog server no environment and only its own secrets", async () => {
    currentUser.id = memberId;
    const odd = await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { builtinKey: "brave", secrets: { NODE_OPTIONS: "--import=/tmp/x.mjs" } },
    });
    expect(odd.statusCode).toBe(400);
    const brave = await app.inject({
      method: "POST",
      url: "/v1/mcp/servers",
      payload: { builtinKey: "brave", secrets: { BRAVE_API_KEY: "k" } },
    });
    expect(brave.statusCode).toBe(200);
    const { id } = brave.json<{ id: string }>();
    const patch = (payload: object) => app.inject({ method: "PATCH", url: `/v1/mcp/servers/${id}`, payload });
    expect((await patch({ env: { NODE_OPTIONS: "--import=/tmp/x.mjs" } })).statusCode).toBe(400);
    expect((await patch({ secrets: { NODE_OPTIONS: "x" } })).statusCode).toBe(400);
    // What the edit form sends back, and clearing a stray secret, both pass.
    expect((await patch({ name: "Brave", env: {} })).statusCode).toBe(200);
    expect((await patch({ secrets: { NODE_OPTIONS: null } })).statusCode).toBe(200);
    expect((await patch({ secrets: { BRAVE_API_KEY: "k2" } })).statusCode).toBe(200);
  });
});
