import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { mcpServers, user } from "@loxaic/db/schema";
import { dropEntry, listServerTools, stdioLaunch, type McpServerRow } from "../client-manager.ts";
import { catalogEntry } from "../catalog.ts";
import { encryptSecrets } from "../secrets.ts";

process.env.MCP_ENCRYPTION_KEY ??= "mcp-catalog-launch-test-key";

/**
 * A built-in server's launch, as a packaged install needs it. A row added on an
 * older build keeps the path of the package version that build shipped, and on
 * a packaged build process.execPath is Electron, which only runs a script as
 * Node when the flag reaches the child.
 */
const STALE_PATH = "/opt/old/node_modules/.pnpm/@brave+brave-search-mcp-server@2.1.3/dist/index.js";

function row(overrides: Partial<McpServerRow>): McpServerRow {
  return { transport: "stdio", command: null, args: null, env: null, builtinKey: null, ...overrides } as McpServerRow;
}

describe("stdioLaunch", () => {
  const staleBrave = row({ builtinKey: "brave", command: "/opt/old/loxaic", args: [STALE_PATH] });

  it("starts a catalog server from the catalog, whatever its row stored", () => {
    const launch = stdioLaunch(staleBrave, {});
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual(catalogEntry("brave")?.resolveLaunch().args);
    expect(launch.args).not.toContain(STALE_PATH);
    expect(existsSync(launch.args[0])).toBe(true);
  });

  it("starts a catalog server added since rows stopped storing a launch", () => {
    expect(stdioLaunch(row({ builtinKey: "brave" }), {}).command).toBe(process.execPath);
  });

  it("tells the binary to run as Node, with the server's secrets alongside", () => {
    const { env } = stdioLaunch(staleBrave, { BRAVE_API_KEY: "key" });
    expect(env).toMatchObject({ ELECTRON_RUN_AS_NODE: "1", BRAVE_API_KEY: "key" });
  });

  it("lets a secret win over the row's plaintext env", () => {
    const launch = stdioLaunch(row({ command: "server", env: { TOKEN: "plain" } }), { TOKEN: "secret" });
    expect(launch.env.TOKEN).toBe("secret");
  });

  it("never hands the child the rest of the host's environment", () => {
    process.env.LOXAIC_LAUNCH_TEST_LEAK = "host";
    try {
      expect(stdioLaunch(staleBrave, {}).env).not.toHaveProperty("LOXAIC_LAUNCH_TEST_LEAK");
    } finally {
      delete process.env.LOXAIC_LAUNCH_TEST_LEAK;
    }
  });

  it("starts a custom server as configured, without the flag", () => {
    const launch = stdioLaunch(row({ command: "/usr/bin/server", args: ["--port", 4] }), {});
    expect(launch).toMatchObject({ command: "/usr/bin/server", args: ["--port", "4"] });
    expect(launch.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
  });

  it("never hands a catalog server its row's env, or a secret its entry does not declare", () => {
    // Any user may add one, and NODE_OPTIONS in its env is code run on the host.
    const { env } = stdioLaunch(row({ builtinKey: "brave", env: { NODE_OPTIONS: "--import=/tmp/a.mjs" } }), {
      BRAVE_API_KEY: "key",
      NODE_OPTIONS: "--import=/tmp/b.mjs",
    });
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(env.BRAVE_API_KEY).toBe("key");
  });

  it("still hands a catalog server a declared key an older form saved in its env", () => {
    // The old modal showed an Environment field for built-ins, and the new one
    // can neither show nor clear it, so a key kept there must still work.
    const legacy = row({ builtinKey: "brave", env: { BRAVE_API_KEY: "from-env", NODE_OPTIONS: "--import=/tmp/a.mjs" } });
    const { env } = stdioLaunch(legacy, {});
    expect(env.BRAVE_API_KEY).toBe("from-env");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(stdioLaunch(legacy, { BRAVE_API_KEY: "stored" }).env.BRAVE_API_KEY).toBe("stored");
  });

  it("never lets a row unset what the catalog's launch needs", () => {
    const launch = stdioLaunch(row({ builtinKey: "brave", env: { ELECTRON_RUN_AS_NODE: "" } }), {
      ELECTRON_RUN_AS_NODE: "0",
    });
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("refuses a built-in the catalog no longer has, whatever its row stored", () => {
    const retired = row({ builtinKey: "retired", command: process.execPath, args: [STALE_PATH] });
    expect(() => stdioLaunch(retired, {})).toThrow('built-in MCP server "retired" is not in this version');
  });

  it("refuses a row with nothing to start", () => {
    expect(() => stdioLaunch(row({}), {})).toThrow("no command configured");
  });
});

describe("connecting to a row stored by an older build", () => {
  const userId = `test-mcp-launch-${uuid()}`;

  beforeAll(async () => {
    const now = new Date();
    // An admin: a custom stdio server runs only while its owner is one.
    await db
      .insert(user)
      .values({ id: userId, name: "t", email: `${userId}@example.test`, emailVerified: true, role: "admin", createdAt: now, updatedAt: now });
  });

  afterAll(async () => {
    await db.delete(mcpServers).where(eq(mcpServers.ownerId, userId));
    await db.delete(user).where(eq(user.id, userId));
  });

  it("really connects and lists the server's tools", async () => {
    const [stale] = await db
      .insert(mcpServers)
      .values({
        ownerId: userId,
        name: "Brave Search",
        slug: "brave",
        transport: "stdio",
        builtinKey: "brave",
        command: "/opt/old/loxaic",
        args: [STALE_PATH],
        secrets: encryptSecrets({ BRAVE_API_KEY: "not-a-key" }),
      })
      .returning();

    let tools;
    try {
      tools = await listServerTools(userId, stale);
    } finally {
      await dropEntry(userId, stale.id);
    }

    expect(tools.map((t) => t.name)).toContain("brave_web_search");
    const after = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, stale.id) });
    expect(after?.lastError).toBeNull();
    expect(after?.lastConnectedAt).not.toBeNull();
  }, 20_000);

  it("records the end of what a server that will not start wrote to stderr, secrets redacted", async () => {
    const secret = "sekrit-value-1234";
    const script = `process.stderr.write("x".repeat(3000) + " cannot start: " + process.env.TOKEN, () => process.exit(3))`;
    const [broken] = await db
      .insert(mcpServers)
      .values({
        ownerId: userId,
        name: "Broken",
        slug: "broken",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", script],
        secrets: encryptSecrets({ TOKEN: secret }),
      })
      .returning();

    try {
      await expect(listServerTools(userId, broken)).rejects.toThrow("cannot start: [redacted]");
    } finally {
      await dropEntry(userId, broken.id);
    }

    const after = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, broken.id) });
    expect(after?.lastError).toContain("(stderr: ");
    expect(after?.lastError).toMatch(/cannot start: \[redacted\]\)$/);
    expect(after?.lastError).not.toContain(secret);
    expect(after?.lastError?.length).toBeLessThan(600);
  }, 20_000);

  it("never reports part of a secret the cut would have split", async () => {
    const secret = "sekrit-value-1234";
    // Without redacting first, the reported tail would start with "-1234".
    const script = `process.stderr.write(process.env.TOKEN + "y".repeat(495), () => process.exit(3))`;
    const [broken] = await db
      .insert(mcpServers)
      .values({
        ownerId: userId,
        name: "Split",
        slug: "split",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", script],
        secrets: encryptSecrets({ TOKEN: secret }),
      })
      .returning();

    try {
      await expect(listServerTools(userId, broken)).rejects.toThrow();
    } finally {
      await dropEntry(userId, broken.id);
    }

    const after = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, broken.id) });
    expect(after?.lastError).toContain("yyyy)");
    expect(after?.lastError).not.toContain("1234");
  }, 20_000);
});

