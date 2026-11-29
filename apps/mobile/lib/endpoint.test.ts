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

const { storageKeyFor, resolveEndpoint, currentEndpoint, currentServerKey, setEndpoint, subscribeToDesktopEndpoint } = await import(
  './endpoint'
);
type State = Parameters<typeof storageKeyFor>[1];

const NUKE = 'https://loxaic-nuke.tail47eac7.ts.net';
const tsnetClient = (apiBaseUrl: string | null) => ({
  mode: 'client' as const,
  storedMode: 'client' as const,
  apiBaseUrl,
  client: { hostUrl: NUKE, via: 'tsnet' as const, controlUrl: null },
});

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
  it("files a desktop client under its host's address, not the sidecar's port", () => {
    expect(storageKeyFor('http://127.0.0.1:59733', tsnetClient('http://127.0.0.1:59733') as State)).toBe(NUKE);
    expect(storageKeyFor('http://127.0.0.1:51695', tsnetClient('http://127.0.0.1:51695') as State)).toBe(NUKE);
  });

  it('keeps the request address for everything else', () => {
    const solo = { mode: 'solo', storedMode: 'solo', client: null } as State;
    expect(storageKeyFor('http://127.0.0.1:4100', solo)).toBe('http://127.0.0.1:4100');
    expect(storageKeyFor('https://box.example', null)).toBe('https://box.example');
  });

  it('reads a stored client config while the stack is down', () => {
    const down = { mode: null, storedMode: 'client', client: { hostUrl: NUKE, via: 'tsnet', controlUrl: null } } as State;
    expect(storageKeyFor('http://127.0.0.1:1', down)).toBe(NUKE);
  });

  it('has no key without an address', () => {
    expect(storageKeyFor(null, tsnetClient(null) as State)).toBeNull();
  });
});

describe('resolveEndpoint on the desktop', () => {
  it("asks the main process, not the window's launch-time address", async () => {
    desktop('http://127.0.0.1:59733', () => Promise.resolve(tsnetClient('http://127.0.0.1:51695')));
    expect(await resolveEndpoint(true)).toBe('http://127.0.0.1:51695');
    expect(apiBase.url).toBe('http://127.0.0.1:51695');
    expect(currentServerKey()).toBe(NUKE);
  });

  it('falls back to the launch-time address when the main process cannot answer', async () => {
    desktop('http://127.0.0.1:4100', () => Promise.reject(new Error('no handler')));
    expect(await resolveEndpoint(true)).toBe('http://127.0.0.1:4100');
    expect(currentServerKey()).toBe('http://127.0.0.1:4100');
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
    expect(currentServerKey()).toBe(NUKE);
    bridge.push({ ...tsnetClient(null) });
    expect(currentServerKey()).toBeNull();
  });
});
