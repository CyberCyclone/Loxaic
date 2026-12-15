import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Cross-platform key-value store with a synchronous in-memory cache.
 *
 * Web uses localStorage directly (kept key-compatible with the old Vite app:
 * loxaic-theme, loxaic-settings, …). Native reads go through the cache,
 * which `hydrateStorage()` fills from AsyncStorage once at app start.
 *
 * It is awaited inside SessionProvider's effect (lib/session.tsx), *not*
 * ahead of first render — the root layout's font gate gates fonts, nothing
 * else — and child effects run before parent effects. So a mount effect
 * anywhere below the provider runs with the cache still empty, and a read
 * there gets a miss for a key that is in storage. Anything that has to read
 * at start-up gates on `isStorageHydrated()` (or on SessionProvider's
 * `ready`, which is set after this resolves) rather than assuming.
 */
const cache = new Map<string, string>();

// Web's localStorage is synchronous, so there is nothing to wait for there.
let hydrated = Platform.OS === 'web';

/** Whether native reads can be trusted yet. */
export function isStorageHydrated(): boolean {
  return hydrated;
}

// Listeners for the hydration flip, so a value read at mount (a module-level
// latch, a useState initialiser) can re-read once the cache is filled. They
// fire at most once per app start — after that the cache never empties again.
const hydrationListeners = new Set<() => void>();

/**
 * Runs `cb` when the native cache has been filled from AsyncStorage, and
 * immediately when it already has (web, or a second call after hydration).
 * A read taken before hydration misses keys that are in storage (see the
 * module doc); this is how such a reader gets the value back without
 * guessing at timings. The unsubscribe is a no-op once fired.
 */
export function onStorageHydrated(cb: () => void): () => void {
  if (hydrated) {
    cb();
    return () => undefined;
  }
  hydrationListeners.add(cb);
  return () => {
    hydrationListeners.delete(cb);
  };
}

/** For tests only: pretend the app has just started. */
export function __resetStorageForTest(): void {
  cache.clear();
  hydrated = Platform.OS === 'web';
  hydrationListeners.clear();
  touchedSinceRead.clear();
}

// Keys written or removed while a hydration read was in flight. The read's
// value is older than the write, so the fill loop must not let it land —
// otherwise the cache reverts the write (AsyncStorage already has the new
// value, and setItem kept it in the cache until then).
const touchedSinceRead = new Set<string>();

const KNOWN_KEYS = [
  'loxaic-theme',
  'loxaic-settings',
  'loxaic-endpoint',
  'loxaic-selected-model',
  'loxaic-smart-routing',
  'loxaic-thinking-levels',
] as const;

/**
 * Prefixes whose keys are discovered at hydration rather than listed above.
 *
 * The fixed list can't hold the message cache: its keys are per endpoint, per
 * user, and per conversation, so they aren't known until they exist. A key
 * written under one of these prefixes is read back on native like any other;
 * a key that is neither listed nor prefixed is written and then silently
 * never read again, which is the trap this rule exists to close.
 */
const KNOWN_PREFIXES = ['loxaic-cache:', 'loxaic-session-token:'] as const;

function isKnownKey(key: string): boolean {
  return (
    (KNOWN_KEYS as readonly string[]).includes(key) ||
    KNOWN_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export async function hydrateStorage(): Promise<void> {
  if (Platform.OS === 'web') {
    hydrated = true;
    return;
  }
  try {
    // getAllKeys, then filter — AsyncStorage has no prefix query, and reading
    // every key would pull in whatever other libraries have stored.
    const all = await AsyncStorage.getAllKeys();
    const wanted = all.filter(isKnownKey);
    if (wanted.length > 0) {
      const pairs = await AsyncStorage.multiGet(wanted);
      for (const [key, value] of pairs) {
        // A key written while this read was in flight is newer than the read;
        // the cache already holds it, and this stale value must not replace it.
        if (value != null && !touchedSinceRead.has(key)) cache.set(key, value);
      }
    }
  } finally {
    hydrated = true;
    touchedSinceRead.clear();
    // One listener throwing must not cost the rest their only notification,
    // and must not escape through the finally and reject the bootstrap.
    for (const listener of [...hydrationListeners]) {
      try {
        listener();
      } catch (err) {
        console.warn('storage hydration listener failed', err);
      }
    }
    hydrationListeners.clear();
  }
}

/** Every stored key under a prefix — the cache's own eviction needs this, and
 * detach needs it to drop one endpoint's data without touching another's. */
export function keysWithPrefix(prefix: string): string[] {
  if (Platform.OS === 'web') {
    try {
      const out: string[] = [];
      for (let i = 0; i < globalThis.localStorage.length; i++) {
        const key = globalThis.localStorage.key(i);
        if (key?.startsWith(prefix)) out.push(key);
      }
      return out;
    } catch {
      return [];
    }
  }
  return [...cache.keys()].filter((key) => key.startsWith(prefix));
}

export function getItem(key: string): string | null {
  if (Platform.OS === 'web') {
    try {
      return globalThis.localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  return cache.get(key) ?? null;
}

export function setItem(key: string, value: string): void {
  if (Platform.OS === 'web') {
    try {
      globalThis.localStorage.setItem(key, value);
    } catch {
      /* private mode etc. */
    }
    return;
  }
  if (!hydrated) touchedSinceRead.add(key);
  cache.set(key, value);
  void AsyncStorage.setItem(key, value);
}

export function removeItem(key: string): void {
  if (Platform.OS === 'web') {
    try {
      globalThis.localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
    return;
  }
  if (!hydrated) touchedSinceRead.add(key);
  cache.delete(key);
  void AsyncStorage.removeItem(key);
}

export function getJson<T>(key: string, fallback: T): T {
  const raw = getItem(key);
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function setJson(key: string, value: unknown): void {
  setItem(key, JSON.stringify(value));
}
