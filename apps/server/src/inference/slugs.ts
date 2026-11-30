/**
 * The one namespace of model-reference prefixes: an added provider's slug
 * (`inference_providers.slug`) and a device's (`devices.slug`, #371) both
 * prefix stored references as `slug::<model>`, so the two tables must never
 * hand out the same one — a reference would then resolve to whichever table
 * `resolveModelRef` asked first. Each table's unique index covers itself only;
 * `withSlugLock` serialises every allocation across both.
 */
import { db, sql } from "@loxaic/db";
import { devices, inferenceProviders, retiredModelRefSlugs } from "@loxaic/db/schema";
import { DEFAULT_PROVIDER_ID, isProviderSlug } from "@loxaic/types";

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
}

/**
 * The first free slug for `name`: its slugified form, else `fallback`, with
 * `-2`, `-3`… on collision, always within the 32-character limit. `default` is
 * never free — `ws/chat.ts` sends the literal "default" when a client names
 * no model.
 */
export function pickSlug(name: string, taken: ReadonlySet<string>, fallback: string): string {
  let base = slugify(name);
  if (!isProviderSlug(base)) base = fallback;
  const isTaken = (s: string) => s === DEFAULT_PROVIDER_ID || taken.has(s);
  let candidate = base;
  for (let n = 2; isTaken(candidate); n++) {
    const suffix = `-${String(n)}`;
    candidate = `${base.slice(0, 32 - suffix.length).replace(/-+$/g, "")}${suffix}`;
  }
  return candidate;
}

export type SlugTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Every slug either table holds, read inside `tx`. A device also passes
 * `retired`: it may never take a slug a deleted provider or forgotten device
 * held, since its user chose its name and stored references to the old holder
 * would resolve to it. A provider is added by an admin, who may rebind those
 * references on purpose, so it ignores them.
 */
export async function takenSlugs(tx: SlugTx, opts: { retired?: boolean } = {}): Promise<Set<string>> {
  const [providerSlugs, deviceSlugs, retiredSlugs] = await Promise.all([
    tx.select({ slug: inferenceProviders.slug }).from(inferenceProviders),
    tx.select({ slug: devices.slug }).from(devices),
    opts.retired ? tx.select({ slug: retiredModelRefSlugs.slug }).from(retiredModelRefSlugs) : Promise.resolve([]),
  ]);
  return new Set([...providerSlugs, ...deviceSlugs, ...retiredSlugs].map((r) => r.slug));
}

/** Record that `slug` was freed, so no device takes it again. Call it in the
 * transaction that deletes the row holding it. */
export async function retireSlug(tx: SlugTx | typeof db, slug: string): Promise<void> {
  await tx.insert(retiredModelRefSlugs).values({ slug }).onConflictDoNothing();
}

/** Run `fn` in a transaction holding the slug allocation lock, so two writers
 * — a provider being added and a device connecting for the first time — cannot
 * both see a slug as free. Insert the row inside `fn`. */
export async function withSlugLock<T>(fn: (tx: SlugTx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('loxaic.model_ref_slugs'))`);
    return fn(tx);
  });
}
