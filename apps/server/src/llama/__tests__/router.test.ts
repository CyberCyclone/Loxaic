import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import Fastify from "fastify";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { v4 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, eq } from "@loxaic/db";
import { localModels } from "@loxaic/db/schema";
import { invalidateLocalModelCache } from "../catalog.ts";
import {
  __resetRouterForTest,
  __routerPidForTest,
  __setHardwareForTest,
  ensureRuntime,
  routerEndpoint,
  runtimeView,
  stopLocalRuntime,
  syncPreset,
} from "../router.ts";
import { presetPath } from "../paths.ts";
import { routerModelName } from "../preset.ts";
import { __resetModelCachesForTest, listBackendModels, modelRunInfo } from "../../inference/models.ts";
import { ModelRefError, resolveModelRef } from "../../inference/providers.ts";
import { streamCompletion } from "../../inference/provider.ts";
import { acquireRunSlot } from "../../inference/scheduler.ts";
import { routerModelStatuses } from "../router.ts";

// The admin routes, mounted for real with only authentication stubbed — the
// deferral and the busy refusal are answers the *route* gives.
vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve("admin-router-test"),
  requireAdmin: () => Promise.resolve("admin-router-test"),
}));
const { adminLocalModelRoutes } = await import("../../routes/admin-local-models.ts");
const app = Fastify();
adminLocalModelRoutes(app);

/**
 * The managed runtime end to end, against a fake `llama-server` that speaks
 * the router API (test-fixtures/fake-llama-server.mjs): start, list, stream,
 * enabled-is-a-server-side-gate, settings reaching the model on its next load,
 * crash recovery, and the two ways a machine with no usable GPU must *not*
 * quietly end up on the CPU.
 *
 * Rows are scoped by a per-suite `LOXAIC_INSTANCE_ID`, which is what
 * `local_models.host_id` keys on — the database is shared with every other
 * suite, and an enabled model here must not appear in theirs.
 */

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../test-fixtures/fake-llama-server.mjs");
const dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-router-"));
const host = `test-router-${uuid()}`;
const servable = `test/servable-${uuid().slice(0, 8)}:Q4_K_M`;
const disabled = `test/disabled-${uuid().slice(0, 8)}:Q4_K_M`;
/** Quants the real router renames when they are a section name (see
 * fake-llama-server.mjs's routerId): Unsloth's "UD-" and a lowercase one. */
const unsloth = `test/unsloth-${uuid().slice(0, 8)}:UD-Q5_K_XL`;
const lowercase = `test/lower-${uuid().slice(0, 8)}:q4_k_m`;
const loadLog = path.join(dir, "loads.jsonl");

const HW_GPU = { platform: "linux" as const, arch: "x64", gpus: [], flavour: "vulkan" as const, reason: null, ramBytes: 16 * 1024 ** 3 };

/** Rows inserted together share `now()`, and the listing orders on it, so each
 * gets its own time: `servable` must be the oldest, the one "default" picks. */
function row(id: string, enabled: boolean, createdAt: Date) {
  return {
    id,
    hostId: host,
    repo: id.split(":")[0],
    revision: "0".repeat(40),
    quant: "Q4_K_M",
    files: [{ path: "m.gguf", size: 1, sha256: null }],
    sizeBytes: 1,
    status: "ready" as const,
    enabled,
    displayName: id,
    publisher: "test",
    createdAt,
  };
}

async function collect(ref: string): Promise<string> {
  let text = "";
  for await (const ev of streamCompletion(ref, [{ role: "user", content: "hi" }])) {
    if (ev.type === "delta") text += ev.content;
  }
  return text;
}

async function waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function waitForAsync(pred: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  await app.ready();
  vi.stubEnv("LOXAIC_INSTANCE_ID", host);
  vi.stubEnv("LLAMA_DIR", dir);
  vi.stubEnv("LOXAIC_LLAMA_SERVER_BIN", FAKE);
  vi.stubEnv("LOXAIC_FAKE_ROUTER_LOG", loadLog);
  vi.stubEnv("MOCK_INFERENCE", "false");
  vi.stubEnv("LLAMA_MODE", "managed");
  await db.insert(localModels).values([
    row(servable, true, new Date(1_000)),
    row(disabled, false, new Date(2_000)),
    row(unsloth, true, new Date(3_000)),
    row(lowercase, true, new Date(4_000)),
  ]);
  invalidateLocalModelCache();
});

