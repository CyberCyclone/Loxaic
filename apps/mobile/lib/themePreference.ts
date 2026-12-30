/**
 * The stored theme preference, as a store (lib/storage.ts) behind a React
 * hook.
 *
 * The store outlives the components that read it: on native the cache fills
 * from AsyncStorage after the first render (hydrateStorage runs in
 * SessionProvider's effect), so the first read can miss a key that is in
 * storage and latch the default. `onStorageHydrated` re-reads once the cache
 * is filled and notifies the subscribers. A choice made while the cache was
 * still filling survives this: lib/storage.ts keeps a key written during the
 * hydration read, so the re-read sees the choice, not the stale stored value.
 *
 * `hooks/useTheme.ts` is the only consumer.
 */
import { getItem, onStorageHydrated, setItem } from '@/lib/storage';

export type ThemePreference = 'light' | 'dark' | 'system';

const KEY = 'loxaic-theme';
// The system's, which is also the only thing the native splash can follow: the
// phone draws it (`dark` in app.json) before any of the app's code runs.
const DEFAULT: ThemePreference = 'system';

const listeners = new Set<() => void>();
let current: ThemePreference = DEFAULT;
let loaded = false;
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

/** Stores and applies a choice. */
export function setThemePreference(preference: ThemePreference): void {
  current = preference;
  setItem(KEY, preference);
  notify();
}

/** For tests only: pretend the app has just started. */
export function __resetThemePreferenceForTest(): void {
  current = DEFAULT;
  loaded = false;
  watching = false;
  listeners.clear();
}