describe("a stdio server whose owner stops being an admin", () => {
  const ownerId = `test-mcp-demoted-${uuid()}`;

  beforeAll(async () => {
    const now = new Date();
    await db
      .insert(user)
      .values({ id: ownerId, name: "t", email: `${ownerId}@example.test`, emailVerified: true, role: "admin", createdAt: now, updatedAt: now });
  });

  afterAll(async () => {
    await db.delete(mcpServers).where(eq(mcpServers.ownerId, ownerId));
    await db.delete(user).where(eq(user.id, ownerId));
  });

  it("is refused at its next use, though its connection is still cached", async () => {
    const [mock] = await db
      .insert(mcpServers)
      .values({
        ownerId,
        name: "Mock MCP",
        slug: "mockmcp",
        transport: "stdio",
        command: "node_modules/.bin/tsx",
        args: ["test-fixtures/mock-mcp-server.ts"],
      })
      .returning();
    try {
      expect((await listServerTools(ownerId, mock)).length).toBeGreaterThan(0);
      await db.update(user).set({ role: "user" }).where(eq(user.id, ownerId));
      // The same row, so the cached entry's stamp still matches.
      await expect(listServerTools(ownerId, mock)).rejects.toThrow("only an administrator can allow");
      const after = await db.query.mcpServers.findFirst({ where: eq(mcpServers.id, mock.id) });
      expect(after?.lastError).toBeNull();
    } finally {
      await dropEntry(ownerId, mock.id);
    }
  }, 30_000);
});
