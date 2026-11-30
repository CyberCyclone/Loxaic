import { useCallback, useEffect, useRef, useState } from 'react';
import { type RuntimeSelection, type ContextStagesConfig, type ExtraOption, type LoadSettings, type LocalModel, type LocalModelsView } from '@loxaic/api-client';
import { pollIntervalMs } from '@/lib/localModels';
import { describeRequestError } from '@/lib/connection';
import { useToastHelper } from './useToastHelper';
import { useLocalModelsApi } from '@/components/localModels/LocalModelsTarget';
import type { LocalModelsApi } from '@loxaic/api-client';

/**
 * The Host models screen's one copy of the server's state.
 *
 * Polled — there is no push channel for this, and the answer is small — every
 * second while the runtime is installing or anything is downloading, and every
 * fifteen seconds otherwise. Every action answers with fresh state or is
 * followed by a refresh, so the screen never shows its own guess for long.
 *
 * `token` is the admin's or null, as for `useProviders`: a non-admin's screen
 * never calls routes that would 403 them.
 */
export function useLocalModels(token: string | null) {
  const api = useLocalModelsApi();
  const [view, setView] = useState<LocalModelsView | null>(null);
  // What the switches showed before an optimistic change, read from here
  // rather than out of a setState updater, which React may not have run yet.
  const viewRef = useRef<LocalModelsView | null>(null);
  viewRef.current = view;
  const [error, setError] = useState<string | null>(null);
  const { showToast } = useToastHelper();
  // Only the newest answer may land: a slow poll that started before an
  // action must not overwrite what the action just returned.
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    if (!token) return;
    const mine = ++seq.current;
    try {
      const next = await api.getLocalModels();
      if (mine !== seq.current) return;
      setView(next);
      setError(null);
    } catch (err) {
      if (mine !== seq.current) return;
      setError(err instanceof Error ? err.message : 'Could not load host models');
    }
  }, [api, token]);

  const accept = useCallback((next: LocalModelsView) => {
    seq.current++;
    setView(next);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const interval = pollIntervalMs(view);
  useEffect(() => {
    if (!token) return;
    const timer = setInterval(() => { void refresh(); }, interval);
    return () => { clearInterval(timer); };
  }, [token, interval, refresh]);

  /** Run an action; on failure, say why in a toast and hand the error back. */
  const act = useCallback(
    async <T,>(fn: () => Promise<T>, done?: string, onRefused?: (err: unknown) => void): Promise<T | null> => {
      try {
        const result = await fn();
        if (done) showToast(done);
        return result;
      } catch (err) {
        showToast(describeRequestError(err, 'Something went wrong'), 6000);
        // The caller can mark what the refusal is about (an extra option's
        // row), as well as the toast saying it.
        onRefused?.(err);
        return null;
      } finally {
        void refresh();
      }
    },
    [refresh, showToast],
  );

  /** Change one model on screen before the server answers, so a button press
   * shows at once; `seq` keeps a poll already in flight from undoing it. */
  const optimistic = useCallback((id: string, change: Partial<LocalModel>) => {
    seq.current++;
    setView((v) => (v ? { ...v, models: v.models.map((m) => (m.id === id ? { ...m, ...change } : m)) } : v));
  }, []);

  const restart = useCallback(async () => {
    // The route answers after 100 ms, often before the runtime has visibly
    // moved, so the card says "Restarting" from the press.
    seq.current++;
    setView((v) =>
      v ? { ...v, runtime: { ...v.runtime, restart: { phase: 'stopping', cause: 'requested', startedAt: new Date().toISOString() } } } : v,
    );
    const next = await act(() => api.restartLocalRuntime());
    if (next) accept(next);
  }, [api, act, accept]);

  // ── Which llama.cpp runs ────────────────────────────────

  /** A switch restarts the runtime, so it shows as a restart from the press. */
  const restartingNow = useCallback(() => {
    seq.current++;
    setView((v) =>
      v ? { ...v, runtime: { ...v.runtime, restart: { phase: 'stopping', cause: 'requested', startedAt: new Date().toISOString() } } } : v,
    );
  }, []);

  const applied = useCallback(
    async (fn: () => Promise<LocalModelsView>, done?: string): Promise<boolean> => {
      const next = await act(fn, done);
      if (next) accept(next);
      return next !== null;
    },
    [act, accept],
  );

  const downloadVersion = useCallback((tag: string) => applied(() => api.downloadRuntimeVersion(tag)), [api, applied]);
  const deleteVersion = useCallback((tag: string) => applied(() => api.deleteRuntimeVersion(tag), `llama.cpp ${tag} removed`), [api, applied]);
  const addCustom = useCallback(
    (build: Parameters<LocalModelsApi['addCustomRuntime']>[0]) => applied(() => api.addCustomRuntime(build), 'Build added. Downloading…'),
    [api, applied],
  );
  const retryCustom = useCallback((id: string) => applied(() => api.retryCustomRuntime(id)), [api, applied]);
  const deleteCustom = useCallback((id: string) => applied(() => api.deleteCustomRuntime(id), 'Build removed'), [api, applied]);
  const selectVersion = useCallback(
    async (selection: RuntimeSelection) => {
      const before = viewRef.current?.runtime.restart ?? null;
      restartingNow();
      const ok = await applied(() => api.selectRuntimeVersion(selection));
      // Refused: nothing is restarting, and the card must not go on saying so.
      if (!ok) setView((v) => (v ? { ...v, runtime: { ...v.runtime, restart: before } } : v));
      return ok;
    },
    [api, applied, restartingNow],
  );
  const revertVersion = useCallback(async () => {
    const before = viewRef.current?.runtime.restart ?? null;
    restartingNow();
    const ok = await applied(() => api.revertRuntimeVersion());
    if (!ok) setView((v) => (v ? { ...v, runtime: { ...v.runtime, restart: before } } : v));
    return ok;
  }, [api, applied, restartingNow]);

  const load = useCallback(
    async (id: string) => {
      optimistic(id, { runtimeStatus: 'loading', loadError: null });
      await act(() => api.loadLocalModel(id));
    },
    [api, act, optimistic],
  );

  const unload = useCallback(
    async (id: string) => {
      const before = viewRef.current?.models.find((m) => m.id === id)?.runtimeStatus ?? null;
      optimistic(id, { runtimeStatus: 'unloaded' });
      const result = await act(() => api.unloadLocalModel(id));
      if (result === null) optimistic(id, { runtimeStatus: before });
    },
    [api, act, optimistic],
  );

  const updateSettings = useCallback(
    async (patch: Parameters<LocalModelsApi['updateLocalModelsSettings']>[0], onRefused?: (err: unknown) => void) => {
      const next = await act(() => api.updateLocalModelsSettings(patch), undefined, onRefused);
      if (next) accept(next);
      return next !== null;
    },
    [api, act, accept],
  );

  const download = useCallback(
    (input: Parameters<LocalModelsApi['downloadLocalModel']>[0]) => act(() => api.downloadLocalModel(input), 'Download started'),
    [api, act],
  );

  const pause = useCallback((id: string) => act(() => api.pauseLocalModel(id)), [api, act]);
  const resume = useCallback((id: string) => act(() => api.resumeLocalModel(id)), [api, act]);
  const cancel = useCallback((id: string) => act(() => api.cancelLocalModel(id), 'Download cancelled'), [api, act]);
  const remove = useCallback((id: string) => act(() => api.deleteLocalModel(id), 'Model deleted'), [api, act]);
  const downloadHead = useCallback((id: string, path: string) => act(() => api.downloadMtpHead(id, path), 'MTP head download started'), [api, act]);
  const removeHead = useCallback((id: string) => act(() => api.removeMtpHead(id), 'MTP head removed'), [api, act]);

  const update = useCallback(
    async (
      id: string,
      patch: {
        enabled?: boolean;
        pinned?: boolean;
        displayName?: string;
        loadSettings?: LoadSettings;
        contextStages?: ContextStagesConfig | null;
        extraOptions?: ExtraOption[] | null;
      },
      onRefused?: (err: unknown) => void,
    ): Promise<LocalModel | null> => {
      // Optimistic for the switches, which should not lag a poll behind the
      // tap. Bumping `seq` is what makes that true: a poll already in flight
      // would otherwise land with the server's pre-tap answer and flip it back.
      const { enabled, pinned } = patch;
      const before = viewRef.current?.models.find((m) => m.id === id);
      const restore = before ? { enabled: before.enabled, pinned: before.pinned } : null;
      if (enabled !== undefined || pinned !== undefined) {
        seq.current++;
        setView((v) =>
          v
            ? {
                ...v,
                models: v.models.map((m) =>
                  m.id === id
                    ? {
                        ...m,
                        ...(enabled !== undefined ? { enabled } : {}),
                        // Disabling unpins, on the server too.
                        ...(pinned !== undefined ? { pinned } : enabled === false ? { pinned: false } : {}),
                      }
                    : m,
                ),
              }
            : v,
        );
      }
      const result = await act(() => api.updateLocalModel(id, patch), undefined, onRefused);
      // Saving a loaded model's settings reloads it; say so, since the sheet
      // closes and the row only shows "Loading…".
      if (result?.reloading) showToast(`Saved. Reloading ${result.displayName} with the new settings.`);
      // Put the switch back when the server did not take it. The refresh act()
      // runs afterwards fails too while the server is unreachable, so it used
      // to stay in the position the server refused.
      if (result === null && restore && (enabled !== undefined || pinned !== undefined)) {
        seq.current++;
        setView((v) => (v ? { ...v, models: v.models.map((m) => (m.id === id ? { ...m, ...restore } : m)) } : v));
      }
      return result;
    },
    [api, act, showToast],
  );

  return {
    view,
    error,
    refresh,
    restart,
    load,
    unload,
    updateSettings,
    download,
    pause,
    resume,
    cancel,
    remove,
    update,
    downloadHead,
    removeHead,
    downloadVersion,
    deleteVersion,
    addCustom,
    retryCustom,
    deleteCustom,
    selectVersion,
    revertVersion,
  };
}
