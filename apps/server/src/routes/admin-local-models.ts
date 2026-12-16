import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DEFAULT_PROVIDER_ID } from "@loxaic/types";
import { requireAdmin } from "../auth/middleware";
import { invalidateBackendModels } from "../inference/models.ts";
import { kickScheduler } from "../inference/scheduler.ts";
import {
  deleteLocalModelRow,
  getLocalModelRow,
  listLocalModelRows,
  mtpFitInput,
  mtpSource,
  rowMeta,
  rowMmproj,
  rowMtpHead,
  updateLocalModelRow,
  type LocalModelRow,
} from "../llama/catalog.ts";
import {
  cancelDownload,
  DownloadError,
  fitFor,
  freeDiskBytes,
  liveBytesDone,
  liveHeadBytesDone,
  onMtpHeadSettled,
  pauseDownload,
  queueDownload,
  quantTarget,
  queueMtpHead,
  removeMtpHead,
  removeFiles,
  resumeDownload,
} from "../llama/downloads.ts";
import {
  activeStageIndex,
  effectiveSettings,
  normalizeContextStages,
  rowStages,
  settingsForStage,
} from "../llama/context-stages.ts";
import { coerceExtraOptions, ExtraOptionError, normalizeExtraOptions, optionViews, type ExtraOption } from "../llama/extra-options.ts";
import { bestFit, type FitLabel } from "../llama/fit.ts";
import { HfError, repoDetails, repoFiles, searchModels, type HfSort } from "../llama/hf.ts";
import { checkMtpSetting, checkTableSetting, LOAD_SETTINGS, LoadSettingsError, normalizeLoadSettings } from "../llama/load-settings.ts";
import { refreshMemory } from "../llama/memory.ts";
import { cachedReportsForRepo, loadWeightCache, rememberProjector, requestWeights, rowTarget, rowWeights, weightStatus } from "../llama/weight-report.ts";
import { describePlacement, measuredFrom, type Placement } from "../llama/placement.ts";
import { measuredForPort } from "../llama/residency.ts";
import { loadErrorFor, loadRequested, NoRoomError, pinErrorFor, requestLoad, requestUnload, UnloadRefusedError } from "../llama/room.ts";
import { findRelease, listReleases, ReleasesError, type ReleaseRow } from "../llama/releases.ts";
import { OFFICIAL_TAG } from "../llama/runtime-assets.ts";
import {
  deleteRuntime,
  installing,
  listInstalledRuntimes,
  RUNTIME_MANIFEST,
  RuntimeInstallError,
  setRuntimePinned,
} from "../llama/runtime.ts";
import {
  customFlavour,
  findCustomBuild,
  forgetVersionDownload,
  installedForSelection,
  selectionKey,
  startVersionDownload,
} from "../llama/runtime-versions.ts";
import {
  currentOptions,
  ensureHardwareDetected,
  ensureRuntime,
  officialFlavour,
  runningRuntime,
  modelBusy,
  optionsUnavailableReason,
  rawPlacementFor,
  refreshRuntimeState,
  reloadPendingFor,
  routerModelStatuses,
  routerPid,
  runtimeView,
  skippedExtraOptions,
  syncPreset,
  unloadModel,
} from "../llama/router.ts";
import { slotCacheDiskWarning } from "../llama/slot-store.ts";
import {
  addCustomBuild,
  getLlamaMode,
  getLocalModelsSettings,
  getRouterExtraOptions,
  getRuntimeSelection,
  LocalModelsSettingsError,
  removeCustomBuild,
  setRouterExtraOptions,
  setRuntimeSelection,
  updateLocalModelsSettings,
  type RuntimeSelection,
} from "../llama/settings.ts";

/**
 * The admin screen for local models: the llama.cpp runtime, HuggingFace
 * search, downloads, and which downloaded models every user may pick.
 *
 * Every route is `requireAdmin`: downloading is deployment-wide disk and
 * bandwidth, enabling a model offers it to every user, and the runtime's
 * backend decides whether the GPU is used at all.
 *
 * Model ids contain `/` and `:`, so per-model actions take the id in the body
 * (or the query, for DELETE) rather than the path.
 */

/**
 * Where each loaded model's memory is: llama.cpp's allocation log, and on
 * Linux the process's own VRAM and GTT (placement.ts, residency.ts).
 */
async function placementsFor(rows: LocalModelRow[], statuses: Map<string, { value: string; failed: boolean }>) {
  const out = new Map<string, Placement>();
  for (const row of rows) {
    if (statuses.get(row.id)?.value !== "loaded") continue;
    const raw = rawPlacementFor(row.id);
    if (!raw || raw.weights.length === 0) continue;
    const drm = await measuredForPort(routerPid(), raw.port).catch(() => null);
    out.set(row.id, describePlacement(raw, rowMeta(row).lookupTable?.bytes ?? null, drm ? measuredFrom(raw, drm) : null));
  }
  return out;
}

