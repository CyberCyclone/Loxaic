import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.MCP_ENCRYPTION_KEY ??= "provider-test-key";

import { v4 as uuid } from "uuid";
import { db, eq, ilike } from "@loxaic/db";
import { devices, inferenceProviders, retiredModelRefSlugs, user } from "@loxaic/db/schema";
import { pickSlug, slugify, takenSlugs, withSlugLock } from "../slugs.ts";
import { allocateSlug, createProvider, deleteProvider, invalidateProviderCache } from "../providers.ts";

describe("pickSlug", () => {
  it("slugifies the name", () => {
    expect(pickSlug("Casey's MacBook Pro", new Set(), "device")).toBe("casey-s-macbook-pro");
  });

  it("falls back when nothing slug-shaped is left, and suffixes the fallback too", () => {
    expect(pickSlug("—", new Set(), "device")).toBe("device");
    expect(pickSlug("—", new Set(["device"]), "device")).toBe("device-2");
  });

  it("never hands out `default`", () => {
    expect(pickSlug("Default", new Set(), "provider")).toBe("default-2");
  });

  it("stays within 32 characters when suffixed", () => {
    const name = "a".repeat(40);
    const base = slugify(name);
    expect(base).toHaveLength(32);
    const s = pickSlug(name, new Set([base]), "device");
    expect(s).toHaveLength(32);
    expect(s.endsWith("-2")).toBe(true);
  });
});

describe("provider and device slugs share one namespace", () => {
  const userId = `test-slugs-${uuid()}`;
  const word = `slugtest${uuid().slice(0, 8)}`;

  beforeAll(async () => {
    await db.insert(user).values({
      id: userId,
      name: "Slug Test",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterAll(async () => {
    await db.delete(inferenceProviders).where(eq(inferenceProviders.createdBy, userId));
    await db.delete(devices).where(eq(devices.userId, userId));
    await db.delete(retiredModelRefSlugs).where(ilike(retiredModelRefSlugs.slug, `${word}%`));
    await db.delete(user).where(eq(user.id, userId));
    invalidateProviderCache();
  });

  it("a provider never takes a device's slug", async () => {
    await db.insert(devices).values({ userId, instanceId: uuid(), name: word, platform: "darwin", slug: word });
    expect(await withSlugLock((tx) => allocateSlug(word, tx))).toBe(`${word}-2`);
    const row = await createProvider({ name: word, baseUrl: "http://127.0.0.1:1/v1" }, userId);
    expect(row.slug).toBe(`${word}-2`);
  });

  it("a device never takes a deleted provider's slug, so it cannot inherit references to it", async () => {
    const gone = `${word}-gone`;
    const row = await createProvider({ name: gone, baseUrl: "http://127.0.0.1:1/v1" }, userId);
    expect(row.slug).toBe(gone);
    await deleteProvider(row.id);
    const forDevice = await withSlugLock((tx) => takenSlugs(tx, { retired: true }));
    expect(forDevice.has(gone)).toBe(true);
    expect(pickSlug(gone, forDevice, "device")).toBe(`${gone}-2`);
    // An admin re-adding the provider may still take it back.
    const again = await createProvider({ name: gone, baseUrl: "http://127.0.0.1:1/v1" }, userId);
    expect(again.slug).toBe(gone);
  });
});
