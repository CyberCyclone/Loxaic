import type {
  ContextStage,
  ContextStagesConfig,
  FitEstimate,
  FitLabel,
  LoadSettingSpec,
  LoadSettingValue,
  LoadSettings,
  LocalModel,
  LocalModelsView,
  LocalRuntimeView,
} from '@loxaic/api-client';
import { formatWindow } from './contextStages';

/**
 * Pure helpers for the Host models screen, kept out of the components so the
 * wording and the decisions — which warning, how often to poll, what a typed
 * value means — are unit-tested rather than only eyeballed.
 */

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${String(Math.round(bytes / 1024 ** 2))} MB`;
  if (bytes >= 1024) return `${String(Math.round(bytes / 1024))} KB`;
  return `${String(bytes)} B`;
}

export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatParams(n: number | null | undefined): string | null {
  if (!n) return null;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B params`;
  return `${String(Math.round(n / 1e6))}M params`;
}

/** The label a person reads. Never colour alone — the text says it. */
export const FIT_TEXT: Record<FitLabel, string> = {
  'will-fit': 'Will fit',
  'might-fit': 'Might fit',
  'wont-fit': "Won't fit",
  unknown: 'Fit unknown',
};

/** Whether a label was worked out from the file size rather than measured by
 * llama.cpp. An older server sends no basis, and its labels were estimates. */
export function isEstimate(fit: Pick<FitEstimate, 'weightsBasis'>): boolean {
  return fit.weightsBasis !== 'measured';
}

/**
 * The badge's words: the label, then what it is for, then whether it is an
 * estimate — and, while llama.cpp measures, that it is measuring. "Fit
 * unknown" is never called an estimate: there is no figure to estimate from.
 */
export function fitBadgeText(label: FitLabel, opts: { suffix?: string; estimate?: boolean; pending?: boolean } = {}): string {
  const base = opts.suffix ? `${FIT_TEXT[label]} ${opts.suffix}` : FIT_TEXT[label];
  if (label === 'unknown' || !opts.estimate) return base;
  return opts.pending ? `${base} (estimate, measuring…)` : `${base} (estimate)`;
}

/**
 * Why a label is an estimate, in a sentence, or null when it was measured.
 * llama.cpp's own words for a model a build cannot load come from the model's
 * header in part; they are shown as text.
 */
export function weightsNote(fit: Pick<FitEstimate, 'weightsBasis' | 'pending' | 'weightsReason' | 'weightsDetail'>): string | null {
  if (!isEstimate(fit)) return null;
  const lead = 'Estimated from the file size';
  if (fit.pending) return `${lead} while llama.cpp works out where its weights go.`;
  switch (fit.weightsReason) {
    case 'no-runtime':
      return `${lead}: llama.cpp is not running here yet to measure it.`;
    case 'no-fit-tool':
      return `${lead}: this llama.cpp build cannot measure it (it has no llama-fit-params).`;
    case 'cannot-load':
      return `${lead}: this llama.cpp build cannot load it${fit.weightsDetail ? ` (${fit.weightsDetail})` : ''}. A newer build may.`;
    case 'no-sparse-files':
      return `${lead}: this disk cannot hold the header-only stand-in files used to measure it.`;
    case 'header-too-large':
      return `${lead}: its header is too large to measure.`;
    case 'invalid-header':
      return `${lead}: its header is not a well-formed GGUF, so llama.cpp was not asked to read it.`;
    case 'not-sandboxed':
      return `${lead}: measuring a model nobody has downloaded runs llama.cpp on a stranger's file, and this machine has no sandbox to do that in. Measure does it anyway.`;
    case 'measure-failed':
      return `${lead}: measuring it failed. It is tried again later.`;
    default:
      return `${lead}.`;
  }
}

/**
 * One line over a quant list whose labels are estimates for a reason that is
 * the machine's rather than a model's (no build to measure with, a disk
 * without sparse files): said once, not on every row. A model a build cannot
 * load says so on its own row; quants still being measured say nothing here.
 */
