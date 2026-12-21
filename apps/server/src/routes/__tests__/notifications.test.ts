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
const savedExpo = process.env.EXPO_PUSH_ENABLED;
const savedWeb = process.env.WEB_PUSH_ENABLED;

afterEach(() => {
  process.env.NTFY_ENABLED = savedNtfy ?? "";
  process.env.EXPO_PUSH_ENABLED = savedExpo ?? "";
  process.env.WEB_PUSH_ENABLED = savedWeb ?? "";
  __resetNotificationSettingsForTest();
});

/** Pin all three transports by env, which is per worker, rather than writing
 * the shared settings row (see the header). */
function pinChannels(on: { expo?: boolean; web?: boolean; ntfy?: boolean }) {
  process.env.EXPO_PUSH_ENABLED = on.expo ? "1" : "0";
  process.env.WEB_PUSH_ENABLED = on.web ? "1" : "0";
  process.env.NTFY_ENABLED = on.ntfy ? "1" : "0";
  __resetNotificationSettingsForTest();
}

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

describe("POST /v1/notifications/test", () => {
  // ntfy is the transport these cases turn on: it needs no keys and no
  // registration, and with nothing listening at NTFY_URL its send fails at once
  // without leaving this machine.
  it("sends, then 429s a second press with Retry-After and the sentence to show", async () => {
    const person = await signUp();
    pinChannels({ ntfy: true });
    const first = await call(person.token, "POST", "/v1/notifications/test");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ outcome: "sent", devices: 0, retry_after_seconds: 30 });

    const second = await call(person.token, "POST", "/v1/notifications/test");
    expect(second.statusCode).toBe(429);
    const seconds = Number(second.headers["retry-after"]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(30);
    expect(second.json()).toMatchObject({ code: "RATE_LIMITED", retry_after_seconds: seconds });
    expect(second.json<{ error: string }>().error).toMatch(/^Too many test notifications\. Try again in \d+ seconds?\.$/);
  });

  it("limits each person separately", async () => {
    const one = await signUp();
    const two = await signUp();
    pinChannels({ ntfy: true });
    expect((await call(one.token, "POST", "/v1/notifications/test")).statusCode).toBe(200);
    expect((await call(two.token, "POST", "/v1/notifications/test")).statusCode).toBe(200);
  });

  it("says no channel is on, and does not spend the person's test on it", async () => {
    const person = await signUp();
    pinChannels({});
    const res = await call(person.token, "POST", "/v1/notifications/test");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: "no_channel" });
    pinChannels({ ntfy: true });
    expect((await call(person.token, "POST", "/v1/notifications/test")).statusCode).toBe(200);
  });

  it("says this person has no device a channel can reach", async () => {
    const person = await signUp();
    pinChannels({ expo: true });
    const res = await call(person.token, "POST", "/v1/notifications/test");
    expect(res.json()).toEqual({ outcome: "no_device" });
  });

  it("401s without a session", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/notifications/test" });
    expect(res.statusCode).toBe(401);
  });
});
