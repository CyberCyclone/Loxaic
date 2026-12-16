import { describe, expect, it } from 'vitest';
import type { FitEstimate, LoadSettingSpec, LocalRuntimeView } from '@loxaic/api-client';
import {
  configFromDraft,
  contextHint,
  contextView,
  cpuWarning,
  describeFit,
  describeFitParts,
  detailsPollMs,
  draftFactor,
  draftFromConfig,
  etaSeconds,
  fitBadgeText,
  gpuJobLimitWarning,
  isEstimate,
  kvSequences,
  listEstimateNote,
  offersMeasure,
  parseNumericInput,
  pollIntervalMs,
  progressPercent,
  runtimeHeadline,
  setDraft,
  slotCacheDiskWarning,
  slotLimitError,
  standardCtx,
  stageErrors,
  suggestStages,
  weightsNote,
} from './localModels';

const rt = (over: Partial<LocalRuntimeView>): LocalRuntimeView => ({
  mode: 'managed',
  state: 'running',
  reason: null,
  installProgress: null,
  tag: 'b1',
  backend: 'auto',
  flavour: 'vulkan',
  hardware: null,
  devices: [{ name: 'Vulkan1', description: 'AMD Radeon Pro V620', totalBytes: 30e9, freeBytes: 30e9 }],
  activeDevices: ['Vulkan1'],
  gpuAvailable: true,
  cpuActive: false,
  recentErrors: [],
  ...over,
});

describe('CPU warnings', () => {
  it('names the GPU that would go unused when there is one', () => {
    const w = cpuWarning(rt({}));
    expect(w.title).toBe('Leave AMD Radeon Pro V620 unused?');
    expect(w.message).toMatch(/many times slower/);
  });

  it('offers CPU as the only option, for small models, when there is no GPU', () => {
    const w = cpuWarning(rt({ gpuAvailable: false, devices: [], activeDevices: [] }));
    expect(w.title).toBe('Run models on the CPU?');
    expect(w.confirm).toMatch(/small models only/);
  });
});

describe('prompt caches not saved for want of disk', () => {
  it('says which model, what was needed and what was free', () => {
    const w = slotCacheDiskWarning(
      rt({ slotCacheDisk: { at: 1, model: 'm', modelName: 'Flash-Next', needBytes: 3.1 * 1024 ** 3, freeBytes: 1.2 * 1024 ** 3, dir: '/d' } }),
    );
    expect(w).toBe(
      "Prompt caches weren't saved when Flash-Next reloaded: one needed about 3.1 GB, and 1.2 GB was free on the server " +
        '(2 GB is always kept spare). Until there is room, every conversation on a reloaded model re-reads in full on its next turn.',
    );
  });

  it('says nothing when there is no skip, or the server is too old to say', () => {
    expect(slotCacheDiskWarning(rt({ slotCacheDisk: null }))).toBeNull();
    expect(slotCacheDiskWarning(rt({}))).toBeNull();
  });
});