export function listEstimateNote(quants: readonly { fit: Pick<FitEstimate, 'weightsBasis' | 'pending' | 'weightsReason' | 'weightsDetail'> }[] | null | undefined): string | null {
  const first = quants?.find((q) => isEstimate(q.fit) && !q.fit.pending && q.fit.weightsReason && q.fit.weightsReason !== 'cannot-load');
  if (!first) return null;
  return `Labels marked (estimate) are ${(weightsNote(first.fit) ?? '').replace(/^Estimated/, 'estimated')}`;
}

/** Whether the list offers to measure its quants: some are estimates only
 * because this machine measures a file nobody downloaded on request. */
export function offersMeasure(quants: readonly { fit: Pick<FitEstimate, 'weightsReason'> }[] | null | undefined): boolean {
  return quants?.some((q) => q.fit.weightsReason === 'not-sandboxed') ?? false;
}

/** How soon the quant list asks again: while llama.cpp is still measuring
 * any quant, soon; otherwise never. */
export function detailsPollMs(quants: readonly { fit: Pick<FitEstimate, 'pending'> }[] | null | undefined): number | null {
  return quants?.some((q) => q.fit.pending) ? 1500 : null;
}

/** Semantic token classes per label — never numbered colours
 * (apps/mobile/AGENTS.md). */
export const FIT_CLASS: Record<FitLabel, string> = {
  'will-fit': 'bg-success/15 text-success',
  'might-fit': 'bg-warning/15 text-warning',
  'wont-fit': 'bg-destructive/15 text-destructive',
  unknown: 'bg-muted text-muted-foreground',
};

/** What the runtime card leads with. */
/** Below this, a share of memory is not worth a clause. */
const MENTION_BYTES = 512 * 1024 ** 2;

/**
 * What a fit estimate was measured against, in a sentence or two. The GPU rows
 * show each card's size, so without the breakdown "34 GB available" on two
 * 30 GB cards reads as a miscount rather than as another program holding most
 * of one card.
 */
export function describeFit(fit: FitEstimate): string {
  const note = fit.label === 'unknown' ? null : weightsNote(fit);
  const main = describeMemory(fit);
  return note ? `${main} ${note}` : main;
}

/**
 * What the estimate is made of, when the server says: "Weights 79.4 GB · KV
 * cache 4.6 GB (4 × 256K) · Buffers and state 4.6 GB". Null from an older
 * server, which sends the total alone.
 */
export function describeFitParts(fit: FitEstimate): string | null {
  const p = fit.parts;
  if (!p) return null;
  const ctx = p.context.sequences > 1 ? `${String(p.context.sequences)} × ${formatWindow(p.context.perSequence)}` : formatWindow(p.context.perSequence);
  return [`Weights ${formatBytes(p.weightsBytes)}`, `KV cache ${formatBytes(p.kvBytes)} (${ctx})`, `Buffers and state ${formatBytes(p.otherBytes)}`].join(' · ');
}

function describeMemory(fit: FitEstimate): string {
  const needs = `Needs about ${formatBytes(fit.requiredBytes)}`;
  if (!fit.availableBytes) return needs;
  if (fit.target === 'cpu') return `${needs} of ${formatBytes(fit.availableBytes)} RAM.`;
  const b = fit.breakdown;
  if (!b) return `${needs} of ${formatBytes(fit.availableBytes)} GPU memory.`;
  const gpus = b.deviceCount === 1 ? 'the GPU' : `${String(b.deviceCount)} GPUs`;
  const parts = [`${needs} of ${formatBytes(fit.availableBytes)} available on ${gpus} (${formatBytes(b.totalBytes)} in all).`];
  if (b.reclaimableBytes >= MENTION_BYTES) {
    parts.push(`That counts ${formatBytes(b.reclaimableBytes)} other models are using, which they give up when this one loads.`);
  }
  if (b.pinnedBytes >= MENTION_BYTES) parts.push(`Pinned models keep ${formatBytes(b.pinnedBytes)}.`);
  if (b.otherBytes >= MENTION_BYTES) parts.push(`Other programs are using ${formatBytes(b.otherBytes)}.`);
  return parts.join(' ');
}

