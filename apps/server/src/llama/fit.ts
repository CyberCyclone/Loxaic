import { FIT_CTX_FLOOR, fitSizes, kvSequences, loadContext, type LoadSettings } from "./load-settings.ts";
import type { MemoryBreakdown } from "./memory.ts";
import type { WeightReason } from "./weight-report.ts";
import { CACHE_BYTES, DEFAULT_DRAFT_MAX, DEFAULT_SLOTS, DEFAULT_UBATCH, mtpCost, mtpKvBytes, shapeCost, type ModelShape } from "./shape.ts";

/**
 * Will a model fit? The label every screen shows beside a download, computed
 * here and only here so the search results, the quant list, the installed rows
 * and the settings sheet can never disagree.
 *
 * It is an estimate, and says so by construction: weights are exact (file
 * sizes); the KV cache, recurrent state and compute buffers come from the
 * model's attention layout (shape.ts, measured against llama.cpp's own
 * allocations) when the file described it, and from a rough per-layer figure
 * when it did not — `basis` says which. The thresholds are generous at the top and
 * honest at the bottom — "might fit" covers the band where llama.cpp's own
 * `--fit` (on by default) would shrink the context or leave a few layers on the
 * CPU to make it load. `unknown` when memory could not be measured, and never
 * reported as "will fit".
 */

export type FitLabel = "will-fit" | "might-fit" | "wont-fit" | "unknown";

export interface FitEstimate {
  label: FitLabel;
  /** What the model needs on the device(s), in bytes. */
  requiredBytes: number;
  /** What the device(s) have, or null when unknown. */
  availableBytes: number | null;
  /** Where the estimate is measured against. */
  target: "gpu" | "cpu";
  /** How `availableBytes` is made up on a GPU — free now, what our unpinned
   * models would give back, what pinned models and other programs hold. Absent
   * for the CPU and before a runtime has listed its devices. */
  breakdown?: MemoryBreakdown | null;
  /** `shape` when priced from the model's own attention layout, `rough` when
   * the file did not describe it (search results, older downloads). */
  basis?: "shape" | "rough";
  /** `measured` when llama.cpp said where the weights go (weight-report.ts),
   * `estimate` when the whole file size stood in for them — an upper bound,
   * since llama.cpp may keep tensors off the GPU. Absent from an older server. */
  weightsBasis?: "measured" | "estimate";
  /** A measurement is under way; the estimate stands until it lands. */
  pending?: boolean;
  /** Why the weights could not be measured, when they could not. */
  weightsReason?: WeightReason;
  /** For `cannot-load`, llama.cpp's own words. */
  weightsDetail?: string;
  /** What `requiredBytes` is made of, so the settings sheet can show what the
   * context and slots cost. Absent from an older server. */
  parts?: FitParts;
}

export interface FitParts {
  /** The weights (a separate MTP head's included) that go where the estimate
   * is measured: the GPU's share of them on a partial offload. */
  weightsBytes: number;
  /** The KV cache, counted only where it is kept on the device measured: the
   * model's, and an MTP head's or drafter's cache beside it. */
  kvBytes: number;
  /** Recurrent state and compute buffers, a draft's included. */
  otherBytes: number;
  /** The context each conversation is priced at, and how many conversations
   * hold one: the whole load is `perSequence × sequences` cells. */
  context: { perSequence: number; sequences: number };
}

export interface FitInput {
  /** Weights plus, when used, the vision projector. */
  weightBytes: number;
  nLayers?: number | null;
  /** The context length the model was trained for, when known. */
  nCtxTrain?: number | null;
  /** The attention layout from the GGUF header, when known. */
  shape?: ModelShape | null;
  settings?: LoadSettings;
  /** Memory of the devices models are offloaded to, or of system RAM when the
   * backend is CPU. Null when unknown. */
  memoryBytes: number | null;
  cpu: boolean;
  mtp?: MtpFitInput | null;
}

/** The MTP head the load drafts with, when MTP is on and the model has one:
 * its layer count and, for a separate head file, that file's size (a head
 * inside the model's own file is already in `weightBytes`). */
export interface MtpFitInput {
  layers: number;
  headBytes: number;
  /** A drafter head's own layout (Gemma 4's `gemma4-assistant`), a small
   * model of its own, priced from this rather than as more layers of the
   * main one. Measured against b11342 (Gemma 4 12B, CPU, flash attention):
   * its layers read the main model's cache (`shared_kv_layers` covers all
   * four, and llama.cpp allocates no KV buffer for them), and its compute
   * buffer is its own, 65 MiB at 8k and 89 MiB at 32k beside the main
   * model's 138 and 162, which `shapeCost` of this shape bounds from above. */
  drafterShape?: ModelShape | null;
}

/**
 * The whole context a model with no context length set is judged at: the
 * least llama.cpp's `--fit` may shrink it to, `FIT_CTX_FLOOR` (the preset's
 * `fit-ctx`) for each sequence sharing it. Never past the trained length: a
 * blank context loads at that whole, split between the slots, and `--fit`
 * only ever shrinks it. A model `--fit` leaves alone (`fitSizes`; the CPU,
 * where Loxaic sets every layer there) loads at its trained length.
 */
export function defaultFitCtx(nCtxTrain: number | null | undefined, settings: LoadSettings = {}, cpu = false): number {
  const trained = typeof nCtxTrain === "number" && nCtxTrain > 0 ? nCtxTrain : null;
  if (cpu || !fitSizes(settings)) return trained ?? FIT_CTX_FLOOR;
  const floor = FIT_CTX_FLOOR * kvSequences(settings);
  return trained === null ? floor : Math.min(trained, floor);
}

