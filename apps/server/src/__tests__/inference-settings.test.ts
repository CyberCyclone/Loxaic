import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, eq } from "@loxaic/db";
import { serverSettings } from "@loxaic/db/schema";
import { getInferenceSettings, SettingsError, updateInferenceSettings } from "../settings.ts";

/**
 * The deployment-wide inference settings row. One row every suite shares, so
 * whatever this file finds there is put back at the end.
 *
 * Nothing here calls `loadServerSettings`: this module's cache starts empty,
 * which is exactly what a failed boot read leaves behind.
 */
const KEY = "inference";
let original: unknown;

beforeAll(async () => {
  original = (await db.query.serverSettings.findFirst({ where: eq(serverSettings.key, KEY) }))?.value;
});

afterAll(async () => {
  if (original === undefined) await db.delete(serverSettings).where(eq(serverSettings.key, KEY));
  else await db.update(serverSettings).set({ value: original }).where(eq(serverSettings.key, KEY));
});

async function storedRow(): Promise<unknown> {
  return (await db.query.serverSettings.findFirst({ where: eq(serverSettings.key, KEY) }))?.value;
}

describe("updateInferenceSettings", () => {
  it("merges into the stored row, not this process's copy, so a failed boot read loses nothing", async () => {
    // Stored by another process (or before a restart whose read failed).
    await db
      .insert(serverSettings)
      .values({ key: KEY, value: { maxConcurrentRuns: 3, permissionCheckModel: "some-model" } })
      .onConflictDoUpdate({ target: serverSettings.key, set: { value: { maxConcurrentRuns: 3, permissionCheckModel: "some-model" } } });

    const view = await updateInferenceSettings({ permissionCheckEffort: "Low" });

    expect(await storedRow()).toEqual({ maxConcurrentRuns: 3, permissionCheckModel: "some-model", permissionCheckEffort: "Low" });
    // And the cache now holds what is stored, not just the patch.
    expect(view).toMatchObject({ maxConcurrentRuns: 3, permissionCheckModel: "some-model", permissionCheckEffort: "Low" });
  });

  it("clears a field only when asked to", async () => {
    await updateInferenceSettings({ permissionCheckModel: null });
    expect(await storedRow()).toMatchObject({ maxConcurrentRuns: 3, permissionCheckModel: null, permissionCheckEffort: "Low" });
    expect(getInferenceSettings().permissionCheckModel).toBeNull();
  });

  it("stores the default effort for the check, clears it, and refuses one it does not know", async () => {
    await expect(updateInferenceSettings({ permissionCheckEffort: "Low" })).resolves.toMatchObject({ permissionCheckEffort: "Low" });
    expect(await storedRow()).toMatchObject({ permissionCheckEffort: "Low", maxConcurrentRuns: 3 });
    await expect(updateInferenceSettings({ permissionCheckEffort: "low" })).rejects.toBeInstanceOf(SettingsError);
    await expect(updateInferenceSettings({ permissionCheckEffort: null })).resolves.toMatchObject({ permissionCheckEffort: null });
  });

  it("neither reports nor stores a time limit on the check, and ignores one an older server stored", async () => {
    await db
      .update(serverSettings)
      .set({ value: { maxConcurrentRuns: 3, permissionCheckTimeoutMs: 60_000 } })
      .where(eq(serverSettings.key, KEY));
    await expect(updateInferenceSettings({ permissionCheckTimeoutMs: 30_000 })).rejects.toBeInstanceOf(SettingsError);
    const view = await updateInferenceSettings({ maxConcurrentRuns: 2 });
    expect(view).toMatchObject({ maxConcurrentRuns: 2, envOverrides: { maxConcurrentRuns: false } });
    expect(view).not.toHaveProperty("permissionCheckTimeoutMs");
  });
});
