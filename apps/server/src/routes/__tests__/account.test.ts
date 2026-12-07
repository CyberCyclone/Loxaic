import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import Fastify from "fastify";
import { db, eq } from "@loxaic/db";
import { user } from "@loxaic/db/schema";

/**
 * `PATCH /v1/account`: the display name, which used to be kept on each device
 * and so differed between them. Authentication is stubbed; the route uses the
 * shared `authenticate`, which is what refuses a banned or must-change-password
 * user (auth/middleware.ts).
 */
const currentUser = { id: "" };
vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve(currentUser.id),
}));

const { accountRoutes, parseAccountName, MAX_ACCOUNT_NAME_CHARS } = await import("../account.ts");

const userId = `test-account-${uuid()}`;
const otherId = `test-account-other-${uuid()}`;
const app = Fastify();
accountRoutes(app);

beforeAll(async () => {
  await app.ready();
  const now = new Date();
  await db.insert(user).values([
    { id: userId, name: "Before", email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    { id: otherId, name: "Someone else", email: `${otherId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
  ]);
  currentUser.id = userId;
});

afterAll(async () => {
  await db.delete(user).where(eq(user.id, userId));
  await db.delete(user).where(eq(user.id, otherId));
  await app.close();
});

const rename = (name: unknown) => app.inject({ method: "PATCH", url: "/v1/account", payload: { name } });

describe("renaming your account", () => {
  it("stores the name trimmed, for this account only", async () => {
    const res = await rename("  Casey G  ");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: "Casey G" });
    expect((await db.query.user.findFirst({ where: eq(user.id, userId) }))?.name).toBe("Casey G");
    expect((await db.query.user.findFirst({ where: eq(user.id, otherId) }))?.name).toBe("Someone else");
  });

  it("refuses an empty, overlong or control-character name, and keeps the old one", async () => {
    await rename("Kept");
    for (const bad of ["", "   ", "x".repeat(MAX_ACCOUNT_NAME_CHARS + 1), "line\nbreak", "bell\u0007", 42, null]) {
      expect((await rename(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await db.query.user.findFirst({ where: eq(user.id, userId) }))?.name).toBe("Kept");
  });

  it("says the account is gone, not a server error, when it was deleted meanwhile", async () => {
    currentUser.id = `test-account-gone-${uuid()}`;
    try {
      const res = await rename("Nobody");
      expect(res.statusCode).toBe(404);
    } finally {
      currentUser.id = userId;
    }
  });
});

describe("parseAccountName", () => {
  it("allows the longest name and any language, emoji sequences included", () => {
    expect(parseAccountName("x".repeat(MAX_ACCOUNT_NAME_CHARS))).toEqual({ name: "x".repeat(MAX_ACCOUNT_NAME_CHARS) });
    expect(parseAccountName("Zoë Ångström 李")).toEqual({ name: "Zoë Ångström 李" });
    // Joined by U+200D, which a family or flag emoji needs.
    expect(parseAccountName("Casey \u{1F469}\u200D\u{1F4BB}")).toEqual({ name: "Casey \u{1F469}\u200D\u{1F4BB}" });
  });

  it("refuses characters that hide or reverse what others see", () => {
    for (const bad of [
      "C1\u0085control",
      "evil\u202Egnp.exe",
      "isolate\u2066x\u2069",
      "mark\u200Fright",
      "zero\u200Bwidth",
      "word\u2060joiner",
      "b\uFEFFom",
      "line\u2028sep",
      "para\u2029sep",
    ]) {
      expect("error" in parseAccountName(bad), JSON.stringify(bad)).toBe(true);
    }
  });
});