afterAll(async () => {
  await app.close();
  await __resetRouterForTest();
  await db.delete(localModels).where(eq(localModels.hostId, host));
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  __resetModelCachesForTest();
  invalidateLocalModelCache();
});

describe("managed runtime", () => {
  it("starts the router and serves only enabled models", async () => {
    await __resetRouterForTest();
    __setHardwareForTest(HW_GPU);
    await ensureRuntime();
    expect(runtimeView().state).toBe("running");
    expect(routerEndpoint()?.apiKey).toMatch(/^[0-9a-f]{48}$/);

    const models = await listBackendModels();
    const ids = models.map((m) => m.id);
    expect(ids).toContain(servable);
    expect(ids).not.toContain(disabled);
    // The preset carries only the servable model, and the default device set.
    const preset = readFileSync(presetPath(), "utf8");
    // Under its router name — see routerModelName.
    expect(preset).toContain(`[${routerModelName(servable)}]`);
    expect(preset).not.toContain(disabled);
    expect(preset).toContain("device = FAKE0");
  });

  it("streams through the router, with the random key it was started with", async () => {
    // The fake echoes the name it was asked for: the router name, not the id.
    expect(await collect(servable)).toBe(`Hello from ${routerModelName(servable)}`);
    const info = await modelRunInfo(servable);
    // The first request loaded it; the listing now reports its allocated window.
    __resetModelCachesForTest();
    expect((await modelRunInfo(servable))?.loaded).toBe(true);
    expect(info?.nativeRuntime).toBe(true);
    expect(info?.hostModel).toBe(true);
  });

  it("serves a model whose quant the router would rename, under the id it was downloaded as", async () => {
    // Beta, a downloaded "unsloth/…:UD-Q5_K_XL": the router listed it as
    // "…:Q5_K_XL", every chat answered "model … not found", and the listing
    // never saw it load. The id stays the user's reference everywhere; only
    // the name the router is given changes.
    for (const id of [unsloth, lowercase]) {
      expect(await collect(id)).toMatch(/^Hello from /);
      __resetModelCachesForTest();
      expect((await modelRunInfo(id))?.loaded).toBe(true);
      const listed = (await listBackendModels()).find((m) => m.id === id);
      expect(listed?.loaded).toBe(true);
    }
  });

  it("refuses a model that is downloaded but not enabled — at send time, not just in the picker", async () => {
    await expect(resolveModelRef(disabled)).rejects.toMatchObject({ code: "local_model_unavailable" });
    await expect(resolveModelRef("not/a-model:Q4")).rejects.toBeInstanceOf(ModelRefError);
  });

  it("resolves the no-model-named sentinel to a servable model instead of sending it to the router", async () => {
    const { upstreamModel } = await resolveModelRef("default");
    expect(upstreamModel).toBe(servable);
  });

  it("new load settings reach the model on its next load", async () => {
    await db.update(localModels).set({ loadSettings: { ctxSize: 2048, parallel: 2, kvUnified: false } }).where(eq(localModels.id, servable));
    invalidateLocalModelCache();
    const { deferred } = await syncPreset();
    expect(deferred).toBe(false);
    await collect(servable);
    const loads = readFileSync(loadLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; model: string; section: Record<string, string> });
    const last = loads.filter((l) => l.event === "load" && l.model === routerModelName(servable)).at(-1);
    // The context length is per conversation: two separate slots load it twice.
    expect(last?.section["ctx-size"]).toBe("4096");
    expect(last?.section.parallel).toBe("2");
    // And the window reported to clients is per slot.
    __resetModelCachesForTest();
    expect((await modelRunInfo(servable))?.windowTokens).toBe(2048);
  });

  it("restarts a router that dies", async () => {
    const before = __routerPidForTest();
    if (before === null) throw new Error("expected a live router");
    process.kill(before, "SIGKILL");
    await waitFor(() => runtimeView().state !== "running");
    await waitFor(() => runtimeView().state === "running" && __routerPidForTest() !== before, 15_000);
    expect(await collect(servable)).toContain("Hello");
  });
});