export function runtimeHeadline(rt: LocalRuntimeView): string {
  switch (rt.state) {
    case 'off':
      return 'Host models are off';
    case 'not-installed':
      return 'Setting up llama.cpp…';
    case 'needs-gpu':
      return 'No supported GPU found';
    case 'installing':
      return 'Downloading llama.cpp…';
    case 'starting':
      return 'Starting llama.cpp…';
    case 'running':
      return rt.cpuActive ? 'Running on the CPU' : `Running on ${gpuSummary(rt)}`;
    case 'error':
      return 'llama.cpp is not running';
  }
}

/**
 * What the runtime card says during a restart, or null when there is none.
 * The phases are the server's (`RuntimeView.restart`); the pinned models'
 * progress comes from the list, which already carries each one's status.
 */
export function restartHeadline(
  rt: LocalRuntimeView,
  models: Pick<LocalModel, 'displayName' | 'pinned' | 'enabled' | 'runtimeStatus'>[],
  nowMs: number,
): string | null {
  const r = rt.restart;
  if (!r) return null;
  const secs = Math.max(0, Math.floor((nowMs - Date.parse(r.startedAt)) / 1000));
  const elapsed = Number.isFinite(secs) ? ` · ${formatElapsed(secs)}` : '';
  const lead = r.cause === 'crashed' ? 'llama.cpp stopped, starting it again' : 'Restarting llama.cpp';
  if (r.phase === 'stopping') return `${lead} · stopping models${elapsed}`;
  if (r.phase === 'starting') return `${lead} · starting${elapsed}`;
  const pinned = models.filter((m) => m.pinned && m.enabled);
  const done = pinned.filter((m) => m.runtimeStatus === 'loaded').length;
  const next = pinned.find((m) => m.runtimeStatus !== 'loaded');
  if (!next) return `${lead} · loading kept-loaded models${elapsed}`;
  return `${lead} · loading ${next.displayName} (${String(done + 1)} of ${String(pinned.length)})${elapsed}`;
}

function formatElapsed(secs: number): string {
  return secs < 60 ? `${String(secs)} s` : `${String(Math.floor(secs / 60))} min ${String(secs % 60)} s`;
}

export type ModelLoadState = 'loaded' | 'loading' | 'unloaded' | 'unknown';

/** Whether a host model is in memory now, from the router's answer. */
export function modelLoadState(m: Pick<LocalModel, 'runtimeStatus'>): ModelLoadState {
  if (m.runtimeStatus === 'loaded') return 'loaded';
  if (m.runtimeStatus === 'loading') return 'loading';
  if (m.runtimeStatus === 'unloaded' || m.runtimeStatus === 'sleeping') return 'unloaded';
  return 'unknown';
}

export const LOAD_STATE_TEXT: Record<ModelLoadState, string> = {
  loaded: 'Loaded',
  loading: 'Loading…',
  unloaded: 'Not loaded',
  // The router could not be asked: absence of an answer is not "Not loaded".
  unknown: 'Status unknown',
};

/** Why Unload is unavailable for a loaded model, or null when it is not. */
export function unloadBlockedReason(m: Pick<LocalModel, 'pinned'>): string | null {
  return m.pinned ? 'Kept loaded — turn off Keep loaded to unload it' : null;
}

/**
 * The row's one load action: Load, Cancel while it loads, or Unload — each with
 * why it is unavailable, or null. Nothing for a model nobody may use. Cancel
 * and Unload are the same request: the server stops a load under way.
 */
export type LoadAction = { kind: 'load' } | { kind: 'cancel' | 'unload'; blocked: string | null };

export function loadAction(m: Pick<LocalModel, 'enabled' | 'pinned' | 'runtimeStatus'>): LoadAction | null {
  if (!m.enabled) return null;
  const state = modelLoadState(m);
  if (state === 'loaded') return { kind: 'unload', blocked: unloadBlockedReason(m) };
  // A pinned model would only start loading again.
  if (state === 'loading') return { kind: 'cancel', blocked: m.pinned ? 'Kept loaded — turn off Keep loaded to cancel its load' : null };
  return { kind: 'load' };
}

/** Loaded models first, then the rest, each group in its existing order. */
export function loadedFirst<T extends Pick<LocalModel, 'runtimeStatus'>>(models: T[]): T[] {
  const rank = (m: T) => (modelLoadState(m) === 'loaded' ? 0 : modelLoadState(m) === 'loading' ? 1 : 2);
  return models.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map(({ m }) => m);
}

