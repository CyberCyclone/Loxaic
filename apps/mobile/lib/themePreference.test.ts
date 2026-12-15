import { beforeEach, describe, expect, it, vi } from 'vitest';

const asyncStore = new Map<string, string>();
// A hydration read in flight sees what storage held when getAllKeys ran, not
// later writes — what the real AsyncStorage read racing a setItem can do. The
// mid-hydration test below pins that a choice landing in this window survives
// (lib/storage.ts skips stale-fill for keys written during the read, and the
// store's chosen guard stands the adoption down).
let readSnapshot: Map<string, string> | null = null;

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: () => {
      readSnapshot = new Map(asyncStore);
      return Promise.resolve([...readSnapshot.keys()]);
    },
    multiGet: (keys: string[]) =>
      Promise.resolve(
        keys.map((k) => [k, (readSnapshot ?? asyncStore).get(k) ?? null]),
      ),
    setItem: (k: string, v: string) => {
      asyncStore.set(k, v);
      return Promise.resolve();
    },
    removeItem: (k: string) => {
      asyncStore.delete(k);
      return Promise.resolve();
    },
  },
}));

// The store watches storage from its module scope, so it has to be imported
// while the cache is still empty — the order the app starts in — and through
// the `@/` alias the app itself uses, so every file here shares one instance
// of lib/storage.ts (a relative import would resolve to a second copy).
const { hydrateStorage, __resetStorageForTest } = await import('@/lib/storage');
const {
  themePreference,
  setThemePreference,
  subscribeThemePreference,
  __resetThemePreferenceForTest,
} = await import('@/lib/themePreference');

describe('themePreference on native', () => {
  beforeEach(() => {
    // A cold app start: nothing read, nothing chosen, cache empty. The
    // watchers registered at import are gone with the reset, so each test
    // re-subscribes — exactly what a component mounting does.
    __resetStorageForTest();
    __resetThemePreferenceForTest();
    asyncStore.clear();
  });

  it('adopts the stored preference once storage has hydrated', async () => {
    // The bug this store exists to fix: the first read runs before
    // hydrateStorage() has filled the cache, latches the default, and the
    // stored choice is never seen again — the app reverts to dark on relaunch.
    asyncStore.set('loxaic-theme', 'light');

    // First read, pre-hydration: the cache is empty, so it sees the default.
    expect(themePreference()).toBe('dark');
    const unsubscribe = subscribeThemePreference(() => undefined);

    await hydrateStorage();
    expect(themePreference()).toBe('light');
    unsubscribe();
  });

  it('notifies subscribers when it adopts the stored preference', async () => {
    asyncStore.set('loxaic-theme', 'system');
    let seen = 0;
    const unsubscribe = subscribeThemePreference(() => { seen += 1; });
    expect(seen).toBe(0);

    await hydrateStorage();
    expect(seen).toBe(1);
    expect(themePreference()).toBe('system');
    unsubscribe();
  });

  it('keeps a choice made before hydration finished', async () => {
    // Someone changed the theme while the cache was still filling: the
    // hydration read already in flight still holds the old value, and the
    // adoption must not clobber the choice. The subscription is what
    // registers the adoption watcher (watch(), from a mounting component),
    // so without it this test would pass with the watcher's chosen guard
    // deleted — there would be no adoption to stand down.
    asyncStore.set('loxaic-theme', 'light');
    expect(themePreference()).toBe('dark'); // first read latches the default
    const unsubscribe = subscribeThemePreference(() => undefined);

    const hydrating = hydrateStorage(); // the read of 'light' is in flight
    setThemePreference('dark'); // the choice lands mid-hydration
    await hydrating;
    expect(themePreference()).toBe('dark');
    unsubscribe();
  });

  it('ignores a stored value that is not a preference', async () => {
    // Subscribed so the adoption watcher runs: a junk value must survive
    // hydration without being adopted, leaving the default.
    asyncStore.set('loxaic-theme', 'solarized');
    const unsubscribe = subscribeThemePreference(() => undefined);
    await hydrateStorage();
    expect(themePreference()).toBe('dark');
    unsubscribe();
  });

  it('keeps the default when nothing is stored', async () => {
    const unsubscribe = subscribeThemePreference(() => undefined);
    await hydrateStorage();
    expect(themePreference()).toBe('dark');
    unsubscribe();
  });
});