describe("changing a model that is answering someone", () => {
  /**
   * A reload unloads a model whose preset section changed — mid-generation,
   * if a run is using it. So while a built-in run holds a slot and the model
   * is loaded, the new settings wait; the admin is told they apply on the
   * next load; deleting it is refused; and the reload happens by itself once
   * the run lets go.
   */
  it("defers the reload, refuses the delete, and applies the settings once the run is done", async () => {
    // The previous case restarted the router; load the model on the new one.
    await collect(servable);
    expect((await routerModelStatuses()).get(servable)?.value).toBe("loaded");
    const holder = new AbortController();
    const slot = await acquireRunSlot({ signal: holder.signal, onQueued: () => undefined });
    if (!slot) throw new Error("expected a run slot");
    try {
      const patch = await app.inject({
        method: "PATCH",
        url: "/v1/admin/local-models/model",
        payload: { id: servable, loadSettings: { ctxSize: 3072 } },
      });
      expect(patch.statusCode).toBe(200);
      expect(patch.json<{ appliesOnNextLoad: boolean }>().appliesOnNextLoad).toBe(true);
      // Still loaded with the old settings: the run was not cut off.
      expect((await routerModelStatuses()).get(servable)?.value).toBe("loaded");

      const del = await app.inject({ method: "DELETE", url: `/v1/admin/local-models/model?id=${encodeURIComponent(servable)}` });
      expect(del.statusCode).toBe(409);
      expect(del.json<{ error: string }>().error).toMatch(/answering someone/);
    } finally {
      slot.release();
    }
    // The deferred reload fires once the built-in provider is idle, and the
    // model — loaded when the admin saved — comes back with the new settings
    // by itself, not on whoever's request happens next.
    const events = () =>
      readFileSync(loadLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { event: string; model: string; section: Record<string, string> });
    await waitForAsync(
      async () =>
        events().filter((l) => l.event === "load" && l.model === routerModelName(servable)).at(-1)?.section["ctx-size"] === "3072" &&
        (await routerModelStatuses()).get(servable)?.value === "loaded",
      10_000,
    );
    const mine = events().filter((l) => l.model === routerModelName(servable));
    expect(mine.at(-2)?.event).toBe("unload");
  });
});

describe("never silently on the CPU", () => {
  it("no GPU: needs-gpu, no router, and a request says why", async () => {
    // From a runtime that *was* running on a GPU, as after a Restart that
    // re-detects: the old device list must not survive into the no-GPU state.
    await __resetRouterForTest();
    __setHardwareForTest(HW_GPU);
    await ensureRuntime();
    expect(runtimeView().devices).toHaveLength(1);
    await stopLocalRuntime();
    __setHardwareForTest({ ...HW_GPU, flavour: null, gpus: [], reason: "No GPU was found on this machine." });
    await ensureRuntime();
    const view = runtimeView();
    expect(view.state).toBe("needs-gpu");
    expect(view.devices).toEqual([]);
    expect(view.gpuAvailable).toBe(false);
    expect(view.reason).toBe("No GPU was found on this machine.");
    expect(routerEndpoint()).toBeNull();
    await expect(collect(servable)).rejects.toThrow(/isn't running/);
  });

  it("a GPU build that finds no GPU is an error, not a CPU fallback", async () => {
    await __resetRouterForTest();
    __setHardwareForTest(HW_GPU);
    vi.stubEnv("LOXAIC_FAKE_DEVICES", ";");
    try {
      await ensureRuntime();
      expect(runtimeView().state).toBe("error");
      expect(runtimeView().reason).toMatch(/found no GPU/);
    } finally {
      vi.stubEnv("LOXAIC_FAKE_DEVICES", "");
    }
  });

  it("leaves a small display card out of the default device set", async () => {
    await __resetRouterForTest();
    __setHardwareForTest(HW_GPU);
    vi.stubEnv(
      "LOXAIC_FAKE_DEVICES",
      "Vulkan0: NVIDIA GeForce GT 1030 (2048 MiB, 1900 MiB free);Vulkan1: AMD Radeon Pro V620 (30720 MiB, 30000 MiB free)",
    );
    try {
      await ensureRuntime();
      expect(runtimeView().activeDevices).toEqual(["Vulkan1"]);
      expect(readFileSync(presetPath(), "utf8")).toContain("device = Vulkan1\n");
    } finally {
      vi.stubEnv("LOXAIC_FAKE_DEVICES", "");
    }
  });
});