export function gpuSummary(rt: LocalRuntimeView): string {
  const active = rt.activeDevices === 'none' ? [] : rt.activeDevices;
  const devices = rt.devices.filter((d) => active.includes(d.name));
  if (devices.length > 0) return devices.map((d) => d.description).join(' + ');
  const gpus = rt.hardware?.gpus ?? [];
  return gpus.length > 0 ? gpus.map((g) => g.name).join(' + ') : 'the GPU';
}

/**
 * The warning shown before switching to the CPU. Two of them, because the two
 * situations are different decisions: with a GPU present the admin is choosing
 * to leave it idle; without one, CPU is the only option there is.
 */
export function cpuWarning(rt: LocalRuntimeView): { title: string; message: string; confirm: string } {
  if (rt.gpuAvailable) {
    return {
      title: `Leave ${gpuSummary(rt)} unused?`,
      message:
        `Models will run on the CPU instead of ${gpuSummary(rt)}. Replies will be many times slower, and ` +
        'most models will be too slow to use. Only small models (a few billion parameters, such as Bonsai) are ' +
        'practical on a CPU. You can switch back at any time.',
      confirm: 'Use the CPU anyway',
    };
  }
  return {
    title: 'Run models on the CPU?',
    message:
      'No supported GPU was found, so models would run on the CPU. That is much slower than a GPU: only small ' +
      'models (a few billion parameters, such as Bonsai) are practical, and larger ones may take minutes per reply.',
    confirm: 'Use the CPU (small models only)',
  };
}

/**
 * The warning for a GPU driver that resets the GPU after a short job, and the
 * line that raises it, or null when there is nothing to say: no limit known,
 * no limit at all, or a long one. Whether it is short, and the value to raise
 * it to, are the server's (`gpuJobLimitView`), so this card and the chat's
 * sentence cannot disagree.
 *
 * On the beta, a 221K-token conversation was re-read for 31 minutes and then
 * lost to amdgpu's 2-second limit, as "ErrorDeviceLost". Only someone with root
 * on the host can change it, so the card says how, before anyone gets there.
 */
export function gpuJobLimitWarning(rt: LocalRuntimeView): { message: string; fix: string } | null {
  const limit = rt.gpuJobLimit;
  if (!limit?.short || limit.computeMs === null) return null;
  const seconds = limit.computeMs % 1000 === 0 ? `${String(limit.computeMs / 1000)} s` : `${String(limit.computeMs)} ms`;
  const whose = limit.source === 'default' ? "This host's AMD GPU driver (amdgpu) resets" : 'This host is set to reset';
  return {
    message:
      `${whose} the GPU when one piece of GPU work runs longer than ${seconds}. Reading a long prompt — ` +
      'a big conversation, or one re-read after a context switch — can take longer than that, and the request ' +
      'then fails with "the GPU stopped responding". To allow a minute, run this on the host as root, then ' +
      'update the initramfs (sudo update-initramfs -u) and reboot:',
    fix: `echo 'options amdgpu lockup_timeout=${limit.suggestedLockupTimeout}' | sudo tee /etc/modprobe.d/amdgpu-timeout.conf`,
  };
}

/** The Host models card's warning when a reload could not keep the prompt
 * caches for want of disk, or null. */
export function slotCacheDiskWarning(rt: LocalRuntimeView): string | null {
  const d = rt.slotCacheDisk;
  if (!d) return null;
  return (
    `Prompt caches weren't saved when ${d.modelName} reloaded: one needed about ${formatBytes(d.needBytes)}, ` +
    `and ${formatBytes(d.freeBytes)} was free on the server (2 GB is always kept spare). Until there is room, ` +
    'every conversation on a reloaded model re-reads in full on its next turn.'
  );
}

