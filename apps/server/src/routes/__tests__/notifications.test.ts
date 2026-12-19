import { afterAll, afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { v4 as uuid } from "uuid";
import { db, eq, inArray } from "@loxaic/db";
import { account, notificationTokens, session, user } from "@loxaic/db/schema";
import { auth } from "../../auth/index.ts";
import { __failNotificationLoadForTest, __resetNotificationSettingsForTest } from "../../notifications/serverSettings.ts";
import { notificationRoutes } from "../notifications.ts";

/**
 * The status codes the notification routes answer, through a real Fastify
 * instance and real sessions.
 *
 * Nothing here writes the `notifications` settings row: every vitest worker
 * shares the Postgres, and `notifications/__tests__/serverSettings.test.ts` is
 * the one file that owns that row. The cases below are all refusals, which
 * write nothing by construction.
 */
const app = Fastify();
notificationRoutes(app);
const userIds: string[] = [];

async function signUp(role?: "admin") {
  const email = `notif-route-${uuid()}@example.test`;
  const res = await auth.api.signUpEmail({ body: { email, password: "password123", name: "Notif Test" } });
  userIds.push(res.user.id);
  if (role) await db.update(user).set({ role }).where(eq(user.id, res.user.id));
  return { id: res.user.id, token: res.token ?? "" };
}

const call = (token: string, method: "POST" | "PATCH", url: string, body?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) });

const savedNtfy = process.env.NTFY_ENABLED;

afterEach(() => {
  process.env.NTFY_ENABLED = savedNtfy ?? "";
  __resetNotificationSettingsForTest();
});

afterAll(async () => {
  await db.delete(notificationTokens).where(inArray(notificationTokens.userId, userIds));
  await db.delete(session).where(inArray(session.userId, userIds));
  await db.delete(account).where(inArray(account.userId, userIds));
  await db.delete(user).where(inArray(user.id, userIds));
});

describe("PATCH /v1/admin/settings/notifications", () => {
  it("409s a change to a channel the environment pins, rather than answering 200", async () => {
    const admin = await signUp("admin");
    process.env.NTFY_ENABLED = "1";
    const res = await call(admin.token, "PATCH", "/v1/admin/settings/notifications", { ntfy: false });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ envOverride: true });
  });

  it("503s while the boot read has failed", async () => {
    const admin = await signUp("admin");
    __failNotificationLoadForTest();
    const res = await call(admin.token, "PATCH", "/v1/admin/settings/notifications", { ntfy: true });
    expect(res.statusCode).toBe(503);
  });
});

describe("POST /v1/admin/settings/notifications/vapid", () => {
  it("503s while the boot read has failed, though the guard sees no keys", async () => {
    // With the read failed the view says "no keys" whatever the row holds, so the
    // 409 guard passes; the write must refuse, or it replaces the real pair.
    const admin = await signUp("admin");
    __failNotificationLoadForTest();
    const res = await call(admin.token, "POST", "/v1/admin/settings/notifications/vapid");
    expect(res.statusCode).toBe(503);
  });
});

describe("POST /v1/notifications/tokens", () => {
  const register = (token: string, deviceId: string, expoToken: string) =>
    call(token, "POST", "/v1/notifications/tokens", { kind: "expo", token: expoToken, device_id: deviceId });

  it("moves a token for the install that holds it, and 409s any other", async () => {
    const a = await signUp();
    const b = await signUp();
    const c = await signUp();
    const expoToken = `ExpoPushToken[${uuid()}]`;
    expect((await register(a.token, "phone-1", expoToken)).statusCode).toBe(200);
    // A different install presenting the same token is refused.
    const stranger = await register(c.token, "phone-2", expoToken);
    expect(stranger.statusCode).toBe(409);
    expect(stranger.json()).toMatchObject({ code: "TOKEN_OWNED_BY_OTHER" });
    // The same install, now signed in as B, takes it over.
    expect((await register(b.token, "phone-1", expoToken)).statusCode).toBe(200);
    const rows = await db.select({ userId: notificationTokens.userId }).from(notificationTokens).where(eq(notificationTokens.token, expoToken));
    expect(rows).toEqual([{ userId: b.id }]);
  });
});
