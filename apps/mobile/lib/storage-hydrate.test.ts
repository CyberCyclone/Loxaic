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

const { hydrateStorage, getItem, onStorageHydrated, isStorageHydrated, __resetStorageForTest } =
  await import('./storage');

describe('hydrateStorage on native', () => {
  beforeEach(() => {
    __resetStorageForTest();
    asyncStore.clear();
    asyncStore.set('loxaic-theme', 'light');
    asyncStore.set('loxaic-smart-routing', '{"enabled":true}');
  });

  it('reads back the settings keys it wrote', async () => {
    // A key written but absent from KNOWN_KEYS is never read back on native.
    await hydrateStorage();
    expect(getItem('loxaic-smart-routing')).toBe('{"enabled":true}');
    expect(getItem('loxaic-theme')).toBe('light');
  });

  it('does not notify before hydration and notifies after it', async () => {
    const seen: number[] = [];
    const unsubscribe = onStorageHydrated(() => { seen.push(1); });
    // The cache is still empty at registration: nothing fired yet.
    expect(seen).toEqual([]);
    expect(isStorageHydrated()).toBe(false);

    await hydrateStorage();
    expect(seen).toEqual([1]);
    expect(isStorageHydrated()).toBe(true);

    // The flip fired once; a later registration runs immediately instead.
    const later: number[] = [];
    onStorageHydrated(() => { later.push(1); });
    expect(later).toEqual([1]);

    unsubscribe(); // a no-op once fired
    expect(seen).toEqual([1]);
  });

  it('notifies even when there were no keys to read', async () => {
    asyncStore.clear();
    const seen: number[] = [];
    onStorageHydrated(() => { seen.push(1); });
    await hydrateStorage();
    expect(seen).toEqual([1]);
  });

  it('notifies the rest and still resolves when a listener throws', async () => {
    // One broken reader must not cost the others their only notification, nor
    // reject the bootstrap that awaits hydration.
    const seen: number[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onStorageHydrated(() => { seen.push(1); });
    onStorageHydrated(() => { throw new Error('broken reader'); });
    onStorageHydrated(() => { seen.push(3); });
    await expect(hydrateStorage()).resolves.toBeUndefined();
    expect(seen).toEqual([1, 3]);
    expect(isStorageHydrated()).toBe(true);
    warn.mockRestore();
  });
});