/** How often to ask the server while something is moving, and while nothing is. */
export function pollIntervalMs(view: LocalModelsView | null): number {
  if (!view) return 1000;
  const busyRuntime = ['not-installed', 'installing', 'starting'].includes(view.runtime.state);
  // A queued head starts once its model is ready (the server's pump): behind
  // a failed model it waits for a retry, and there is nothing to watch.
  const busyModel = view.models.some(
    (m) =>
      m.status === 'queued' ||
      m.status === 'downloading' ||
      m.mtpHead?.status === 'downloading' ||
      (m.mtpHead?.status === 'queued' && m.status === 'ready'),
  );
  // A restart, a load, or a reload waiting on a reply all end within seconds
  // to minutes, and the screen is watched while they do.
  const moving = Boolean(view.runtime.restart) || view.models.some((m) => m.runtimeStatus === 'loading' || m.reloadPending === true);
  // A llama.cpp version being downloaded from the picker.
  const fetching = (view.runtime.versionDownloads ?? []).some((d) => d.active);
  return busyRuntime || busyModel || moving || fetching ? 1000 : 15_000;
}

export function progressPercent(m: Pick<LocalModel, 'bytesDone' | 'sizeBytes'>): number {
  if (m.sizeBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((m.bytesDone / m.sizeBytes) * 100)));
}

/**
 * Seconds left for a download, from two samples of its byte count. Null until
 * there is a rate to go on, and once nothing is left.
 */
export function etaSeconds(prev: { at: number; bytes: number } | null, now: { at: number; bytes: number }, total: number): number | null {
  if (!prev || now.at <= prev.at || now.bytes <= prev.bytes) return null;
  const rate = (now.bytes - prev.bytes) / ((now.at - prev.at) / 1000);
  const left = total - now.bytes;
  if (left <= 0 || rate <= 0) return null;
  return Math.ceil(left / rate);
}

export function formatEta(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds < 60) return `${String(seconds)} s left`;
  if (seconds < 3600) return `${String(Math.ceil(seconds / 60))} min left`;
  return `${(seconds / 3600).toFixed(1)} h left`;
}

// ── Load settings drafts ────────────────────────────────────────────────────

/** A setting's upper bound for this model, resolving the model-fact ceilings. */
export function specMax(spec: LoadSettingSpec, meta: LocalModel['meta']): number | null {
  if (spec.max === 'nCtxTrain') return meta.nCtxTrain ?? null;
  if (spec.max === 'nLayers') return meta.nLayers != null ? meta.nLayers + 1 : null;
  return spec.max ?? null;
}

/** llama.cpp's own 32-bit ceiling on a count, which the server enforces even
 * where a model's trained maximum is only advice. */
const INT32_MAX = 2 ** 31 - 1;

/**
 * What a typed value means for a numeric setting: blank is "llama.cpp's
 * default" (the key is removed), a number in range is the value, a word the
 * spec allows (`all`) is itself, and anything else is an error sentence.
 *
 * A setting whose `max` is only advice (the context length's trained maximum —
 * RoPE scaling exists to exceed it) takes a value past it with a `warning`
 * instead: still a value, so Save stays possible.
 */
export function parseNumericInput(
  spec: LoadSettingSpec,
  raw: string,
  meta: LocalModel['meta'],
  /** The rest of the draft: the context length is per conversation, and
   * llama.cpp is given it once for each separate slot (`kvSequences`). */
  settings: LoadSettings = {},
): { value: LoadSettingValue | null; warning?: string } | { error: string } {
  const text = raw.trim();
  if (text === '') return { value: null };
  if (spec.words?.includes(text.toLowerCase())) return { value: text.toLowerCase() };
  const n = Number(text);
  if (!Number.isFinite(n)) return { error: `${spec.label} must be a number` };
  if (spec.type === 'int' && !Number.isInteger(n)) return { error: `${spec.label} must be a whole number` };
  const max = specMax(spec, meta);
  if (spec.min !== undefined && n < spec.min) return { error: `${spec.label} must be at least ${String(spec.min)}` };
  if (spec.softMax) {
    if (n > INT32_MAX) return { error: `${spec.label} can be at most ${String(INT32_MAX)}` };
    const slots = spec.key === 'ctxSize' ? slotLimitError({ ...settings, ctxSize: n }) : null;
    if (slots) return { error: slots };
    if (max !== null && n > max) {
      return {
        value: n,
        warning: `${spec.label} is above the ${max.toLocaleString()} this model was trained for. It only works well with YaRN (Extended context, below) and uses much more memory.`,
      };
    }
    return { value: n };
  }
  if (max !== null && n > max) return { error: `${spec.label} can be at most ${String(max)}` };
  return { value: n };
}