function modelView(
  row: LocalModelRow,
  loaded: Map<string, { value: string; failed: boolean }>,
  placements = new Map<string, Placement>(),
) {
  const meta = rowMeta(row);
  const status = loaded.get(row.id);
  const settings = effectiveSettings(row);
  const head = rowMtpHead(row);
  const extraOptions = coerceExtraOptions(row.extraOptions);
  return {
    id: row.id,
    repo: row.repo,
    publisher: row.publisher,
    displayName: row.displayName,
    quant: row.quant,
    sizeBytes: row.sizeBytes,
    bytesDone: row.status === "ready" ? row.sizeBytes : liveBytesDone(row),
    status: row.status,
    error: row.error,
    enabled: row.enabled,
    /** Kept loaded, never unloaded to make room (llama/room.ts). */
    pinned: row.pinned,
    /** Why a pinned model is not loaded, or null. */
    pinError: row.pinned ? pinErrorFor(row.id) : null,
    loadSettings: row.loadSettings,
    /** The context length, a stage's included, is per conversation
     * (load-settings.ts `loadContext`). A client edits an older server's,
     * which lacks this, as the whole load. */
    contextPerConversation: true as const,
    /** Options passed to llama.cpp as the admin typed them, and the keys
     * among them the build running now does not accept (left out of the
     * preset, so the router still starts). */
    extraOptions,
    extraOptionsSkipped: skippedExtraOptions(extraOptions),
    /** YaRN stages as stored (null until set up), and the stage the model
     * loads at now — 0 is standard. */
    contextStages: row.contextStages ?? null,
    activeStage: activeStageIndex(row),
    meta,
    hasVision: rowMmproj(row) !== null,
    /** Where an MTP head would come from (catalog.ts `mtpSource`). */
    mtpSource: mtpSource(row),
    /** A separate MTP head and its download, or null. */
    mtpHead: head
      ? {
          path: head.path,
          size: head.size,
          status: head.status,
          bytesDone: liveHeadBytesDone(row) ?? head.bytesDone,
          error: head.error,
          layers: head.layers,
        }
      : null,
    /** At the settings it loads with now, its active stage's included. */
    fit: fitFor(rowWeights(row, { vision: settings.vision }), meta, settings, row.id, mtpFitInput(row, settings)),
    /** The router's view: `loaded`, `loading`, `unloaded`, `sleeping`, or null
     * when it cannot be asked. */
    runtimeStatus: loadRequested(row.id) && status?.value !== "loaded" ? "loading" : (status?.value ?? null),
    loadFailed: status?.failed ?? false,
    /** Why a load an admin asked for, or a reload after a settings change,
     * did not happen — the same sentence a chat would get. */
    loadError: loadErrorFor(row.id, status?.value ?? null),
    /** Saved settings waiting for a reply to end before the model reloads
     * with them. */
    reloadPending: reloadPendingFor(row.id),
    /** Where its memory is while it is loaded, or null (not loaded, an older
     * runtime, or attach mode, whose log this server never sees). */
    placement: placements.get(row.id) ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function fullView() {
  await ensureHardwareDetected();
  await refreshRuntimeState();
  await refreshMemory();
  const rows = await listLocalModelRows();
  // Each downloaded model measured once per build and device set (a cached
  // answer starts nothing); the screen polls, so a figure lands on its own.
  await loadWeightCache();
  for (const row of rows) if (row.status === "ready") requestWeights(rowTarget(row));
  const statuses = await routerModelStatuses();
  const placements = await placementsFor(rows, statuses);
  // A reload whose prompt caches were not saved for want of disk: the admin is
  // the one who can free it.
  const disk = slotCacheDiskWarning();
  return {
    runtime: {
      ...runtimeView(),
      slotCacheDisk: disk ? { ...disk, modelName: rows.find((r) => r.id === disk.model)?.displayName ?? disk.model } : null,
    },
    settings: getLocalModelsSettings(),
    models: rows.map((r) => modelView(r, statuses, placements)),
    freeDiskBytes: await freeDiskBytes(),
    settingSpecs: LOAD_SETTINGS,
  };
}

/** Anything that changes which models are served or how. */
async function afterModelWrite(): Promise<{ deferred: boolean; reloading: string[] }> {
  // A loaded model whose settings changed is unloaded by the router's reload
  // and loaded again here, so saving means "reload it with these".
  const result = await syncPreset({ restoreLoaded: true }).catch((e: unknown) => {
    console.error(`[llama] preset sync failed: ${e instanceof Error ? e.message : String(e)}`);
    return { deferred: false, reloading: [] as string[] };
  });
  invalidateBackendModels(DEFAULT_PROVIDER_ID);
  kickScheduler(DEFAULT_PROVIDER_ID);
  return result;
}

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof DownloadError) return reply.code(err.status).send({ error: err.message });
  // Before LoadSettingsError, which it extends: the client marks the row.
  if (err instanceof ExtraOptionError) return reply.code(400).send({ error: err.message, index: err.index });
  if (err instanceof LoadSettingsError) return reply.code(400).send({ error: err.message });
  if (err instanceof LocalModelsSettingsError) {
    return reply.code(err.code === "envOverride" ? 409 : 400).send({ error: err.message, envOverride: err.code === "envOverride" });
  }
  if (err instanceof HfError) {
    return reply.code(err.status === 400 ? 400 : err.status === 404 ? 404 : 502).send({ error: err.message });
  }
  if (err instanceof ReleasesError) {
    return reply.code(err.status >= 400 && err.status < 500 ? err.status : 502).send({ error: err.message });
  }
  if (err instanceof RuntimeInstallError) return reply.code(400).send({ error: err.message });
  throw err;
}

