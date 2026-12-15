/**
 * The stored theme preference, as a store (lib/storage.ts) behind a React
 * hook.
 *
 * The store outlives the components that read it: on native the cache fills
 * from AsyncStorage after the first render (hydrateStorage runs in
 * SessionProvider's effect), so the first read can miss a key that is in
 * storage and latch the default. `onStorageHydrated` re-reads once the cache
 * is filled and notifies the subscribers — a choice made this session outranks
 * whatever the cache held, and is never clobbered.
 *
 * `hooks/useTheme.ts` is the only consumer.
 */
import { getItem, onStorageHydrated, setItem } from '@/lib/storage';

export type ThemePreference = 'light' | 'dark' | 'system';

const KEY = 'loxaic-theme';
const DEFAULT: ThemePreference = 'dark';

const listeners = new Set<() => void>();
let current: ThemePreference = DEFAULT;
let loaded = false;
let chosen = false;
let watching = false;

function isPreference(value: string | null): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

function notify(): void {
  listeners.forEach((l) => { l(); });
}

/** The current preference, reading storage once on the first call. */
export function themePreference(): ThemePreference {
  if (!loaded) {
    const stored = getItem(KEY);
    if (isPreference(stored)) current = stored;
    loaded = true;
  }
  return current;
}

function watch(): void {
  if (watching) return;
  watching = true;
  onStorageHydrated(() => {
    if (chosen) return;
    const stored = getItem(KEY);
    if (!isPreference(stored) || stored === current) return;
    current = stored;
    notify();
  });
}

export function subscribeThemePreference(cb: () => void): () => void {
  watch();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Stores and applies a choice; it wins over anything storage still holds. */
export function setThemePreference(preference: ThemePreference): void {
  chosen = true;
  current = preference;
  setItem(KEY, preference);
  notify();
}

/** For tests only: pretend the app has just started. */
export function __resetThemePreferenceForTest(): void {
  current = DEFAULT;
  loaded = false;
  chosen = false;
  watching = false;
  listeners.clear();
}