/**
 * How many conversations hold a context of their own. llama-server splits
 * `ctx-size` between its slots unless the KV cache is unified, which is
 * llama.cpp's default only while `parallel` is unset, so the server gives a
 * load the context length once for each. Mirrors the server's `kvSequences`
 * (load-settings.ts).
 */
export function kvSequences(settings: LoadSettings): number {
  const parallel = typeof settings.parallel === 'number' ? settings.parallel : null;
  const unified = typeof settings.kvUnified === 'boolean' ? settings.kvUnified : parallel === null;
  return unified || parallel === null || parallel <= 1 ? 1 : parallel;
}

/**
 * The draft's context, once for each separate slot, past llama.cpp's 32-bit
 * limit: the error to show beside Context length, or null. A function of the
 * whole draft, so the sheet derives it on every change, slots included,
 * rather than only while the context is typed.
 */
export function slotLimitError(settings: LoadSettings): string | null {
  const seq = kvSequences(settings);
  if (typeof settings.ctxSize !== 'number' || settings.ctxSize * seq <= INT32_MAX) return null;
  return `With ${String(seq)} separate slots, each conversation's context can be at most ${String(Math.floor(INT32_MAX / seq))}`;
}

/**
 * The settings the sheet judges the context by. A server that says its context
 * length is per conversation gets the draft as it is; an older one (a device
 * not yet updated) reads the context length as the whole load, so its slots
 * must not multiply anything here.
 */
export function contextView(settings: LoadSettings, perConversation: boolean): LoadSettings {
  if (perConversation) return settings;
  const { parallel: _parallel, kvUnified: _kvUnified, ...rest } = settings;
  return rest;
}

/**
 * The line beside Context length: its range, and with separate slots what the
 * whole load is ("loads 1,048,576 for 4 slots"), or what a blank one shares.
 */
export function contextHint(settings: LoadSettings, meta: LocalModel['meta'], min: number): string {
  const trained = meta.nCtxTrain ?? null;
  const seq = kvSequences(settings);
  const range = trained !== null ? `${String(min)}+ · trained for ${String(trained)}` : `from ${String(min)}`;
  if (seq === 1) return range;
  if (typeof settings.ctxSize === 'number') return `${range} · loads ${(settings.ctxSize * seq).toLocaleString()} for ${String(seq)} slots`;
  return trained !== null ? `${range} · blank: ${String(seq)} slots share ${trained.toLocaleString()}` : range;
}

/** Apply one edit to a settings draft; `null` removes the key. */
export function setDraft(draft: LoadSettings, key: string, value: LoadSettingValue | null): LoadSettings {
  const next = { ...draft };
  if (value === null) Reflect.deleteProperty(next, key);
  else next[key] = value;
  return next;
}

export const GROUP_TITLES: Record<LoadSettingSpec['group'], string> = {
  context: 'Context',
  offload: 'GPU offload',
  performance: 'Performance',
  speculative: 'Multi-token prediction',
  sampling: 'Sampling defaults',
  other: 'Other',
};

export const GROUP_ORDER: LoadSettingSpec['group'][] = ['context', 'offload', 'performance', 'speculative', 'sampling', 'other'];

// ── Extended context (YaRN stages) ──────────────────────────────────────────

/** What the admin edits: each stage's context as typed text, beside the
 * stage it came from so a field the sheet has no control for (a pinned factor,
 * an expert YaRN knob) survives an edit. */
export interface StageDraft {
  ctx: string;
  base?: ContextStage;
  cacheTypeK?: string;
  cacheTypeV?: string;
}

export interface StagesDraft {
  enabled: boolean;
  whoMayChange: 'everyone' | 'admins';
  whenFull: 'compact' | 'extend';
  stages: StageDraft[];
}

export const EMPTY_STAGES: StagesDraft = { enabled: false, whoMayChange: 'everyone', whenFull: 'compact', stages: [] };

