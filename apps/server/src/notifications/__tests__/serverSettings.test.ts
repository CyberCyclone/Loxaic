/**
 * The operator's switches: what may be stored, and what a patch is allowed to
 * write.
 *
 * The rules pinned here all come from one shape of bug — a write that stores
 * more than the admin chose:
 * - an env-pinned value merged into the row outlives the env var, so a
 *   deployment that switched a channel on in its unit file ends up with it
 *   permanently on after the var is removed (off-by-default, undone);
 * - a patch merged onto a cache that failed to load writes empty keys over
 *   real ones, which loses the private half and invalidates every browser
 *   subscription that exists;
 * - a generated key pair that never reaches the cache is invisible until
 *   restart, and the next patch buries it.
 *
 * `process.env` is shared across files in one vitest process, so every env var
 * a case relies on is pinned there and cleared after (`apps/server/AGENTS.md`).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, eq } from "@loxaic/db";
import { serverSettings } from "@loxaic/db/schema";
import {
  NOTIFICATIONS_KEY,
  NotificationSettingsError,
  __failNotificationLoadForTest,
  __resetNotificationSettingsForTest,
  getNotificationSettings,
  loadNotificationSettings,
  storeVapidKeys,
  updateNotificationSettings,
} from "../serverSettings.ts";

const ENV_NAMES = ["EXPO_PUSH_ENABLED", "WEB_PUSH_ENABLED", "NTFY_ENABLED", "VAPID_SUBJECT"] as const;
const savedEnv: Record<string, string | undefined> = {};

/** An empty value reads as unset in all four (`envBool` returns null for it, the
 * subject falls through it), so a pin never needs a dynamic `delete`. */
function pinEnv(name: (typeof ENV_NAMES)[number], value: string | undefined): void {
  process.env[name] = value ?? "";
}

async function storedRow(): Promise<Record<string, unknown>> {
  const row = await db.query.serverSettings.findFirst({ where: eq(serverSettings.key, NOTIFICATIONS_KEY) });
  return (row?.value ?? {}) as Record<string, unknown>;
}

beforeEach(async () => {
  for (const name of ENV_NAMES) pinEnv(name, undefined);
  await db.delete(serverSettings).where(eq(serverSettings.key, NOTIFICATIONS_KEY));
  __resetNotificationSettingsForTest();
});

afterEach(async () => {
  await db.delete(serverSettings).where(eq(serverSettings.key, NOTIFICATIONS_KEY));
  __resetNotificationSettingsForTest();
});

afterAll(() => {
  for (const name of ENV_NAMES) pinEnv(name, savedEnv[name]);
});

beforeAll(() => {
  for (const name of ENV_NAMES) savedEnv[name] = process.env[name];
});


describe("off by default", () => {
  it("sends nothing before an operator chooses", () => {
    const s = getNotificationSettings();
    expect(s).toMatchObject({ expoPush: false, webPush: false, ntfy: false });
  });
});

describe("a patch stores only what it was given", () => {
  it("does not persist an env-pinned channel as an admin's choice", async () => {
    // The bug: `{ ...getNotificationSettings(), ...patch }` wrote the *effective*
    // view, so with EXPO_PUSH_ENABLED=1 a PATCH that only mentioned ntfy stored
    // expoPush:true — and Expo stayed on forever after the env var was removed.
    pinEnv("EXPO_PUSH_ENABLED", "1");
    await updateNotificationSettings({ ntfy: true });
    const row = await storedRow();
    expect(row.ntfy).toBe(true);
    expect(row).not.toHaveProperty("expoPush");
    // With the env var gone, the channel is off again: it was never stored.
    pinEnv("EXPO_PUSH_ENABLED", undefined);
    expect(getNotificationSettings().expoPush).toBe(false);
  });

  it("refuses to change a channel the environment pins", async () => {
    // Refused out loud (409 at the route), not dropped: a dropped write answered
    // 200 and looked like it had worked.
    pinEnv("NTFY_ENABLED", "1");
    await expect(updateNotificationSettings({ ntfy: false })).rejects.toMatchObject({ code: "envOverride" });
    const row = await storedRow();
    expect(row).not.toHaveProperty("ntfy");
    expect(getNotificationSettings().ntfy).toBe(true);
  });

  it("does not persist an env-supplied VAPID subject", async () => {
    pinEnv("VAPID_SUBJECT", "mailto:env@example.test");
    await updateNotificationSettings({ ntfy: true });
    expect(await storedRow()).not.toHaveProperty("vapidSubject");
  });

  it("treats an empty env subject as unset, not as an override", async () => {
    // `VAPID_SUBJECT=` in an operator's env file reads as "no opinion", the way
    // `envBool` treats an empty value: it must not blank a subject saved from
    // the admin UI.
    await storeVapidKeys({ publicKey: "gen-pub", privateKeyEnc: "gen-enc" });
    await updateNotificationSettings({ webPush: true, vapidSubject: "mailto:ui@example.test" });
    pinEnv("VAPID_SUBJECT", "");
    expect(getNotificationSettings().vapidSubject).toBe("mailto:ui@example.test");
  });
});

