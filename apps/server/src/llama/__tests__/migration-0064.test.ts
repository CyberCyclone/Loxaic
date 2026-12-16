import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { db, eq, sql } from "@loxaic/db";
import { localModels } from "@loxaic/db/schema";
import { normalizeContextStages } from "../context-stages.ts";
import { presetLines, type LoadSettings } from "../load-settings.ts";

/**
 * Migration 0064 turns stored context lengths from the whole load's
 * `ctx-size` into the per-conversation figure the setting now means. Its
 * statement is run here as written, scoped to this suite's own rows so the
 * shared database's other models are left alone.
 */
const migration = readFileSync(new URL("../../../../../packages/db/drizzle/0064_context_per_conversation.sql", import.meta.url), "utf8");
const statement = migration
  .split("\n")
  .filter((l) => !l.startsWith("--"))
  .join("\n")
  .trim()
  .replace(/;\s*$/, "");

describe("migration 0064's context per conversation", () => {
  const host = `test-mig64-${randomUUID()}`;

  afterAll(async () => {
    await db.delete(localModels).where(eq(localModels.hostId, host));
  });

  async function model(loadSettings: LoadSettings, contextStages: unknown = null): Promise<string> {
    const id = `test/mig64-${randomUUID().slice(0, 8)}:Q4_K_M`;
    await db.insert(localModels).values({
      id,
      hostId: host,
      repo: id.split(":")[0],
      revision: "0".repeat(40),
      quant: "Q4_K_M",
      files: [{ path: "m.gguf", size: 1, sha256: null }],
      sizeBytes: 1,
      status: "ready",
      displayName: "m",
      publisher: "test",
      meta: { nCtxTrain: 262144, nLayers: 28 },
      loadSettings,
      contextStages,
    });
    return id;
  }

  async function rowOf(id: string): Promise<{ loadSettings: unknown; contextStages: unknown }> {
    const [row] = await db.select({ loadSettings: localModels.loadSettings, contextStages: localModels.contextStages }).from(localModels).where(eq(localModels.id, id));
    return row;
  }

  it("divides a split load's context and stages by its slots, so llama.cpp gets the ctx-size it had", async () => {
    const stages = { enabled: true, whoMayChange: "everyone", whenFull: "compact", stages: [{ ctxSize: 2097152 }, { ctxSize: 4194304, cacheTypeK: "q8_0", ropeScale: 4 }] };
    const split = await model({ ctxSize: 1048576, parallel: 4, kvUnified: false, threads: 8 }, stages);
    // `parallel` set and `kvUnified` unset is split too (llama.cpp unifies only
    // while `parallel` is unset).
    const implicit = await model({ ctxSize: 65536, parallel: 2 });
    // Stages with a blank base context.
    const blank = await model({ parallel: 4 }, { ...stages, stages: [{ ctxSize: 4194304 }] });
    // Converted too, but kept valid: a context under the 512 floor once
    // shared out, stages that would stop growing, and a stage past 32 bits
    // once per slot.
    const tiny = await model({ ctxSize: 1024, parallel: 4 });
    const collapsing = await model({ ctxSize: 4096, parallel: 4 }, { ...stages, stages: [{ ctxSize: 4097 }, { ctxSize: 4098 }] });
    const huge = await model({ ctxSize: 2147483644, parallel: 4 }, { ...stages, stages: [{ ctxSize: 2147483645 }] });

    const unified = await model({ ctxSize: 1048576, parallel: 4, kvUnified: true }, stages);
    const one = await model({ ctxSize: 65536, parallel: 1 });
    const unset = await model({ ctxSize: 65536 }, stages);

    await db.execute(sql.raw(`${statement} AND "host_id" = '${host}'`));

    const after = await rowOf(split);
    expect(after.loadSettings).toEqual({ ctxSize: 262144, parallel: 4, kvUnified: false, threads: 8 });
    expect(after.contextStages).toEqual({ ...stages, stages: [{ ctxSize: 524288 }, { ctxSize: 1048576, cacheTypeK: "q8_0", ropeScale: 4 }] });
    expect(presetLines(after.loadSettings as LoadSettings, { mmprojPath: null })).toContain("ctx-size = 1048576");

    expect((await rowOf(implicit)).loadSettings).toEqual({ ctxSize: 32768, parallel: 2 });
    expect(await rowOf(blank)).toEqual({ loadSettings: { parallel: 4 }, contextStages: { ...stages, stages: [{ ctxSize: 1048576 }] } });
    const meta = { nCtxTrain: 262144, nLayers: 28 };
    const tinyAfter = await rowOf(tiny);
    expect(tinyAfter.loadSettings).toEqual({ ctxSize: 512, parallel: 4 });
    expect(presetLines(tinyAfter.loadSettings as LoadSettings, { mmprojPath: null })).toContain("ctx-size = 2048");
    const collapsed = await rowOf(collapsing);
    expect(collapsed).toEqual({ loadSettings: { ctxSize: 1024, parallel: 4 }, contextStages: { ...stages, stages: [{ ctxSize: 1025 }, { ctxSize: 1026 }] } });
    expect(() => normalizeContextStages(collapsed.contextStages, meta, collapsed.loadSettings as LoadSettings)).not.toThrow();
    const hugeAfter = await rowOf(huge);
    expect(hugeAfter).toEqual({ loadSettings: { ctxSize: 536870911, parallel: 4 }, contextStages: { ...stages, stages: [] } });
    expect(presetLines(hugeAfter.loadSettings as LoadSettings, { mmprojPath: null })).toContain("ctx-size = 2147483644");

    expect(await rowOf(unified)).toEqual({ loadSettings: { ctxSize: 1048576, parallel: 4, kvUnified: true }, contextStages: stages });
    expect((await rowOf(one)).loadSettings).toEqual({ ctxSize: 65536, parallel: 1 });
    expect(await rowOf(unset)).toEqual({ loadSettings: { ctxSize: 65536 }, contextStages: stages });
  });
});