export function draftFromConfig(config: ContextStagesConfig | null | undefined): StagesDraft {
  if (!config) return EMPTY_STAGES;
  return {
    enabled: config.enabled,
    whoMayChange: config.whoMayChange,
    whenFull: config.whenFull,
    stages: config.stages.map((s) => ({ ctx: String(s.ctxSize), base: s, cacheTypeK: s.cacheTypeK, cacheTypeV: s.cacheTypeV })),
  };
}

/** The standard stage's context for one conversation: the admin's setting,
 * else the trained length, which llama.cpp splits between separate slots.
 * Mirrors the server's `standardContext`. */
export function standardCtx(draft: LoadSettings, meta: LocalModel['meta']): number | null {
  if (typeof draft.ctxSize === 'number') return draft.ctxSize;
  return meta.nCtxTrain ? Math.floor(meta.nCtxTrain / kvSequences(draft)) : null;
}

/** The factor a stage would load with: target ÷ the model's original context. */
export function draftFactor(stage: StageDraft, meta: LocalModel['meta']): number | null {
  const ctx = Number(stage.ctx);
  const orig = stage.base?.yarnOrigCtx ?? meta.nCtxTrain ?? null;
  if (stage.base?.ropeScale !== undefined) return stage.base.ropeScale;
  if (!orig || !Number.isFinite(ctx) || ctx <= 0) return null;
  return Math.round((ctx / orig) * 100) / 100;
}

/** One sentence per stage that cannot be saved, or null. Mirrors the server's
 * rules so the sheet can say so before Save; the server still decides. */
export function stageErrors(
  draft: StagesDraft,
  standard: number | null,
  meta: LocalModel['meta'],
  /** Separate slots (`kvSequences`): each stage loads once for each. */
  slots = 1,
): (string | null)[] {
  let previous = standard ?? 0;
  return draft.stages.map((stage, i) => {
    const n = Number(stage.ctx);
    if (stage.ctx.trim() === '' || !Number.isInteger(n) || n < 512) return 'Enter a whole number of tokens, at least 512.';
    if (n > INT32_MAX) return `At most ${String(INT32_MAX)}.`;
    if (n * slots > INT32_MAX) return `With ${String(slots)} separate slots, at most ${String(Math.floor(INT32_MAX / slots))}.`;
    if (n <= previous) {
      return i === 0 ? `Must be larger than the standard context (${previous.toLocaleString()}).` : `Must be larger than stage ${String(i)}.`;
    }
    if (draftFactor(stage, meta) === null) return 'This file does not say how long it was trained for, so the YaRN factor cannot be worked out.';
    previous = n;
    return null;
  });
}

/** The config to save: null when extended context is off and nothing was set
 * up, so a model that never used it keeps a null column. */
export function configFromDraft(draft: StagesDraft): ContextStagesConfig | null {
  if (!draft.enabled && draft.stages.length === 0) return null;
  return {
    enabled: draft.enabled,
    whoMayChange: draft.whoMayChange,
    whenFull: draft.whenFull,
    stages: draft.stages.map((s) => ({
      ...(s.base ?? {}),
      ctxSize: Number(s.ctx),
      ...(s.cacheTypeK ? { cacheTypeK: s.cacheTypeK } : { cacheTypeK: undefined }),
      ...(s.cacheTypeV ? { cacheTypeV: s.cacheTypeV } : { cacheTypeV: undefined }),
    })),
  };
}

/** How far the file itself says it can be stretched (its `rope.scaling.factor`),
 * else 4× — what YaRN's authors report holds up for the models this is for. */
function maxFactor(meta: LocalModel['meta']): number {
  const f = meta.shape?.ropeScaling?.factor;
  return typeof f === 'number' && f > 1 ? f : 4;
}

/**
 * Suggested stages: the trained context ×2, ×3, ×4 (fewer when the file says it
 * stretches less), each rounded to a multiple of 1,024. Empty when the trained
 * context is unknown.
 */
export function suggestStages(meta: LocalModel['meta'], standard: number | null): number[] {
  const trained = meta.nCtxTrain ?? null;
  if (!trained) return [];
  const out: number[] = [];
  const top = Math.floor(maxFactor(meta));
  for (let f = 2; f <= top; f++) {
    const ctx = Math.round((trained * f) / 1024) * 1024;
    if (ctx > (standard ?? 0)) out.push(ctx);
  }
  return out;
}