describe("a failed boot read", () => {
  it("refuses a write rather than blanking the stored keys", async () => {
    // A boot read that failed leaves `persisted` empty. Merging a patch onto
    // that and writing it stored `{ vapidPublicKey: "" }` over the real pair,
    // which loses the private half and invalidates every browser subscription
    // — silently, because the PATCH answers 200.
    await updateNotificationSettings({ vapidSubject: "mailto:real@example.test" });
    await storeVapidKeys({ publicKey: "real-pub", privateKeyEnc: "real-enc" });
    __failNotificationLoadForTest();
    await expect(updateNotificationSettings({ ntfy: true })).rejects.toBeInstanceOf(NotificationSettingsError);
    // Nothing was written: the row still holds the pair it had.
    expect(getNotificationSettings().vapidPublicKey).toBe("");
    await loadNotificationSettings();
    expect(getNotificationSettings().vapidPublicKey).toBe("real-pub");
    expect((await storedRow()).vapidPrivateKeyEnc).toBe("real-enc");
  });

  it("refuses to generate keys over the stored pair", async () => {
    // While it holds, the view says "no keys" whatever the row has, so the
    // route's "already has keys" guard passes and a new pair would replace the
    // real one: every browser subscription lost.
    await storeVapidKeys({ publicKey: "real-pub", privateKeyEnc: "real-enc" });
    __failNotificationLoadForTest();
    await expect(storeVapidKeys({ publicKey: "new-pub", privateKeyEnc: "new-enc" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await storedRow()).toMatchObject({ vapidPublicKey: "real-pub", vapidPrivateKeyEnc: "real-enc" });
  });

  it("reads as everything off while it holds", () => {
    __failNotificationLoadForTest();
    const s = getNotificationSettings();
    expect(s).toMatchObject({ expoPush: false, webPush: false, ntfy: false, vapidPublicKey: "" });
  });
});

describe("the VAPID key pair", () => {
  it("is visible to the process the moment it is stored", async () => {
    // The bug: the route wrote the row by hand and never refreshed the cache,
    // so /webpush/key answered null until restart and the next PATCH wrote the
    // stale (empty) cache back over the new keys.
    await storeVapidKeys({ publicKey: "gen-pub", privateKeyEnc: "gen-enc" });
    expect(getNotificationSettings().vapidPublicKey).toBe("gen-pub");
    const row = await storedRow();
    expect(row).toMatchObject({ vapidPublicKey: "gen-pub", vapidPrivateKeyEnc: "gen-enc" });
  });

  it("survives a later patch that never mentions it", async () => {
    await storeVapidKeys({ publicKey: "gen-pub", privateKeyEnc: "gen-enc" });
    await updateNotificationSettings({ ntfy: true });
    expect(getNotificationSettings().vapidPublicKey).toBe("gen-pub");
    expect((await storedRow()).vapidPublicKey).toBe("gen-pub");
  });

  it("is read back from the row after a restart", async () => {
    await storeVapidKeys({ publicKey: "gen-pub", privateKeyEnc: "gen-enc" });
    __resetNotificationSettingsForTest();
    await loadNotificationSettings();
    expect(getNotificationSettings().vapidPublicKey).toBe("gen-pub");
  });
});

describe("switching web push on", () => {
  beforeEach(async () => {
    await storeVapidKeys({ publicKey: "gen-pub", privateKeyEnc: "gen-enc" });
  });

  it("accepts a subject and the switch in the same request", async () => {
    // The old check looked at the subject already stored, so a complete request
    // that brought its own subject was rejected.
    await expect(
      updateNotificationSettings({ webPush: true, vapidSubject: "mailto:admin@example.test" }),
    ).resolves.toBeTruthy();
    expect(getNotificationSettings().webPush).toBe(true);
  });

  it("accepts the subject the environment supplies", async () => {
    // The admin UI has no subject field, so `VAPID_SUBJECT` is how a deployment
    // sets it; the sends sign with it, and the check must judge the same value.
    pinEnv("VAPID_SUBJECT", "mailto:env@example.test");
    await expect(updateNotificationSettings({ webPush: true })).resolves.toBeTruthy();
    expect(getNotificationSettings()).toMatchObject({ webPush: true, vapidSubject: "mailto:env@example.test" });
    expect(await storedRow()).not.toHaveProperty("vapidSubject");
  });

  it("refuses without a subject", async () => {
    await expect(updateNotificationSettings({ webPush: true })).rejects.toBeInstanceOf(NotificationSettingsError);
    expect(getNotificationSettings().webPush).toBe(false);
  });

  it("refuses a subject the push services would not accept", async () => {
    // `web-push` requires mailto: or https:; a nonsense subject passes the
    // browser handshake nowhere and every send fails with a 401 nobody sees.
    await expect(
      updateNotificationSettings({ webPush: true, vapidSubject: "admin@example.test" }),
    ).rejects.toBeInstanceOf(NotificationSettingsError);
  });

  it("refuses with no key pair at all", async () => {
    await db.delete(serverSettings).where(eq(serverSettings.key, NOTIFICATIONS_KEY));
    __resetNotificationSettingsForTest();
    await expect(
      updateNotificationSettings({ webPush: true, vapidSubject: "mailto:admin@example.test" }),
    ).rejects.toBeInstanceOf(NotificationSettingsError);
  });

  it("leaves an existing on-switch alone when only the subject is patched", async () => {
    await updateNotificationSettings({ webPush: true, vapidSubject: "mailto:admin@example.test" });
    await updateNotificationSettings({ vapidSubject: "mailto:other@example.test" });
    expect(getNotificationSettings().webPush).toBe(true);
    expect(getNotificationSettings().vapidSubject).toBe("mailto:other@example.test");
  });

  it("does not re-validate a switch that is being turned off", async () => {
    await updateNotificationSettings({ webPush: true, vapidSubject: "mailto:admin@example.test" });
    // Turning it off must never be blocked by the keys it no longer needs.
    await db.delete(serverSettings).where(eq(serverSettings.key, NOTIFICATIONS_KEY));
    __resetNotificationSettingsForTest();
    await storeVapidKeys({ publicKey: "p", privateKeyEnc: "e" });
    await updateNotificationSettings({ webPush: true, vapidSubject: "mailto:admin@example.test" });
    await expect(updateNotificationSettings({ webPush: false })).resolves.toBeTruthy();
    expect(getNotificationSettings().webPush).toBe(false);
  });
});