/** A typical grouped-query KV width (8 heads × 128), for a model whose file
 * did not describe its attention. Wrong for some models in either direction;
 * right enough to tell 4k of context from 128k. */
const KV_DIM = 1024;
const DEFAULT_LAYERS = 32;

/** The rough KV figure, for a model with no known shape. */
export function kvCacheBytes(ctx: number, nLayers: number, settings: LoadSettings = {}): number {
  const k = CACHE_BYTES[String(settings.cacheTypeK ?? "f16")] ?? 2;
  const v = CACHE_BYTES[String(settings.cacheTypeV ?? "f16")] ?? 2;
  return ctx * nLayers * KV_DIM * (k + v);
}

export function estimateFit(input: FitInput): FitEstimate {
  const settings = input.settings ?? {};
  const nLayers = input.shape?.nLayers ?? input.nLayers ?? DEFAULT_LAYERS;
  // The whole load's cells: a set context length is per conversation.
  const ctx = loadContext(settings) ?? defaultFitCtx(input.nCtxTrain, settings, input.cpu);

  let contextBytes: number;
  let kv: number;
  let basis: "shape" | "rough";
  const mtp = input.mtp ?? null;
  const draftMax = typeof settings.mtpDraftMax === "number" ? settings.mtpDraftMax : DEFAULT_DRAFT_MAX;
  const costInput = {
    ctx,
    slots: typeof settings.parallel === "number" ? settings.parallel : DEFAULT_SLOTS,
    ubatch: typeof settings.ubatchSize === "number" ? settings.ubatchSize : DEFAULT_UBATCH,
    cacheTypeK: String(settings.cacheTypeK ?? "f16"),
    cacheTypeV: String(settings.cacheTypeV ?? "f16"),
    flashAttention: settings.flashAttention !== "off",
  };
  // A drafter head is a context of its own shape, whatever the model's is.
  const drafter = mtp?.drafterShape ? shapeCost(mtp.drafterShape, costInput) : null;
  if (input.shape) {
    const cost = shapeCost(input.shape, costInput);
    kv = cost.kvBytes;
    contextBytes = cost.recurrentBytes + cost.computeBytes;
    if (drafter) {
      kv += drafter.kvBytes;
      contextBytes += drafter.recurrentBytes + drafter.computeBytes;
    } else if (mtp) {
      // The head's cache is a KV cache like the model's, and goes where the
      // model's does; the rest of its draft context stays on the GPU.
      const headKv = mtpKvBytes(input.shape, mtp.layers, ctx);
      kv += headKv;
      contextBytes += mtpCost(input.shape, mtp.layers, draftMax, costInput) - headKv;
    }
    basis = "shape";
  } else {
    kv = kvCacheBytes(ctx, nLayers, settings);
    // Compute buffers: a few hundred MB plus a slice proportional to the model.
    contextBytes = 300 * 1024 * 1024 + input.weightBytes * 0.05;
    if (drafter) {
      kv += drafter.kvBytes;
      contextBytes += drafter.recurrentBytes + drafter.computeBytes;
    } else if (mtp) {
      // The head's own cache and a second compute buffer, as roughly. The
      // cache is f16 whatever the model's is, as on the measured path.
      kv += kvCacheBytes(ctx, mtp.layers);
      contextBytes += 300 * 1024 * 1024;
    }
    basis = "rough";
  }
  // A separate head's weights go wherever the model's do.
  const headBytes = mtp?.headBytes ?? 0;

  let weightsHere: number;
  let kvHere: number;
  if (input.cpu) {
    weightsHere = input.weightBytes + headBytes;
    kvHere = kv;
  } else {
    // A partial offload only needs its share of the weights on the GPU. The
    // KV cache follows it unless offloading the cache was switched off.
    const layers = settings.gpuLayers;
    const share = typeof layers === "number" ? Math.min(1, layers / (nLayers + 1)) : 1;
    weightsHere = (input.weightBytes + headBytes) * share;
    kvHere = settings.kvOffload === false ? 0 : kv;
  }
  const required = Math.round(weightsHere + kvHere + contextBytes);
  const sequences = kvSequences(settings);
  const parts: FitParts = {
    weightsBytes: Math.round(weightsHere),
    kvBytes: Math.round(kvHere),
    otherBytes: Math.round(contextBytes),
    context: { perSequence: Math.floor(ctx / sequences), sequences },
  };

  const target = input.cpu ? "cpu" : "gpu";
  if (input.memoryBytes === null || input.memoryBytes <= 0) {
    return { label: "unknown", requiredBytes: required, availableBytes: null, target, basis, parts };
  }
  return { label: labelFor(required, input.memoryBytes), requiredBytes: required, availableBytes: input.memoryBytes, target, basis, parts };
}

/** The label for needing `required` bytes out of `memory`. */
export function labelFor(required: number, memory: number | null): FitLabel {
  if (memory === null || memory <= 0) return "unknown";
  const ratio = required / memory;
  return ratio <= 0.85 ? "will-fit" : ratio <= 1.1 ? "might-fit" : "wont-fit";
}

const RANK: Record<FitLabel, number> = { "will-fit": 3, "might-fit": 2, unknown: 1, "wont-fit": 0 };

/** The best label among several quants — what a search result shows. */
export function bestFit(labels: FitLabel[]): FitLabel {
  return labels.reduce<FitLabel>((best, l) => (RANK[l] > RANK[best] ? l : best), labels.length ? "wont-fit" : "unknown");
}
