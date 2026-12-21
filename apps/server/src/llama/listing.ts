import type { ModelInfo } from "@loxaic/types";
import { listServableModels, rowMeta, type LocalModelRow } from "./catalog.ts";
import { pendingStage, stageWindows } from "./context-stage-switch.ts";
import { activeStageIndex, effectiveSettings, rowStages } from "./context-stages.ts";
import { perRequestWindow, type LoadSettings } from "./load-settings.ts";
import { routerEndpoint, routerModelProps, routerModelStatuses, type RouterModelStatus } from "./router.ts";

/**
 * The built-in provider's models, as the picker and the run path see them.
 *
 * The list is **our** rows — downloaded and enabled — never whatever the
 * router happens to list, so a model an admin has not enabled cannot appear
 * (and `resolveModelRef` refuses it at send time as well). The router only
 * contributes live state: whether each model is loaded, and the window it was
 * actually allocated.
 */

interface ProviderStamp {
  id: string;
  name: string;
}

function toModelInfo(
  provider: ProviderStamp,
  row: LocalModelRow,
  live: { loaded: boolean; loading: boolean; nCtx: number | null },
): ModelInfo {
  // The settings it loads with now — its active YaRN stage's context.
  const settings = effectiveSettings(row);
  const meta = rowMeta(row);
  const trained = meta.nCtxTrain ?? null;
  const stages = rowStages(row);
  const windows = stages ? stageWindows(row) : null;
  const configured = typeof settings.ctxSize === "number" ? settings.ctxSize : null;
  // Before a load, predict the per-request window from the settings: a set
  // context length is per conversation already, and a blank one is the trained
  // length shared between the slots. Once loaded, the router's own per-slot
  // figure wins (see perRequestWindow).
  const predictedWindow = configured ?? (trained !== null ? perRequestWindow(settings, trained) : null);
  const window = live.nCtx ?? predictedWindow;
  return {
    id: row.id,
    display_name: row.displayName,
    quant: row.quant,
    format: "gguf",
    context_tokens: window ?? 8192,
    // The largest it can be loaded at: its largest stage, when that is past
    // what it was trained for.
    max_context_tokens: Math.max(trained ?? 0, window ?? 0, ...(windows ?? []).map((w) => w ?? 0)) || 8192,
    loaded_context_tokens: live.nCtx,
    context_source: live.nCtx !== null ? "loaded" : configured !== null ? "max" : trained !== null ? "trained" : "default",
    location: "server",
    host_id: null,
    host_name: null,
    price: 0,
    loaded: live.loaded,
    loading: live.loading,
    pinned: row.pinned,
    ...(meta.thinking ? { thinking: meta.thinking } : {}),
    ...(stages && windows
      ? {
          context_stage: {
            active: activeStageIndex(row),
            windows,
            pending: pendingStage(row.id),
            who_may_change: stages.whoMayChange,
            when_full: stages.whenFull,
          },
        }
      : {}),
    provider_id: provider.id,
    provider_name: provider.name,
    upstream_id: row.id,
  };
}

export async function listLocalModelInfos(provider: ProviderStamp): Promise<ModelInfo[]> {
  return (await listLocalModelsWithSlots(provider)).map((m) => m.info);
}

/** A model's count from the last time it was loaded, and the `parallel` it
 * was loaded with then. */
export interface RememberedSlots {
  count: number;
  parallel: unknown;
}

/**
 * How many requests one model serves at once, or null for "cannot say": the
 * count llama.cpp reports for it while loaded, else the count it had the last
 * time it was loaded (`remembered`) while its `parallel` is unchanged, else
 * the `parallel` it loads with. Pure; `totalSlots` is null when it is not
 * loaded or did not answer.
 *
 * The remembered count keeps a device's figure steady through an unload or a
 * missed `/props`: its host never takes back runs it admitted, so a figure
 * that dropped to the floor would have the node refuse their next requests
 * (node/service.ts), and every flap is a `models` message and a write.
 */
export function modelSlotCount(totalSlots: number | null, settings: LoadSettings, remembered?: RememberedSlots): number | null {
  if (totalSlots !== null && totalSlots > 0) return totalSlots;
  if (remembered && remembered.parallel === settings.parallel) return remembered.count;
  return typeof settings.parallel === "number" ? settings.parallel : null;
}

/** By model id: each model's count while it was last loaded, for
 * `listLocalModelsWithSlots`. Process-local, as the node is one process. */
const lastLoaded = new Map<string, RememberedSlots>();

/** The built-in provider's models with each one's own slot count
 * (`modelSlotCount`): what a device node offers its host (node/main.ts). */
export async function listLocalModelsWithSlots(provider: ProviderStamp): Promise<{ info: ModelInfo; slots: number | null }[]> {
  const rows = await listServableModels();
  if (rows.length === 0) return [];
  const statuses = routerEndpoint() ? await routerModelStatuses() : new Map<string, RouterModelStatus>();
  return Promise.all(
    rows.map(async (row) => {
      const status = statuses.get(row.id)?.value;
      const loaded = status === "loaded";
      const props = loaded ? await routerModelProps(row.id) : null;
      const settings = effectiveSettings(row);
      const total = props?.totalSlots ?? null;
      if (total !== null) lastLoaded.set(row.id, { count: total, parallel: settings.parallel });
      return {
        info: toModelInfo(provider, row, { loaded, loading: status === "loading", nCtx: props?.nCtx ?? null }),
        slots: modelSlotCount(total, settings, lastLoaded.get(row.id)),
      };
    }),
  );
}

/**
 * How many runs the built-in provider may hold at once, or null for "cannot
 * say" (the scheduler's floor of 1).
 *
 * One model: its slot count, as llama.cpp reports it once loaded, or its
 * `parallel` setting before. Several models: null, which the scheduler reads
 * as **1**. Runs on different models served side by side would make the
 * router load the second one while the first is mid-generation — and loading
 * it may unload the first between that run's tool calls (room.ts) — which is
 * the invisible over-estimate the scheduler's floor exists to prevent. An admin
 * who knows better pins the concurrency in Settings.
 *
 * A device node still sends this as its device-wide count, for hosts that
 * predate the per-model one (`listLocalModelsWithSlots`).
 */
export async function builtinSlots(): Promise<number | null> {
  const rows = await listServableModels();
  if (rows.length !== 1 || !routerEndpoint()) return null;
  const only = rows[0];
  const props = await routerModelProps(only.id);
  return modelSlotCount(props?.totalSlots ?? null, effectiveSettings(only));
}