describe('the GPU driver\'s job limit', () => {
  const limit = (computeMs: number | null, source: 'set' | 'default', short: boolean) => ({
    driver: 'amdgpu' as const, computeMs, source, short, suggestedLockupTimeout: '2000,60000,2000,2000',
  });

  it('warns about a short limit, says whose it is, and gives the line that raises it', () => {
    const w = gpuJobLimitWarning(rt({ gpuJobLimit: limit(2000, 'default', true) }));
    expect(w?.message).toMatch(/^This host's AMD GPU driver \(amdgpu\) resets the GPU when one piece of GPU work runs longer than 2 s\./);
    expect(w?.message).toContain('update-initramfs');
    expect(w?.fix).toBe("echo 'options amdgpu lockup_timeout=2000,60000,2000,2000' | sudo tee /etc/modprobe.d/amdgpu-timeout.conf");
    expect(gpuJobLimitWarning(rt({ gpuJobLimit: limit(1500, 'set', true) }))?.message).toMatch(
      /^This host is set to reset the GPU when one piece of GPU work runs longer than 1500 ms\./,
    );
  });

  it('takes the line from the server, not a copy of its own', () => {
    const w = gpuJobLimitWarning(rt({ gpuJobLimit: { ...limit(2000, 'default', true), suggestedLockupTimeout: '10000,90000,10000,10000' } }));
    expect(w?.fix).toContain('lockup_timeout=10000,90000,10000,10000');
  });

  it('follows the server on whether a limit is short, whatever the figure', () => {
    expect(gpuJobLimitWarning(rt({ gpuJobLimit: limit(2000, 'default', false) }))).toBeNull();
    expect(gpuJobLimitWarning(rt({ gpuJobLimit: limit(60_000, 'set', false) }))).toBeNull();
  });

  it('says nothing for no limit, an unknown one, or an older server', () => {
    expect(gpuJobLimitWarning(rt({ gpuJobLimit: limit(null, 'set', false) }))).toBeNull();
    expect(gpuJobLimitWarning(rt({ gpuJobLimit: null }))).toBeNull();
    expect(gpuJobLimitWarning(rt({}))).toBeNull();
  });
});

describe('runtime headline', () => {
  it('says which device it runs on, and says CPU plainly', () => {
    expect(runtimeHeadline(rt({}))).toBe('Running on AMD Radeon Pro V620');
    expect(runtimeHeadline(rt({ cpuActive: true }))).toBe('Running on the CPU');
    expect(runtimeHeadline(rt({ state: 'needs-gpu' }))).toBe('No supported GPU found');
    expect(runtimeHeadline(rt({ state: 'off' }))).toBe('Host models are off');
  });
});

describe('polling', () => {
  it('polls fast only while something is moving', () => {
    const base = { runtime: rt({}), settings: {} as never, freeDiskBytes: null, settingSpecs: [] };
    expect(pollIntervalMs({ ...base, models: [] })).toBe(15_000);
    expect(pollIntervalMs({ ...base, models: [{ status: 'downloading' } as never] })).toBe(1000);
    expect(pollIntervalMs({ ...base, runtime: rt({ state: 'installing' }), models: [] })).toBe(1000);
  });
});

describe('progress', () => {
  it('floors, so a nearly finished download never reads 100%', () => {
    expect(progressPercent({ bytesDone: 999, sizeBytes: 1000 })).toBe(99);
    expect(progressPercent({ bytesDone: 0, sizeBytes: 0 })).toBe(0);
  });

  it('estimates time left from two samples, and says nothing without a rate', () => {
    expect(etaSeconds(null, { at: 1000, bytes: 10 }, 100)).toBeNull();
    expect(etaSeconds({ at: 0, bytes: 0 }, { at: 1000, bytes: 10 }, 100)).toBe(9);
    expect(etaSeconds({ at: 0, bytes: 10 }, { at: 1000, bytes: 10 }, 100)).toBeNull();
  });
});

describe('settings input', () => {
  const ctx: LoadSettingSpec = { key: 'ctxSize', flag: 'ctx-size', group: 'context', label: 'Context length', help: '', type: 'int', min: 512, max: 'nCtxTrain', softMax: true };
  const layers: LoadSettingSpec = { key: 'gpuLayers', flag: 'n-gpu-layers', group: 'offload', label: 'GPU offload', help: '', type: 'int', min: 0, max: 'nLayers', words: ['auto', 'all'] };
  const meta = { nCtxTrain: 40960, nLayers: 28 };

  it('counts the conversations that each hold a context, the way llama-server does', () => {
    expect(kvSequences({})).toBe(1); // parallel unset: llama.cpp unifies the cache
    expect(kvSequences({ parallel: 4 })).toBe(4); // parallel set: split unless asked
    expect(kvSequences({ parallel: 4, kvUnified: false })).toBe(4);
    expect(kvSequences({ parallel: 4, kvUnified: true })).toBe(1);
    expect(kvSequences({ parallel: 1, kvUnified: false })).toBe(1);
    expect(kvSequences({ kvUnified: false })).toBe(1);
  });

  it('takes the context per conversation: the trained length is judged as typed, whatever the slots', () => {
    const split = { parallel: 4, kvUnified: false };
    expect(parseNumericInput(ctx, '40960', meta, split)).toEqual({ value: 40960 });
    expect(parseNumericInput(ctx, '40961', meta, split)).toMatchObject({ warning: expect.stringMatching(/above the 40,960 this model was trained for/) as string });
    // Once per slot, llama.cpp's context must still be 32-bit.
    const most = Math.floor((2 ** 31 - 1) / 4);
    expect(parseNumericInput(ctx, String(most), meta, split)).toMatchObject({ value: most });
    expect(parseNumericInput(ctx, String(most + 1), meta, split)).toEqual({ error: `With 4 separate slots, each conversation's context can be at most ${String(most)}` });
    // Only the context is given once per slot.
    expect(parseNumericInput(layers, '29', meta, split)).toEqual({ value: 29 });
  });

  it('re-judges the context against the slots from the whole draft, whichever changed last', () => {
    const most = Math.floor((2 ** 31 - 1) / 4);
    // A context typed with no slots, then four separate ones: now too large.
    expect(slotLimitError({ ctxSize: most + 1 })).toBeNull();
    expect(slotLimitError({ ctxSize: most + 1, parallel: 4, kvUnified: false })).toBe(`With 4 separate slots, each conversation's context can be at most ${String(most)}`);
    // And back to one pool: fine again.
    expect(slotLimitError({ ctxSize: most + 1, parallel: 4, kvUnified: true })).toBeNull();
    expect(slotLimitError({ parallel: 4 })).toBeNull();
  });

  it("judges an older server's context as the whole load, its slots multiplying nothing", () => {
    const draft = { ctxSize: 262144, parallel: 4, kvUnified: false, threads: 8 };
    expect(contextView(draft, true)).toBe(draft);
    expect(contextView(draft, false)).toEqual({ ctxSize: 262144, threads: 8 });
    expect(contextHint(contextView(draft, false), meta, 512)).toBe('512+ · trained for 40960');
    expect(slotLimitError(contextView({ ctxSize: 2 ** 30, parallel: 4 }, false))).toBeNull();
    expect(standardCtx(contextView({ parallel: 4 }, false), meta)).toBe(40960);
  });

  it('says beside the context what a load of separate slots comes to', () => {
    expect(contextHint({}, meta, 512)).toBe('512+ · trained for 40960');
    expect(contextHint({ ctxSize: 8192 }, {}, 512)).toBe('from 512');
    expect(contextHint({ parallel: 4, kvUnified: false, ctxSize: 40960 }, meta, 512)).toBe('512+ · trained for 40960 · loads 163,840 for 4 slots');
    expect(contextHint({ parallel: 4 }, meta, 512)).toBe('512+ · trained for 40960 · blank: 4 slots share 40,960');
    expect(contextHint({ parallel: 4, kvUnified: true, ctxSize: 40960 }, meta, 512)).toBe('512+ · trained for 40960');
  });

  it('blank means the default, and removes the key', () => {
    expect(parseNumericInput(ctx, '  ', meta)).toEqual({ value: null });
    expect(setDraft({ ctxSize: 4096, seed: 1 }, 'ctxSize', null)).toEqual({ seed: 1 });
  });

  it('checks the model-specific ceiling', () => {
    expect(parseNumericInput(ctx, '8192', meta)).toEqual({ value: 8192 });
    // The trained maximum is advice for the context length: past it is a
    // value with a warning, so Save stays possible (YaRN needs it).
    expect(parseNumericInput(ctx, '65536', meta)).toEqual({ value: 65536, warning: expect.stringMatching(/above the 40,960 this model was trained for.*YaRN/) as string });
    expect(parseNumericInput(ctx, '40960', meta)).toEqual({ value: 40960 });
    expect(parseNumericInput(ctx, String(2 ** 31), meta)).toEqual({ error: 'Context length can be at most 2147483647' });
    expect(parseNumericInput(ctx, '100', meta)).toEqual({ error: 'Context length must be at least 512' });
    // Any other ceiling is still a limit.
    expect(parseNumericInput(layers, '30', meta)).toEqual({ error: 'GPU offload can be at most 29' });
    expect(parseNumericInput(layers, '29', meta)).toEqual({ value: 29 });
    expect(parseNumericInput(layers, 'ALL', meta)).toEqual({ value: 'all' });
    expect(parseNumericInput(ctx, '12.5', meta)).toEqual({ error: 'Context length must be a whole number' });
  });
});

describe('describing a fit', () => {
  const GB = 1024 ** 3;
  it('says how both GPUs add up, and who holds the rest', () => {
    // Two 30 GB cards, another program holding 26 GB of one of them.
    const text = describeFit({
      label: 'will-fit',
      requiredBytes: 20 * GB,
      availableBytes: 34 * GB,
      target: 'gpu',
      weightsBasis: 'measured',
      breakdown: { freeBytes: 34 * GB, reclaimableBytes: 0, pinnedBytes: 0, otherBytes: 26 * GB, totalBytes: 60 * GB, deviceCount: 2 },
    });
    expect(text).toBe('Needs about 20.0 GB of 34.0 GB available on 2 GPUs (60.0 GB in all). Other programs are using 26.0 GB.');
  });

  it('counts what unpinned models give back, and what pinned ones keep', () => {
    const text = describeFit({
      label: 'might-fit',
      requiredBytes: 20 * GB,
      availableBytes: 22 * GB,
      target: 'gpu',
      weightsBasis: 'measured',
      breakdown: { freeBytes: 10 * GB, reclaimableBytes: 12 * GB, pinnedBytes: 8 * GB, otherBytes: 0, totalBytes: 30 * GB, deviceCount: 1 },
    });
    expect(text).toContain('available on the GPU');
    expect(text).toContain('That counts 12.0 GB other models are using');
    expect(text).toContain('Pinned models keep 8.0 GB.');
    expect(text).not.toContain('Other programs');
  });

  it('falls back to a plain sentence without a breakdown', () => {
    expect(describeFit({ label: 'will-fit', requiredBytes: GB, availableBytes: 8 * GB, target: 'cpu', weightsBasis: 'measured' })).toBe(
      'Needs about 1.0 GB of 8.0 GB RAM.',
    );
    expect(describeFit({ label: 'unknown', requiredBytes: GB, availableBytes: null, target: 'gpu' })).toBe('Needs about 1.0 GB');
  });
});

describe('what an estimate is made of', () => {
  const GB = 1024 ** 3;
  const K = 1024;
  const base: FitEstimate = { label: 'might-fit', requiredBytes: 100 * GB, availableBytes: 119 * GB, target: 'gpu' };

  it('names the weights, the KV cache with the context it holds, and the rest', () => {
    const parts = { weightsBytes: 79.4 * GB, kvBytes: 4.6 * GB, otherBytes: 4.6 * GB };
    expect(describeFitParts({ ...base, parts: { ...parts, context: { perSequence: 256 * K, sequences: 4 } } })).toBe(
      'Weights 79.4 GB · KV cache 4.6 GB (4 × 256K) · Buffers and state 4.6 GB',
    );
    expect(describeFitParts({ ...base, parts: { ...parts, context: { perSequence: 1024 * K, sequences: 1 } } })).toBe(
      'Weights 79.4 GB · KV cache 4.6 GB (1M) · Buffers and state 4.6 GB',
    );
  });

  it('says nothing for an older server, which sends the total alone', () => {
    expect(describeFitParts(base)).toBeNull();
  });
});

describe('estimates and measurements', () => {
  const GB = 1024 ** 3;
  const fit = (extra: Partial<FitEstimate>): FitEstimate => ({ label: 'wont-fit', requiredBytes: 40 * GB, availableBytes: 27 * GB, target: 'gpu', ...extra });

  it('marks a label worked out from the file size, and says when it is being measured', () => {
    expect(fitBadgeText('wont-fit', { estimate: true })).toBe("Won't fit (estimate)");
    expect(fitBadgeText('wont-fit', { estimate: true, pending: true })).toBe("Won't fit (estimate, measuring…)");
    expect(fitBadgeText('will-fit', { estimate: false, pending: true })).toBe('Will fit');
    expect(fitBadgeText('might-fit', { suffix: 'at 4-bit', estimate: true })).toBe('Might fit at 4-bit (estimate)');
    expect(fitBadgeText('will-fit')).toBe('Will fit');
    // "Fit unknown" has no figure behind it to call an estimate.
    expect(fitBadgeText('unknown', { estimate: true })).toBe('Fit unknown');
  });

  it('takes a label from an older server, which sends no basis, as an estimate', () => {
    expect(isEstimate(fit({}))).toBe(true);
    expect(isEstimate(fit({ weightsBasis: 'estimate' }))).toBe(true);
    expect(isEstimate(fit({ weightsBasis: 'measured' }))).toBe(false);
  });

  it('says why a label is an estimate, and nothing when it was measured', () => {
    expect(weightsNote(fit({ weightsBasis: 'measured' }))).toBeNull();
    expect(weightsNote(fit({ weightsBasis: 'estimate', pending: true }))).toBe('Estimated from the file size while llama.cpp works out where its weights go.');
    expect(weightsNote(fit({ weightsBasis: 'estimate', weightsReason: 'cannot-load', weightsDetail: "unknown pre-tokenizer type: 'qwen4'" }))).toBe(
      "Estimated from the file size: this llama.cpp build cannot load it (unknown pre-tokenizer type: 'qwen4'). A newer build may.",
    );
    expect(weightsNote(fit({ weightsBasis: 'estimate', weightsReason: 'no-runtime' }))).toMatch(/not running here yet/);
    expect(weightsNote(fit({}))).toBe('Estimated from the file size.');
    expect(describeFit(fit({ weightsBasis: 'estimate', weightsReason: 'no-sparse-files' }))).toBe(
      'Needs about 40.0 GB of 27.0 GB GPU memory. Estimated from the file size: this disk cannot hold the header-only stand-in files used to measure it.',
    );
  });

  it('says once over the list why its labels are estimates, when the reason is the machine\'s', () => {
    const q = (f: Partial<FitEstimate>) => ({ fit: fit(f) });
    expect(listEstimateNote([q({ weightsBasis: 'measured' }), q({ weightsBasis: 'estimate', weightsReason: 'no-runtime' })])).toBe(
      'Labels marked (estimate) are estimated from the file size: llama.cpp is not running here yet to measure it.',
    );
    // A model's own reason is said on its row; a quant being measured says nothing yet.
    expect(listEstimateNote([q({ weightsBasis: 'estimate', weightsReason: 'cannot-load' }), q({ weightsBasis: 'estimate', pending: true })])).toBeNull();
    expect(listEstimateNote([q({ weightsBasis: 'measured' })])).toBeNull();
    expect(listEstimateNote(undefined)).toBeNull();
  });

  it('offers to measure only quants left unmeasured for want of a sandbox, and says why', () => {
    expect(offersMeasure([{ fit: { weightsReason: 'not-sandboxed' } }, { fit: {} }])).toBe(true);
    expect(offersMeasure([{ fit: { weightsReason: 'measure-failed' } }])).toBe(false);
    expect(offersMeasure(null)).toBe(false);
    expect(weightsNote(fit({ weightsBasis: 'estimate', weightsReason: 'not-sandboxed' }))).toMatch(/no sandbox.*Measure does it anyway/);
    expect(weightsNote(fit({ weightsBasis: 'estimate', weightsReason: 'invalid-header' }))).toMatch(/not a well-formed GGUF/);
  });

  it('asks again only while a quant is being measured', () => {
    expect(detailsPollMs([{ fit: { pending: true } }, { fit: {} }])).toBe(1500);
    expect(detailsPollMs([{ fit: {} }, { fit: { pending: false } }])).toBeNull();
    expect(detailsPollMs(null)).toBeNull();
  });
});

describe('extended context stages', () => {
  const K = 1024;
  const meta = { nCtxTrain: 256 * K, nLayers: 64 };
  const stage = (ctx: string, extra: object = {}) => ({ ctx, ...extra });

  it('takes the standard context from the admin, else from the file', () => {
    expect(standardCtx({ ctxSize: 65536 }, meta)).toBe(65536);
    expect(standardCtx({}, meta)).toBe(256 * K);
    expect(standardCtx({}, {})).toBeNull();
    // A blank context with separate slots is the trained length shared out.
    expect(standardCtx({ parallel: 4 }, meta)).toBe(64 * K);
    expect(standardCtx({ parallel: 4, ctxSize: 65536 }, meta)).toBe(65536);
  });

  it('works the factor out of the stage, not from the admin', () => {
    expect(draftFactor(stage(String(512 * K)), meta)).toBe(2);
    expect(draftFactor(stage(String(1024 * K)), meta)).toBe(4);
    expect(draftFactor(stage(String(768 * K)), meta)).toBe(3);
    expect(draftFactor(stage('nonsense'), meta)).toBeNull();
    expect(draftFactor(stage(String(1024 * K), { base: { ctxSize: 1024 * K, ropeScale: 3.5 } }), meta)).toBe(3.5);
    expect(draftFactor(stage(String(512 * K)), {})).toBeNull();
  });

  it('suggests stages up to what the file says it stretches, else 4×', () => {
    expect(suggestStages(meta, 256 * K)).toEqual([512 * K, 768 * K, 1024 * K]);
    expect(suggestStages({ ...meta, shape: { ropeScaling: { type: 'yarn', factor: 2, originalContext: null } } }, 256 * K)).toEqual([512 * K]);
    // Nothing to suggest below what is already standard.
    expect(suggestStages(meta, 600 * K)).toEqual([768 * K, 1024 * K]);
    expect(suggestStages({}, 256 * K)).toEqual([]);
  });

  it('says what is wrong with each stage before Save', () => {
    const draft = { ...draftFromConfig(null), enabled: true, stages: [stage(String(512 * K)), stage(String(512 * K)), stage('100'), stage(''), stage(String(2 ** 31))] };
    expect(stageErrors(draft, 256 * K, meta)).toEqual([
      null,
      'Must be larger than stage 1.',
      'Enter a whole number of tokens, at least 512.',
      'Enter a whole number of tokens, at least 512.',
      `At most ${String(2 ** 31 - 1)}.`,
    ]);
    expect(stageErrors({ ...draft, stages: [stage(String(200 * K))] }, 256 * K, meta)[0]).toMatch(/larger than the standard context \(262,144\)/);
    expect(stageErrors({ ...draft, stages: [stage(String(512 * K))] }, 256 * K, {})[0]).toMatch(/does not say how long it was trained for/);
    // Each stage loads once for each separate slot, as the server checks.
    const huge = { ...draft, stages: [stage(String(600 * K * K))] };
    expect(stageErrors(huge, 256 * K, meta)[0]).toBeNull();
    expect(stageErrors(huge, 256 * K, meta, 4)[0]).toBe('With 4 separate slots, at most 536870911.');
  });

  it('round-trips a config without losing fields the sheet has no control for', () => {
    const config = {
      enabled: true,
      whoMayChange: 'admins' as const,
      whenFull: 'extend' as const,
      stages: [{ ctxSize: 512 * K, ropeScale: 2.5, betaFast: 32 }, { ctxSize: 1024 * K, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }],
    };
    const draft = draftFromConfig(config);
    expect(draft.stages.map((s) => s.ctx)).toEqual([String(512 * K), String(1024 * K)]);
    draft.stages[0].ctx = String(600 * K);
    draft.stages[1].cacheTypeK = undefined; // cleared in the sheet
    expect(JSON.parse(JSON.stringify(configFromDraft(draft)))).toEqual({
      enabled: true,
      whoMayChange: 'admins',
      whenFull: 'extend',
      stages: [{ ctxSize: 600 * K, ropeScale: 2.5, betaFast: 32 }, { ctxSize: 1024 * K, cacheTypeV: 'q8_0' }],
    });
  });

  it('saves nothing for a model that never used it, and keeps stages while switched off', () => {
    expect(configFromDraft(draftFromConfig(null))).toBeNull();
    const off = { ...draftFromConfig(null), stages: [stage(String(512 * K))] };
    expect(configFromDraft(off)?.enabled).toBe(false);
    expect(configFromDraft(off)?.stages).toHaveLength(1);
  });
});
