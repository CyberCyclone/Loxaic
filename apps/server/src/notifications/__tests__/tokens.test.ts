/**
 * Push tokens: how a registration is stored, and what happens when the same token
 * comes back from a different account.
 *
 * The one rule worth a test on its own is reassignment. A push service hands one
 * token to one install; if a second account could add a row for it, one person's
 * notifications would be answered by another's phone. The unique index is what makes
 * the upsert safe, and this is the only place that behaviour is pinned.
 *
 * Scoped to this suite's own rows, as `apps/server/AGENTS.md` requires.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { notificationTokens, user } from "@loxaic/db/schema";
import { countTokensForTest, deleteDeviceTokens, deleteToken, normalizeDeviceId, normalizeToken, saveToken, tokensForUser } from "../tokens.ts";

const ownerA = `test-tokens-a-${uuid()}`;
const ownerB = `test-tokens-b-${uuid()}`;

beforeAll(async () => {
  await db.insert(user).values([
    { id: ownerA, name: "A", email: `${ownerA}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    { id: ownerB, name: "B", email: `${ownerB}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
  ]);
});

afterAll(async () => {
  await db.delete(notificationTokens).where(eq(notificationTokens.userId, ownerA));
  await db.delete(notificationTokens).where(eq(notificationTokens.userId, ownerB));
  await db.delete(user).where(eq(user.id, ownerA));
  await db.delete(user).where(eq(user.id, ownerB));
});

const EXPO = "ExpoPushToken[aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]";
const SUB = JSON.stringify({ endpoint: "https://push.example/abc", keys: { p256dh: "k", auth: "a" } });

describe("normalizeDeviceId", () => {
  it("takes an install's id", () => {
    expect(normalizeDeviceId("phone-1")).toBe("phone-1");
  });

  it("refuses an empty or missing one", () => {
    // A token with no device cannot be suppressed, and cannot be unregistered by
    // device either — so it is refused at the door.
    expect(normalizeDeviceId("")).toBeNull();
    expect(normalizeDeviceId("   ")).toBeNull();
    expect(normalizeDeviceId(undefined)).toBeNull();
    expect(normalizeDeviceId(42)).toBeNull();
  });

  it("refuses an absurd one", () => {
    expect(normalizeDeviceId("x".repeat(10_000))).toBeNull();
  });
});

describe("normalizeToken", () => {
  it("takes an Expo token as it is", () => {
    expect(normalizeToken("expo", EXPO)).toBe(EXPO);
  });

  it("takes a browser subscription that has an endpoint", () => {
    expect(normalizeToken("webpush", SUB)).toBe(SUB);
  });

  it("refuses a subscription with no endpoint — it would fail on every send", () => {
    expect(normalizeToken("webpush", JSON.stringify({ keys: {} }))).toBeNull();
  });

  it("refuses something that is not JSON at all", () => {
    expect(normalizeToken("webpush", "not json")).toBeNull();
  });

  it("refuses an empty one", () => {
    expect(normalizeToken("expo", "")).toBeNull();
  });
});

describe("saveToken", () => {
  it("stores a registration", async () => {
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    expect(await countTokensForTest(ownerA)).toBe(1);
    await deleteToken("expo", EXPO);
  });

  it("reassigns rather than duplicates when another account presents it", async () => {
    // One token, one install: a second row would mean one person's notifications
    // answered by another's phone. Both accounts start from nothing, so what comes
    // back is only what this test put there.
    await deleteToken("expo", EXPO);
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await saveToken({ userId: ownerB, kind: "expo", token: EXPO, deviceId: "phone-b" });
    expect(await countTokensForTest(ownerA)).toBe(0);
    expect(await countTokensForTest(ownerB)).toBe(1);
    const rows = await tokensForUser(ownerB);
    expect(rows).toHaveLength(1);
    expect(rows[0].deviceId).toBe("phone-b");
    await deleteToken("expo", EXPO);
  });

  it("keeps two devices' tokens apart", async () => {
    const first = "ExpoPushToken[bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb]";
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await saveToken({ userId: ownerA, kind: "expo", token: first, deviceId: "laptop-a" });
    expect(await countTokensForTest(ownerA)).toBe(2);
    await deleteToken("expo", EXPO);
    await deleteToken("expo", first);
  });

  it("keeps a browser subscription and an Expo token apart for one device", async () => {
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "both" });
    await saveToken({ userId: ownerA, kind: "webpush", token: SUB, deviceId: "both" });
    const rows = await tokensForUser(ownerA);
    expect(rows.map((r) => r.kind).sort()).toEqual(["expo", "webpush"]);
    await deleteToken("expo", EXPO);
    await deleteToken("webpush", SUB);
  });
});

describe("deleteToken / deleteDeviceTokens", () => {
  it("forgets one registration", async () => {
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await deleteToken("expo", EXPO);
    expect(await countTokensForTest(ownerA)).toBe(0);
  });

  it("is idempotent — a device that signed out twice is fine", async () => {
    await deleteToken("expo", "ExpoPushToken[never-registered]");
    expect(await countTokensForTest(ownerA)).toBe(0);
  });

  it("forgets everything from one install, and nobody else's", async () => {
    const second = "ExpoPushToken[cccccccc-cccc-cccc-cccc-cccccccccccc]";
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await saveToken({ userId: ownerA, kind: "expo", token: second, deviceId: "laptop-a" });
    await saveToken({ userId: ownerB, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await deleteDeviceTokens(ownerA, "phone-a");
    expect(await countTokensForTest(ownerA)).toBe(1);
    // The other account's registration of the same token survives: deleting one
    // person's install must not unregister somebody else's phone.
    expect(await countTokensForTest(ownerB)).toBe(1);
    await deleteToken("expo", EXPO);
    await deleteToken("expo", second);
  });
});

describe("tokensForUser", () => {
  it("lists a person's registrations, oldest first", async () => {
    // Oldest first: an install that has not checked in for a while is the one most
    // likely to be dead, and it should be tried last rather than first.
    const first = "ExpoPushToken[dddddddd-dddd-dddd-dddd-dddddddddddd]";
    const second = "ExpoPushToken[eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee]";
    await saveToken({ userId: ownerA, kind: "expo", token: first, deviceId: "one" });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    await saveToken({ userId: ownerA, kind: "expo", token: second, deviceId: "two" });
    const rows = await tokensForUser(ownerA);
    expect(rows.map((r) => r.deviceId)).toEqual(["one", "two"]);
    await deleteToken("expo", first);
    await deleteToken("expo", second);
  });

  it("has nothing for somebody who never registered", async () => {
    expect(await tokensForUser(`nobody-${uuid()}`)).toEqual([]);
  });
});
