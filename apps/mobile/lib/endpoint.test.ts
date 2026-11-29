import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Where a desktop renderer's requests go, and what its session and cache are
 * filed under. Both broke on a Tailscale client: the bridge's launch-time
 * address went stale after a server switch, and keying storage by the
 * sidecar's loopback port signed the person out at every launch.
 */
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
const stored = new Map<string, string>();
vi.mock('./storage', () => ({ getItem: (key: string) => stored.get(key) ?? null }));
const apiBase = vi.hoisted(() => ({ url: null as string | null }));
vi.mock('@loxaic/api-client', () => ({
  setApiBaseUrl: (url: string) => {
    apiBase.url = url;
  },
}));

const {
  storageKeyFor,
  resolveEndpoint,
  refreshEndpoint,
  currentEndpoint,
  currentServerKey,
  onEndpointChange,
  setEndpoint,
  subscribeToDesktopEndpoint,
} = await import('./endpoint');

const NUKE_KEY = 'tsnet+tailscale+https://loxaic-nuke.tail47eac7.ts.net';
/** A tailnet client's state as the main process reports it. */
const tsnetClient = (apiBaseUrl: string | null) => ({ mode: 'client' as const, apiBaseUrl, serverKey: NUKE_KEY });

/** A desktop bridge whose launch-time address is `launch` and whose main process now reports `live`. */
function desktop(launch: string | null, live: () => Promise<unknown>) {
  let push: ((state: unknown) => void) | null = null;
  vi.stubGlobal('window', {
    location: { origin: 'app://-', port: '', protocol: 'app:', hostname: '-' },
    loxaic: {
      platform: 'electron',
      apiBaseUrl: launch,
      instance: {
        getState: live,
        onStackState: (cb: (state: unknown) => void) => {
          push = cb;
          return () => undefined;
        },
      },
    },
  });
  return { push: (state: unknown) => push?.(state) };
}

beforeEach(() => {
  stored.clear();
  apiBase.url = null;
  setEndpoint(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('storageKeyFor', () => {
  it('takes the key the main process names', () => {
    expect(storageKeyFor('http://127.0.0.1:59733', { serverKey: NUKE_KEY })).toBe(NUKE_KEY);
    // A launch override pointing at another server: the main process keys it
    // by its own address, whatever host config.json names.
    expect(storageKeyFor('https://a.example', { serverKey: 'https://a.example' })).toBe('https://a.example');
  });

  it('keys by the address without a desktop, or from a desktop build that names no key', () => {
    expect(storageKeyFor('https://box.example', null)).toBe('https://box.example');
    expect(storageKeyFor('http://127.0.0.1:4100', {})).toBe('http://127.0.0.1:4100');
  });

  it('keeps the key while the address is not there yet', () => {
    expect(storageKeyFor(null, { serverKey: NUKE_KEY })).toBe(NUKE_KEY);
    expect(storageKeyFor(null, { serverKey: null })).toBeNull();
  });
});

describe('resolveEndpoint on the desktop', () => {
  it("asks the main process, not the window's launch-time address", async () => {
    desktop('http://127.0.0.1:59733', () => Promise.resolve(tsnetClient('http://127.0.0.1:51695')));
    expect(await resolveEndpoint(true)).toBe('http://127.0.0.1:51695');
    expect(apiBase.url).toBe('http://127.0.0.1:51695');
    expect(currentServerKey()).toBe(NUKE_KEY);
  });

  it('falls back to the launch-time address when the main process cannot answer', async () => {
    desktop('http://127.0.0.1:4100', () => Promise.reject(new Error('no handler')));
    expect(await resolveEndpoint(true)).toBe('http://127.0.0.1:4100');
    expect(currentServerKey()).toBe('http://127.0.0.1:4100');
  });

  it("keeps a client's key while its tailnet join is still under way, never the page's origin", async () => {
    desktop(null, () => Promise.resolve(tsnetClient(null)));
    expect(await resolveEndpoint(true)).toBeNull();
    expect(currentEndpoint()).toBeNull();
    expect(currentServerKey()).toBe(NUKE_KEY);
    expect(apiBase.url).toBeNull();
  });

  it('lets a Settings override win, keyed by itself', async () => {
    stored.set('loxaic-endpoint', 'https://pinned.example');
    desktop('http://127.0.0.1:59733', () => Promise.resolve(tsnetClient('http://127.0.0.1:51695')));
    expect(await resolveEndpoint(true)).toBe('https://pinned.example');
    expect(currentServerKey()).toBe('https://pinned.example');
  });

  it('keys a pushed switch by the new host', () => {
    const bridge = desktop(null, () => Promise.resolve(null));
    subscribeToDesktopEndpoint();
    bridge.push(tsnetClient('http://127.0.0.1:51695'));
    expect(currentEndpoint()).toBe('http://127.0.0.1:51695');
    expect(currentServerKey()).toBe(NUKE_KEY);
    bridge.push({ mode: null, apiBaseUrl: null, serverKey: null });
    expect(currentServerKey()).toBeNull();
  });
});

describe('refreshEndpoint', () => {
  it("keeps the resolved key when an override is dropped, and tells every listener", async () => {
    desktop('http://127.0.0.1:59733', () => Promise.resolve(tsnetClient('http://127.0.0.1:51695')));
    setEndpoint('https://pinned.example');
    const heard: (string | null)[] = [];
    const stop = onEndpointChange((url) => heard.push(url));
    expect(await refreshEndpoint()).toBe('http://127.0.0.1:51695');
    stop();
    expect(heard).toEqual(['http://127.0.0.1:51695']);
    expect(currentServerKey()).toBe(NUKE_KEY);
  });
});
