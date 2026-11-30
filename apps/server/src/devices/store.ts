/**
 * The `devices` table (#371): one row per (user, machine) that has connected
 * to this host as a model node.
 *
 * Read through a short-lived cache, like `inference/providers.ts`'s rows and
 * for the same reason: `resolveModelRef` and `GET /v1/models` read it on every
 * request, and an owner who unshares a device or an admin who switches one off
 * must take effect within seconds on a run already in flight.
 */
import { db, eq, and, count } from "@loxaic/db";
import { devices, user } from "@loxaic/db/schema";
import { pickSlug, retireSlug, takenSlugs, withSlugLock } from "../inference/slugs.ts";
import { MAX_DEVICE_MODELS, sanitizeNodeModels, type NodeModel } from "./policy.ts";

export type DeviceRow = typeof devices.$inferSelect;

/** A row with its owner's display name, which every listing needs. */
export interface DeviceRecord extends DeviceRow {
  ownerName: string;
}

const CACHE_TTL_MS = 3_000;
let cache: { at: number; rows: DeviceRecord[] } | null = null;

export function invalidateDeviceCache(): void {
  cache = null;
}

export async function listDeviceRecords(): Promise<DeviceRecord[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  const rows = await db
    .select({ device: devices, ownerName: user.name })
    .from(devices)
    .innerJoin(user, eq(user.id, devices.userId))
    .orderBy(devices.createdAt, devices.id);
  const records = rows.map((r) => ({ ...r.device, ownerName: r.ownerName }));
  cache = { at: Date.now(), rows: records };
  return records;
}

/** Every row, read now rather than from the cache: for a decision that is
 * frozen once made (a sub-agent offer), where a few seconds' staleness would
 * last. */
export async function readDeviceRecords(): Promise<DeviceRecord[]> {
  invalidateDeviceCache();
  return listDeviceRecords();
}

export async function getDeviceRecord(id: string): Promise<DeviceRecord | null> {
  return (await listDeviceRecords()).find((d) => d.id === id) ?? null;
}

export async function getDeviceBySlug(slug: string): Promise<DeviceRecord | null> {
  return (await listDeviceRecords()).find((d) => d.slug === slug) ?? null;
}

/** The models a device last offered, as stored; whatever does not survive the
 * same checks a live list gets is dropped. */
export function storedModels(row: Pick<DeviceRow, "lastModels">): NodeModel[] {
  return sanitizeNodeModels(row.lastModels) ?? [];
}

/** The most devices one person may have on a host: every first connection
 * makes a row and takes a slug, so without a cap a script could make them
 * without end. */
export const MAX_DEVICES_PER_USER = 16;

export class DeviceLimitError extends Error {
  constructor() {
    // A close reason: at most 123 bytes.
    super(`You have ${String(MAX_DEVICES_PER_USER)} devices on this host already. Forget one in Settings › Devices.`);
    this.name = "DeviceLimitError";
  }
}

/**
 * The row for this user's machine, created on its first connection with a
 * slug of its own (never one a deleted provider or forgotten device held:
 * slugs.ts), up to `MAX_DEVICES_PER_USER`. A later connection refreshes the name and platform the
 * machine reports, never the slug.
 */
export async function upsertDevice(input: {
  userId: string;
  instanceId: string;
  name: string;
  platform: string;
}): Promise<DeviceRow> {
  const now = new Date();
  const existing = await db
    .select()
    .from(devices)
    .where(and(eq(devices.userId, input.userId), eq(devices.instanceId, input.instanceId)))
    .limit(1);
  if (existing[0]) {
    const [updated] = await db
      .update(devices)
      .set({ name: input.name, platform: input.platform, lastSeenAt: now })
      .where(eq(devices.id, existing[0].id))
      .returning();
    invalidateDeviceCache();
    return updated;
  }
  const created = await withSlugLock(async (tx) => {
    const [owned] = await tx.select({ n: count() }).from(devices).where(eq(devices.userId, input.userId));
    if (owned.n >= MAX_DEVICES_PER_USER) throw new DeviceLimitError();
    const slug = pickSlug(input.name, await takenSlugs(tx, { retired: true }), "device");
    const rows = await tx
      .insert(devices)
      .values({ ...input, slug, lastSeenAt: now })
      // Two connections from the same machine racing on its first ever
      // connect: the second finds the first's row.
      .onConflictDoNothing({ target: [devices.userId, devices.instanceId] })
      .returning();
    return rows.at(0);
  });
  invalidateDeviceCache();
  if (created) return created;
  const [row] = await db
    .select()
    .from(devices)
    .where(and(eq(devices.userId, input.userId), eq(devices.instanceId, input.instanceId)))
    .limit(1);
  return row;
}

export async function saveDeviceModels(id: string, models: NodeModel[]): Promise<void> {
  await db
    .update(devices)
    .set({ lastModels: models.slice(0, MAX_DEVICE_MODELS), lastSeenAt: new Date() })
    .where(eq(devices.id, id));
  invalidateDeviceCache();
}

export async function touchDevice(id: string): Promise<void> {
  await db.update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, id));
  invalidateDeviceCache();
}

export async function updateDevice(
  id: string,
  patch: { shared?: boolean; adminDisabled?: boolean },
): Promise<DeviceRow | null> {
  const rows = await db.update(devices).set(patch).where(eq(devices.id, id)).returning();
  invalidateDeviceCache();
  return rows.at(0) ?? null;
}

/** Whether the row still exists, read past the cache: a connection checks
 * it once registered, in case the device was forgotten meanwhile. */
export async function deviceExists(id: string): Promise<boolean> {
  const rows = await db.select({ id: devices.id }).from(devices).where(eq(devices.id, id)).limit(1);
  return rows.length > 0;
}

/** Forget a device. Its slug is retired, so no device ever takes it again and
 * inherits the references still naming it. */
export async function deleteDevice(id: string): Promise<boolean> {
  const deleted = await db.transaction(async (tx) => {
    const rows = await tx.delete(devices).where(eq(devices.id, id)).returning({ slug: devices.slug });
    for (const row of rows) await retireSlug(tx, row.slug);
    return rows;
  });
  invalidateDeviceCache();
  return deleted.length > 0;
}

/** Test seam: the cache is process-global and vitest shares one process. */
export function __resetDeviceCacheForTest(): void {
  cache = null;
}
