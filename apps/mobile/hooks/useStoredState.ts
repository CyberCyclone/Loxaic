import { useCallback, useEffect, useRef, useState } from 'react';
import { getItem, getJson, onStorageHydrated, setJson } from '@/lib/storage';

/** Every mounted copy of a key, so a write reaches the others. */
const listeners = new Map<string, Set<(value: unknown) => void>>();

/** Pending adoptions per key, told to stand down when a write lands first. */
const writes = new Map<string, Set<() => void>>();

/**
 * useState persisted through lib/storage (localStorage on web, AsyncStorage
 * cache on native). Replacement for the Vite app's useLocalStorage hook.
 *
 * Every component calling it with the same key sees the same value: a write
 * from one is pushed to the rest. Each used to hold its own copy, so the
 * default thinking level saved in Settings did not reach an open chat until
 * the chat remounted — a choice that looked ignored.
 *
 * On native the cache fills from AsyncStorage after the first render
 * (hydrateStorage runs in SessionProvider's effect), so the first read can
 * miss a key that is in storage and show the caller's default. Each mount
 * re-reads once hydration lands and adopts what the cache holds — unless a
 * write has come through this session, which outranks the cache.
 */
export function useStoredState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => getJson<T>(key, initial));

  useEffect(() => {
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    const listener = (next: unknown) => {
      setValue(next as T);
    };
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }, [key]);

  // The latest value, so an update can be resolved outside a state updater:
  // an updater must be pure (React may run it twice, or for a render it then
  // discards), and this one would otherwise write storage and notify others.
  const latest = useRef(value);
  latest.current = value;

  // The value this mount started with: what a missed key looks like.
  const mountValue = useRef(value);

  useEffect(() => {
    // A write before hydration lands ends the adoption: the cache holds the
    // written value from then on, and this mount already shows it.
    let writtenThisMount = false;
    let set = writes.get(key);
    if (!set) {
      set = new Set();
      writes.set(key, set);
    }
    const onWritten = () => { writtenThisMount = true; };
    set.add(onWritten);
    // Compared as the raw string, not the parsed value: getJson re-parses, so
    // an object value never reference-equals what the mount read, and every
    // later mount would re-broadcast a value that did not change.
    const mountRaw = getItem(key);
    const unsubscribe = onStorageHydrated(() => {
      set.delete(onWritten);
      if (writtenThisMount) return;
      const raw = getItem(key);
      if (raw === mountRaw) return;
      const stored = getJson<T>(key, mountValue.current);
      if (stored === mountValue.current) return;
      latest.current = stored;
      setValue(stored);
      for (const l of listeners.get(key) ?? []) l(stored);
    });
    return () => {
      set.delete(onWritten);
      unsubscribe();
    };
  }, [key]);

  const update = useCallback(
    (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === 'function' ? (next as (p: T) => T)(latest.current) : next;
      // Two updates in one tick must chain, not both start from the old value.
      latest.current = resolved;
      setValue(resolved);
      setJson(key, resolved);
      for (const l of writes.get(key) ?? []) l();
      for (const l of listeners.get(key) ?? []) l(resolved);
    },
    [key],
  );
  return [value, update] as const;
}