/**
 * Choosing a llama.cpp version only means something where this server
 * installs and runs llama.cpp itself. In attach mode the version is the
 * sidecar's image, which the operator changes in Compose.
 */
function versionsUnavailable(reply: FastifyReply): boolean {
  const mode = getLlamaMode();
  if (mode === "managed") return false;
  void reply.code(409).send({
    error:
      mode === "attach"
        ? "This server does not run llama.cpp itself: its version is the llama.cpp container's image, set in Compose."
        : "Local models are switched off on this server (LLAMA_MODE=off).",
  });
  return true;
}

/**
 * An admin's extra llama.cpp options, checked against the build that will read
 * them. Clearing them needs no list, and neither does sending back what is
 * stored (the settings sheet sends every field on each save). Anything else
 * does, and without one the answer is 409 with the reason: a key nobody could
 * check is exactly the one that stops the router from starting.
 */
function checkedExtraOptions(raw: unknown, kept: readonly ExtraOption[]): ExtraOption[] {
  if (raw === null || (Array.isArray(raw) && raw.length === 0)) return [];
  const list = currentOptions();
  if (!list) {
    if (sameRows(raw, kept)) return [...kept];
    throw new DownloadError(optionsUnavailableReason() ?? "llama.cpp's options are not known yet.", 409);
  }
  return normalizeExtraOptions(raw, list, kept);
}

/** Whether a request's rows are the stored ones, give or take dashes and spaces. */
function sameRows(raw: unknown, kept: readonly ExtraOption[]): boolean {
  if (!Array.isArray(raw) || raw.length !== kept.length) return false;
  return raw.every((r: unknown, i) => {
    const row = r as { key?: unknown; value?: unknown } | null;
    return (
      typeof row?.key === "string" &&
      row.key.trim().replace(/^-+/, "") === kept[i].key &&
      (typeof row.value === "string" ? row.value.trim() : "") === kept[i].value
    );
  });
}

/** Where a third-party build comes from, as far as another admin needs to
 * know. Never the address itself: a download link can carry a token. */
function hostOfUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** A moment for work just started in the background (a restart, a download)
 * to show in the answer as begun, rather than the answer describing the state
 * before it. */
function settleBriefly(): Promise<void> {
  return new Promise((r) => setTimeout(r, 100));
}

/** Start the version that is now chosen, the way Restart does. */
async function restartOntoSelection() {
  void ensureRuntime({ restart: true });
  await settleBriefly();
  return fullView();
}

// A head finishing (or being refused) changes what the preset says for a model
// whose MTP setting was waiting on it.
onMtpHeadSettled(() => {
  void afterModelWrite();
});

function idFrom(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length < 300 ? value : null;
}

/**
 * Who may call these routes. The host's own are `requireAdmin`; a device node
 * (#371) registers them on an instance that never listens, behind its own
 * check (node/admin-allowlist.ts, dispatched by node/service.ts), and its
 * principal is nobody — the person asking is a user of the host, not of the
 * node's database.
 */
export type LocalModelAuthorize = (request: FastifyRequest, reply: FastifyReply) => Promise<string | null>;

