import { beforeEach, describe, expect, it, vi } from 'vitest';

const asyncStore = new Map<string, string>();

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: () => Promise.resolve([...asyncStore.keys()]),
    multiGet: (keys: string[]) => Promise.resolve(keys.map((k) => [k, asyncStore.get(k) ?? null])),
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
    // post-hydration adoption must not clobber it.
    asyncStore.set('loxaic-theme', 'light');
    setThemePreference('dark'); // writes through to the cache and AsyncStorage
    await hydrateStorage();
    expect(themePreference()).toBe('dark');
  });

  it('ignores a stored value that is not a preference', async () => {
    asyncStore.set('loxaic-theme', 'solarized');
    await hydrateStorage();
    expect(themePreference()).toBe('dark');
  });

  it('keeps the default when nothing is stored', async () => {
    await hydrateStorage();
    expect(themePreference()).toBe('dark');
  });
});
