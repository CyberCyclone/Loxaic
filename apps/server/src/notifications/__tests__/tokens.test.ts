/**
 * Push tokens: how a registration is stored, and what happens when the same token
 * comes back from a different account.
 *
 * The rule worth a test on its own is that a token **does not change owner** for
 * anyone but the install that holds it. A token is where a person's notifications
 * get delivered, so an account that could claim one could read that person's
 * notifications on its own device, or hold the address so the real owner's phone
 * stops waking. The unique index is what makes the refresh safe, and this is the
 * only place either behaviour is pinned.
 *
 * Scoped to this suite's own rows, as `apps/server/AGENTS.md` requires.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { notificationTokens, user } from "@loxaic/db/schema";
import {
  TokenOwnedByOtherError,
  countTokensForTest,
  deleteDeviceTokens,
  deleteToken,
  normalizeDeviceId,
  normalizeToken,
  saveToken,
  subscriptionRefusal,
  tokensForUser,
} from "../tokens.ts";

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

describe("normalizeToken on a web push subscription", () => {
  const sub = (endpoint: string) => JSON.stringify({ endpoint, keys: { p256dh: "k", auth: "a" } });

  it("takes a subscription with a sendable endpoint", () => {
    expect(normalizeToken("webpush", sub("https://updates.push.services.mozilla.com/wpush/v2/abc"))).not.toBeNull();
  });

  it("refuses a subscription whose endpoint the server will not dial", () => {
    // The registration side of `channels/pushEndpoint.ts`: the server POSTs to
    // this URL on every notification, so an endpoint pointing at the operator's
    // own loopback or LAN must not reach the table at all.
    expect(normalizeToken("webpush", sub("http://127.0.0.1:4002/sdctl"))).toBeNull();
    expect(normalizeToken("webpush", sub("https://169.254.169.254/latest/meta-data/"))).toBeNull();
    expect(normalizeToken("webpush", sub("http://push.example/abc"))).toBeNull();
  });

  it("still reads a refused endpoint when the caller is only removing it", () => {
    // Unregister passes `false`: a subscription stored before the policy existed
    // (or while it was relaxed) has to stay removable, or the row is stuck and
    // retried forever by the one request the user makes to get rid of it.
    const legacy = sub("http://127.0.0.1:4002/sdctl");
    expect(normalizeToken("webpush", legacy, false)).not.toBeNull();
  });

  it("says which rule a subscription broke", () => {
    // `https`, so the scheme check passes and the answer is about the address.
    // (`http://127.0.0.1/x` fails on the scheme first, which is its own message.)
    expect(subscriptionRefusal(sub("https://127.0.0.1/x"))).toContain("private or loopback");
    expect(subscriptionRefusal(sub("http://push.example/abc"))).toContain("https:");
    // A shape problem and a policy problem are different things to fix.
    expect(subscriptionRefusal("not json")).toContain("endpoint");
    expect(subscriptionRefusal(JSON.stringify({ keys: {} }))).toContain("endpoint");
    expect(subscriptionRefusal(sub("https://push.example/abc"))).toBeNull();
  });
});

describe("saveToken", () => {
  it("stores a registration", async () => {
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    expect(await countTokensForTest(ownerA)).toBe(1);
    await deleteToken("expo", EXPO);
  });

  it("refreshes the same install's own registration without duplicating it", async () => {
    await deleteToken("expo", EXPO);
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    expect(await countTokensForTest(ownerA)).toBe(1);
    await deleteToken("expo", EXPO);
  });

  it("refuses to hand a token to another account", async () => {
    // The bug this pins: the upsert set `userId` to whoever presented the value,
    // so learning somebody's Expo token — a log, a backup, a debug screen — let a
    // second account receive that person's notifications, or park the address and
    // silence their phone. One token, one owner: the first one wins.
    await deleteToken("expo", EXPO);
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await expect(saveToken({ userId: ownerB, kind: "expo", token: EXPO, deviceId: "phone-b" })).rejects.toBeInstanceOf(
      TokenOwnedByOtherError,
    );
    // Nothing moved: A still owns it, B has nothing, and there is no second row.
    expect(await countTokensForTest(ownerA)).toBe(1);
    expect(await countTokensForTest(ownerB)).toBe(0);
    const rows = await tokensForUser(ownerA);
    expect(rows[0].deviceId).toBe("phone-a");
    await deleteToken("expo", EXPO);
  });

  it("accepts the token after its owner lets it go", async () => {
    // The path a real account switch takes: sign-out unregisters, and then the
    // next account on the same install can register. Refusing across accounts does
    // not strand a phone that was signed out properly.
    await deleteToken("expo", EXPO);
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "shared-phone" });
    await deleteDeviceTokens(ownerA, "shared-phone");
    await expect(saveToken({ userId: ownerB, kind: "expo", token: EXPO, deviceId: "shared-phone" })).resolves.toBeUndefined();
    expect(await countTokensForTest(ownerB)).toBe(1);
    await deleteToken("expo", EXPO);
  });

  it("moves the token when the install that holds it signs in to another account", async () => {
    // A phone whose sign-out could not unregister (offline, or a session that had
    // already expired): its token is still A's. The same install, signed in as B,
    // names the same device id, and is the one party that may move it. Refusing
    // here left A told on a phone B now uses, and B refused for good.
    await deleteToken("expo", EXPO);
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "shared-phone" });
    await expect(saveToken({ userId: ownerB, kind: "expo", token: EXPO, deviceId: "shared-phone" })).resolves.toBeUndefined();
    expect(await countTokensForTest(ownerA)).toBe(0);
    expect(await countTokensForTest(ownerB)).toBe(1);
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
    const bToken = "ExpoPushToken[dddddddd-dddd-dddd-dddd-dddddddddddd]";
    await saveToken({ userId: ownerA, kind: "expo", token: EXPO, deviceId: "phone-a" });
    await saveToken({ userId: ownerA, kind: "expo", token: second, deviceId: "laptop-a" });
    // B registers under its own device id string, with a token of its own: a token
    // has one owner (`saveToken`), so the "nobody else's" half of this test needs a
    // second address rather than a shared one. Same `deviceId` value on purpose —
    // the delete is scoped by (user, device), and the ids collide across accounts
    // because an install id means one phone, not one row in this table.
    await saveToken({ userId: ownerB, kind: "expo", token: bToken, deviceId: "phone-a" });
    await deleteDeviceTokens(ownerA, "phone-a");
    expect(await countTokensForTest(ownerA)).toBe(1);
    // B's registration survives: deleting one person's install must not unregister
    // somebody else's phone.
    expect(await countTokensForTest(ownerB)).toBe(1);
    await deleteToken("expo", EXPO);
    await deleteToken("expo", second);
    await deleteToken("expo", bToken);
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