export function adminLocalModelRoutes(app: FastifyInstance, opts: { authorize?: LocalModelAuthorize } = {}) {
  const authorize = opts.authorize ?? requireAdmin;
  /**
   * The whole screen in one answer, polled while anything is moving.
   *
   * Opening the screen is also what starts the runtime's first install — the
   * way LM Studio fetches its runtime on first launch. On a machine where no
   * GPU resolves, that ends in `needs-gpu` and nothing is downloaded: CPU is
   * only ever the admin's explicit choice.
   */
  app.get("/v1/admin/local-models", async (request, reply) => {
    await authorize(request, reply);
    const view = runtimeView();
    if (view.mode === "managed" && view.state === "not-installed") void ensureRuntime();
    return fullView();
  });

  app.post("/v1/admin/local-models/runtime/restart", async (request, reply) => {
    await authorize(request, reply);
    void ensureRuntime({ restart: true });
    await settleBriefly();
    return fullView();
  });


  // ── Which llama.cpp runs (#270) ─────────────────────────────────────────

  /**
   * The picker: official releases a page at a time (or one, by tag), the
   * third-party builds that were added, and which of all of them are on this
   * machine's disk. `official.unavailable` says why there is no release list
   * when there is none to give; the rest of the answer still stands.
   */
  app.get("/v1/admin/local-models/runtime/versions", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    const { page, q } = request.query as { page?: string; q?: string };
    const chosen = getRuntimeSelection();
    const installed = await listInstalledRuntimes();
    const flavour = await officialFlavour();

    let releases: ReleaseRow[] = [];
    let hasMore = false;
    let stale: { since: string; retryAt: string | null } | null = null;
    let unavailable: string | null = null;
    const tagQuery = typeof q === "string" ? q.trim().toLowerCase() : "";
    if (flavour === null) {
      unavailable = "llama.cpp has no backend to run on here yet. Choose one under Runtime settings, then pick a version.";
    } else {
      try {
        if (tagQuery) {
          // A bare number is the tag without its "b".
          const tag = /^\d+$/.test(tagQuery) ? `b${tagQuery}` : tagQuery;
          const found = OFFICIAL_TAG.test(tag) ? await findRelease(tag, flavour) : { row: null, stale: null };
          releases = found.row ? [found.row] : [];
          stale = found.stale;
        } else {
          const got = await listReleases(Number(page) || 1, flavour);
          releases = got.releases;
          hasMore = got.hasMore;
          stale = got.stale;
        }
      } catch (err) {
        if (!(err instanceof ReleasesError)) throw err;
        // The downloaded versions and third-party builds are still worth
        // showing when GitHub is not: switching between them needs no network.
        unavailable = err.message;
      }
    }
    const onDisk = new Set(
      installed.filter((r) => r.source !== "custom" && flavour !== null && r.flavour === flavour).map((r) => r.tag),
    );
    const selectedTag = chosen.selected.kind === "official" ? chosen.selected.tag : null;
    return {
      selected: chosen.selected,
      envPinned: chosen.envPinned,
      flavour,
      bundled: {
        tag: RUNTIME_MANIFEST.tag,
        downloaded: onDisk.has(RUNTIME_MANIFEST.tag),
        inUse: chosen.selected.kind === "bundled",
      },
      official: {
        releases: releases.map((r) => ({ ...r, downloaded: onDisk.has(r.tag), inUse: r.tag === selectedTag })),
        hasMore,
        stale,
        unavailable,
        /** Every release on disk for this backend, on this page or not: what
         * can be switched to right now. */
        downloadedTags: [...onDisk].sort((a, b) => Number(b.slice(1)) - Number(a.slice(1))),
      },
      customAllowed: chosen.customAllowed,
      custom: chosen.customBuilds.map((b) => ({
        id: b.id,
        name: b.name,
        host: hostOfUrl(b.url),
        backend: b.backend,
        sha256: b.sha256Actual,
        sha256Expected: b.sha256Expected,
        addedAt: b.addedAt,
        downloaded: installed.some((r) => r.customId === b.id),
        inUse: chosen.selected.kind === "custom" && chosen.selected.id === b.id,
      })),
    };
  });

  /** Download an official release for this machine's backend, in the
   * background. Nothing running is touched. */
  app.post("/v1/admin/local-models/runtime/versions/download", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    const tag = idFrom((request.body as { tag?: unknown } | null)?.tag);
    if (!tag || !OFFICIAL_TAG.test(tag)) return reply.code(400).send({ error: "tag must be a llama.cpp release tag, such as b11342" });
    const flavour = await officialFlavour();
    if (flavour === null) return reply.code(409).send({ error: "Choose a backend under Runtime settings before downloading a version." });
    const selected: RuntimeSelection = { kind: "official", tag };
    forgetVersionDownload(selectionKey(selected, flavour));
    startVersionDownload(selected, flavour);
    await settleBriefly();
    return fullView();
  });

  /** Remove a downloaded official release from this machine. */
  app.delete("/v1/admin/local-models/runtime/versions", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    const tag = idFrom((request.query as { tag?: unknown }).tag);
    if (!tag || !OFFICIAL_TAG.test(tag)) return reply.code(400).send({ error: "tag must be a llama.cpp release tag" });
    // What "Switch back to the bundled version" starts, with no download in
    // the way — and an upgrade would only fetch it again.
    if (tag === RUNTIME_MANIFEST.tag) return reply.code(409).send({ error: "The bundled version is kept." });
    const { selected } = getRuntimeSelection();
    if (selected.kind === "official" && selected.tag === tag) {
      return reply.code(409).send({ error: "This version is the one in use. Switch to another version first." });
    }
    const running = runningRuntime();
    for (const r of await listInstalledRuntimes()) {
      if (r.source === "custom" || r.tag !== tag) continue;
      if (installing(r.key) || r.key === running?.key) {
        return reply.code(409).send({ error: "This version is still in use. Try again in a moment." });
      }
      await deleteRuntime(r);
      forgetVersionDownload(r.key);
    }
    return fullView();
  });

  /** Add a third-party build by its download address, and start fetching it. */
  app.post("/v1/admin/local-models/runtime/custom", async (request, reply) => {
    const userId = await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    try {
      const build = await addCustomBuild(request.body, userId);
      // This is a binary the server will run, from an address a person typed:
      // who added it belongs in the log as well as the row.
      console.log(`[llama] third-party build "${build.name}" (${hostOfUrl(build.url)}) added by ${userId ?? "a device node's owner"}`);
      startVersionDownload({ kind: "custom", id: build.id }, customFlavour(build.backend));
    } catch (err) {
      return fail(reply, err);
    }
    await settleBriefly();
    return reply.code(201).send(await fullView());
  });

  /** Try a third-party build's download again. */
  app.post("/v1/admin/local-models/runtime/custom/:id/download", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    const build = findCustomBuild((request.params as { id: string }).id);
    if (!build) return reply.code(404).send({ error: "No such third-party build" });
    const selected: RuntimeSelection = { kind: "custom", id: build.id };
    forgetVersionDownload(selectionKey(selected, customFlavour(build.backend)));
    startVersionDownload(selected, customFlavour(build.backend));
    await settleBriefly();
    return fullView();
  });

  /** Forget a third-party build and remove its files. */
  app.delete("/v1/admin/local-models/runtime/custom/:id", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    const build = findCustomBuild((request.params as { id: string }).id);
    if (!build) return reply.code(404).send({ error: "No such third-party build" });
    const selected: RuntimeSelection = { kind: "custom", id: build.id };
    const key = selectionKey(selected, customFlavour(build.backend));
    if (installing(key) || runningRuntime()?.key === key) {
      return reply.code(409).send({ error: "This build is still in use. Try again in a moment." });
    }
    try {
      await removeCustomBuild(build.id);
    } catch (err) {
      return fail(reply, err);
    }
    const installed = await installedForSelection(selected, customFlavour(build.backend));
    if (installed) await deleteRuntime(installed);
    forgetVersionDownload(key);
    return fullView();
  });

  /**
   * Switch to a version. It must already be on this machine: downloading is
   * its own step, so that pressing Switch is only ever "restart onto this",
   * never "restart, and then find out the download fails". The bundled
   * version is the exception — it is what an install always has or fetches.
   */
  app.post("/v1/admin/local-models/runtime/select", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      let flavour = await officialFlavour();
      if (body.kind === "custom" && typeof body.id === "string") {
        const build = findCustomBuild(body.id);
        if (!build) return await reply.code(404).send({ error: "No such third-party build" });
        flavour = customFlavour(build.backend);
      }
      if (body.kind !== "bundled") {
        if (flavour === null) return await reply.code(409).send({ error: "Choose a backend under Runtime settings first." });
        const candidate =
          body.kind === "official" && typeof body.tag === "string" && OFFICIAL_TAG.test(body.tag)
            ? ({ kind: "official", tag: body.tag } as const)
            : body.kind === "custom" && typeof body.id === "string"
              ? ({ kind: "custom", id: body.id } as const)
              : null;
        const installed = candidate ? await installedForSelection(candidate, flavour).catch(() => null) : null;
        if (candidate && !installed) return await reply.code(409).send({ error: "Download this version first, then switch to it." });
        await setRuntimeSelection(body);
        // Chosen by name: it stays on disk until an admin removes it. Only
        // once the choice has been accepted — a refused switch (an env pin)
        // must not exempt the build from pruning for good (found in review).
        if (installed) await setRuntimePinned(installed, true).catch(() => undefined);
      } else {
        await setRuntimeSelection(body);
      }
    } catch (err) {
      return fail(reply, err);
    }
    return restartOntoSelection();
  });

  /** Back to the build this version of Loxaic was tested with. */
  app.post("/v1/admin/local-models/runtime/revert", async (request, reply) => {
    await authorize(request, reply);
    if (versionsUnavailable(reply)) return reply;
    try {
      await setRuntimeSelection({ kind: "bundled" });
    } catch (err) {
      return fail(reply, err);
    }
    return restartOntoSelection();
  });

  app.patch("/v1/admin/local-models/settings", async (request, reply) => {
    await authorize(request, reply);
    const { extraOptions: rawExtra, ...body } = (request.body ?? {}) as Record<string, unknown>;
    let extraChanged = false;
    try {
      // Checked before anything is written, so a refused option leaves the
      // rest of the request unapplied too.
      const extra = rawExtra === undefined ? null : checkedExtraOptions(rawExtra, getRouterExtraOptions());
      if (Object.keys(body).length > 0 || extra === null) await updateLocalModelsSettings(body);
      if (extra !== null) {
        extraChanged = JSON.stringify(extra) !== JSON.stringify(getRouterExtraOptions());
        await setRouterExtraOptions(extra);
      }
    } catch (err) {
      return fail(reply, err);
    }
    // Backend, devices and the options for every model are process arguments
    // or preset globals: the runtime restarts to take them (attach mode can
    // only rewrite the preset). The loaded-model limit is Loxaic's own
    // (room.ts) and a token change needs nothing.
    if (body.backend !== undefined || body.devices !== undefined || (extraChanged && getLlamaMode() === "managed")) {
      void ensureRuntime({ restart: true });
      await settleBriefly();
    } else if (extraChanged) {
      await afterModelWrite();
    }
    return fullView();
  });

  /**
   * The options the build running now lists in its `--help`, with why any of
   * them may not be set here: for checking extra options as they are typed and
   * saying what each does. `options` is null, with `unavailable` saying why,
   * when the build has not been (or could not be) asked.
   */
  app.get("/v1/admin/local-models/runtime/options", async (request, reply) => {
    await authorize(request, reply);
    const list = currentOptions();
    return { options: list ? optionViews(list) : null, unavailable: list ? null : optionsUnavailableReason() };
  });

  app.get("/v1/admin/local-models/hf/search", async (request, reply) => {
    await authorize(request, reply);
    const q = request.query as Record<string, string | undefined>;
    const sort: HfSort = q.sort === "likes" || q.sort === "trending" || q.sort === "recent" ? q.sort : "downloads";
    try {
      await ensureHardwareDetected();
      await refreshMemory();
      const results = await searchModels({ q: q.q, author: q.author, sort, vision: q.vision === "1" || q.vision === "true" });
      const rows = await listLocalModelRows();
      await loadWeightCache();
      return {
        results: results.map((r) => {
          // A repo whose quants llama.cpp has measured here (its details were
          // opened, or it is downloaded) is labelled by its best measured
          // quant. Otherwise a search result has no file list, so the label is
          // an estimate for a typical 4-bit quant of a model this size (~0.6
          // bytes a parameter), and says so.
          // The best of what is known: any measured quant, priced with the
          // projector as the details sheet prices it, and the 4-bit estimate.
          // Measured only when a measurement is what gives the best label;
          // one big quant measured "won't fit" must not hide that a 4-bit
          // one would.
          const measured = cachedReportsForRepo(r.repo).map(
            (m) => fitFor({ status: { report: m.report, pending: false, reason: null }, fileBytes: 0, projectorBytes: r.vision ? m.projectorBytes : 0 }, {}).label,
          );
          const estimate: FitLabel = r.params ? fitFor(r.params * 0.6, {}).label : "unknown";
          const bestMeasured = measured.length > 0 ? bestFit(measured) : null;
          const fit = bestMeasured ? bestFit([bestMeasured, estimate]) : estimate;
          return {
            ...r,
            fit,
            fitBasis: bestMeasured !== null && bestMeasured === fit ? ("measured" as const) : ("estimate" as const),
            downloaded: rows.filter((m) => m.repo === r.repo).map((m) => m.quant),
          };
        }),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // A repository's MTP heads and nothing else, for the settings sheet: two
  // HuggingFace requests (the revision and its file list) where the details
  // route above makes four, the model card among them, and prices every quant.
  app.get("/v1/admin/local-models/hf/mtp-heads", async (request, reply) => {
    await authorize(request, reply);
    const { repo } = request.query as { repo?: string };
    try {
      const files = await repoFiles(repo ?? "");
      return { revision: files.revision, mtpHeads: files.mtpHeads };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get("/v1/admin/local-models/hf/details", async (request, reply) => {
    await authorize(request, reply);
    const { repo } = request.query as { repo?: string };
    try {
      await ensureHardwareDetected();
      await refreshMemory();
      const details = await repoDetails(repo ?? "");
      const rows = await listLocalModelRows();
      await loadWeightCache();
      const meta = { nLayers: null };
      const mmprojSize = details.files.mmproj[0]?.size ?? 0;
      if (details.summary.vision) rememberProjector(details.summary.repo, details.files.revision, mmprojSize);
      const quants = details.files.quants.map((q) => {
        const row = rows.find((m) => m.id === `${details.summary.repo}:${q.quant}`);
        // Measured in the order shown, without waiting: the sheet asks again
        // while any quant is still `pending`. A downloaded quant is measured
        // from its own files; the rest from header-only stubs.
        const target = row?.status === "ready" && row.revision === details.files.revision ? rowTarget(row) : quantTarget(details.summary.repo, details.files.revision, q);
        requestWeights(target);
        // A quant already downloaded is measured as the model it is, so one
        // that is loaded (or pinned) counts its own memory as its own — the
        // same answer its installed row gives.
        const fit = fitFor(
          { status: weightStatus(target), fileBytes: q.sizeBytes, projectorBytes: details.summary.vision ? mmprojSize : 0 },
          meta,
          {},
          row?.id,
        );
        return { ...q, fit, downloadStatus: row?.status ?? null };
      });
      // Over every quant: an estimate is an upper bound, so an estimated
      // "will fit" is as true as a measured one.
      return {
        ...details,
        files: { ...details.files, quants },
        bestFit: bestFit(quants.map((q) => q.fit.label)),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Measure a repo's quants where no sandbox is available: llama.cpp reads
   * each quant's header outside one, which this machine does only when an
   * admin asks (weight-report.ts). Answers at once; the sheet polls.
   */
  app.post("/v1/admin/local-models/hf/measure", async (request, reply) => {
    await authorize(request, reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const files = await repoFiles(typeof body.repo === "string" ? body.repo : "");
      const repo = body.repo as string;
      for (const q of files.quants) requestWeights(quantTarget(repo, files.revision, q), { consent: true });
      reply.code(202);
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post("/v1/admin/local-models/downloads", async (request, reply) => {
    const userId = await authorize(request, reply);
    try {
      await ensureHardwareDetected();
      const row = await queueDownload(request.body ?? {}, userId);
      // A first download is the other thing that starts the runtime install.
      const view = runtimeView();
      if (view.mode === "managed" && view.state === "not-installed") void ensureRuntime();
      return await reply.code(201).send(modelView(row, new Map()));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post("/v1/admin/local-models/pause", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.body as { id?: unknown } | undefined)?.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await pauseDownload(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    return modelView(row, new Map());
  });

  app.post("/v1/admin/local-models/resume", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.body as { id?: unknown } | undefined)?.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await resumeDownload(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    return modelView(row, new Map());
  });

  app.post("/v1/admin/local-models/cancel", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.body as { id?: unknown } | undefined)?.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    try {
      const existed = await cancelDownload(id);
      if (!existed) return await reply.code(404).send({ error: "Model not found" });
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Change a downloaded model: enable it for everyone, pin it (keep it loaded),
   * rename it, or change its load settings. Settings are replaced whole (the sheet sends them all);
   * `null` for a key is llama.cpp's default. `appliesOnNextLoad` says the
   * model is in use right now and will pick the change up once it is idle.
   */
  app.patch("/v1/admin/local-models/model", async (request, reply) => {
    await authorize(request, reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const id = idFrom(body.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await getLocalModelRow(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    const patch: Parameters<typeof updateLocalModelRow>[1] = {};
    try {
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") throw new DownloadError("enabled must be true or false");
        if (body.enabled && row.status !== "ready") throw new DownloadError("A model can be enabled once it has finished downloading", 409);
        patch.enabled = body.enabled;
        // A pin keeps a model loaded for everyone to use; one nobody may use
        // would only hold the GPU. Disabling unpins.
        if (!body.enabled) patch.pinned = false;
      }
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean") throw new DownloadError("pinned must be true or false");
        const enabled = patch.enabled ?? row.enabled;
        if (body.pinned && (row.status !== "ready" || !enabled)) {
          throw new DownloadError("Only a model that is enabled for everyone can be pinned", 409);
        }
        patch.pinned = body.pinned;
      }
      if (body.displayName !== undefined) {
        const name = typeof body.displayName === "string" ? body.displayName.replace(/\p{Cc}/gu, "").trim() : "";
        if (!name || name.length > 80) throw new DownloadError("A display name is 1 to 80 characters");
        patch.displayName = name;
      }
      if (body.loadSettings !== undefined) {
        const settings = normalizeLoadSettings(body.loadSettings, rowMeta(row));
        checkMtpSetting(settings, mtpSource(row));
        checkTableSetting(settings, rowMeta(row));
        patch.loadSettings = settings;
      }
      if (body.contextStages !== undefined || body.loadSettings !== undefined) {
        // Stages are checked against the base settings they extend, whichever
        // of the two changed: raising the standard context past stage 1 must
        // be refused, not leave a stage that is smaller than standard.
        const base = (patch.loadSettings ?? row.loadSettings ?? {}) as Record<string, never>;
        const stages = normalizeContextStages(body.contextStages !== undefined ? body.contextStages : row.contextStages, rowMeta(row), base);
        if (body.contextStages !== undefined) patch.contextStages = stages;
        const count = stages?.enabled ? stages.stages.length : 0;
        if (row.activeStage > count) patch.activeStage = count;
      }
      if (body.extraOptions !== undefined) {
        const extra = checkedExtraOptions(body.extraOptions, coerceExtraOptions(row.extraOptions));
        patch.extraOptions = extra.length > 0 ? extra : null;
      }
    } catch (err) {
      return fail(reply, err);
    }
    if (Object.keys(patch).length === 0) return reply.code(400).send({ error: "nothing to update" });
    const updated = await updateLocalModelRow(id, patch);
    if (!updated) return reply.code(404).send({ error: "Model not found" });
    const { deferred, reloading } = await afterModelWrite();
    const statuses = await routerModelStatuses();
    return { ...modelView(updated, statuses), appliesOnNextLoad: deferred, reloading: reloading.includes(id) };
  });

  /**
   * Load a model now, making room the way a chat would. Answers at once with
   * the model `loading`; a load that fails later says why in `loadError`.
   * Refused (409) when pinned models leave no room.
   */
  app.post("/v1/admin/local-models/model/load", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.body as { id?: unknown } | undefined)?.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await getLocalModelRow(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    if (row.status !== "ready" || !row.enabled) {
      return reply.code(409).send({ error: "Only a model that is enabled for everyone can be loaded" });
    }
    try {
      await requestLoad(id);
    } catch (err) {
      return reply.code(409).send({ error: err instanceof NoRoomError ? err.message : err instanceof Error ? err.message : String(err) });
    }
    return reply.code(202).send(modelView(row, await routerModelStatuses()));
  });

  /** Unload a model now. Refused (409) while it is pinned, loading, or
   * answering someone. */
  app.post("/v1/admin/local-models/model/unload", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.body as { id?: unknown } | undefined)?.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await getLocalModelRow(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    try {
      await requestUnload(id, row.pinned);
    } catch (err) {
      if (err instanceof UnloadRefusedError) return reply.code(409).send({ error: err.message });
      throw err;
    }
    return modelView(row, await routerModelStatuses());
  });

  /** Fit and memory for settings the admin has not saved yet — the settings
   * sheet's live estimate. */
  app.post("/v1/admin/local-models/estimate", async (request, reply) => {
    await authorize(request, reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const id = idFrom(body.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await getLocalModelRow(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    try {
      const settings = normalizeLoadSettings(body.loadSettings ?? {}, rowMeta(row));
      const weights = rowWeights(row, { vision: settings.vision });
      // The draft stages, priced the way they would load: each one's context
      // and cache types on top of the draft base settings.
      const stagesDraft = body.contextStages !== undefined ? normalizeContextStages(body.contextStages, rowMeta(row), settings) : null;
      const draftRow = { ...row, loadSettings: settings, contextStages: stagesDraft ? { ...stagesDraft, enabled: true } : null };
      await refreshMemory();
      return {
        fit: fitFor(weights, rowMeta(row), settings, row.id, mtpFitInput(row, settings)),
        stages: (rowStages(draftRow)?.stages ?? []).map((_, i) => {
          const stage = settingsForStage(draftRow, i + 1);
          return fitFor(weights, rowMeta(row), stage, row.id, mtpFitInput(row, stage));
        }),
      };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /**
   * Download a multi-token-prediction head for a model in the list — one from
   * its repository's `MTP/` folder. The model stays usable throughout; the head
   * is checked once it is on disk (it must carry a head, for this model's
   * architecture, that the runtime can load) and only then used.
   */
  app.post("/v1/admin/local-models/model/mtp-head", async (request, reply) => {
    await authorize(request, reply);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const id = idFrom(body.id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    if (typeof body.path !== "string" || !body.path) return reply.code(400).send({ error: "path is required" });
    try {
      const row = await queueMtpHead(id, body.path);
      return await reply.code(201).send(modelView(row, await routerModelStatuses()));
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** Remove a model's separate head (stopping its download), which turns MTP
   * off unless the model carries its own. */
  app.delete("/v1/admin/local-models/model/mtp-head", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.query as { id?: unknown }).id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await removeMtpHead(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    const { deferred } = await afterModelWrite();
    return { ...modelView(row, await routerModelStatuses()), appliesOnNextLoad: deferred };
  });

  app.delete("/v1/admin/local-models/model", async (request, reply) => {
    await authorize(request, reply);
    const id = idFrom((request.query as { id?: unknown }).id);
    if (!id) return reply.code(400).send({ error: "id is required" });
    const row = await getLocalModelRow(id);
    if (!row) return reply.code(404).send({ error: "Model not found" });
    if (row.status !== "ready" && row.status !== "failed") {
      return reply.code(409).send({ error: "This model is still downloading — cancel it instead" });
    }
    if (await modelBusy(id)) {
      return reply
        .code(409)
        .send({ error: "This model is answering someone right now. Try again when it is idle, or disable it first." });
    }
    await unloadModel(id);
    await removeFiles(row);
    await deleteLocalModelRow(id);
    await afterModelWrite();
    return { ok: true };
  });
}
