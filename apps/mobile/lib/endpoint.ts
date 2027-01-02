import { Platform } from 'react-native';
import { setApiBaseUrl } from '@loxaic/api-client';
import { getItem } from './storage';

/**
 * Endpoint resolution for native apps (Expo / Electron shell).
 *
 * Candidates, in order of preference:
 *   1. Settings override (`loxaic-endpoint`) — always wins, no probing.
 *   2. Electron main process (`instance.getState().apiBaseUrl`, falling back
 *      to the launch-time `window.loxaic.apiBaseUrl`) — see below.
 *   3. LAN URL (EXPO_PUBLIC_LAN_API_URL) — fastest when at home.
 *   4. Public/tailnet URL (EXPO_PUBLIC_API_URL) — works anywhere on the tailnet.
 *   5. Platform dev default (localhost / 10.0.2.2).
 *
 * Candidates 3-4 are probed in parallel via GET /health with a short timeout;
 * the first responder (in preference order) wins. Web builds skip probing —
 * they are same-origin with the API (or use the Settings override).
 *
 * Electron is a special case: its renderer is `Platform.OS === 'web'` (it
 * loads the same static Expo web build), but there is no server at its
 * origin to be same-origin with — dev loads from Metro (localhost:8081, same
 * as this file's own web branch already handles) and prod loads from a
 * bundled app:// scheme. Electron's main process resolves the real API URL
 * itself (it can probe LAN/tailnet candidates and start the embedded
 * Tailscale sidecar — see apps/desktop/src/main.js) and hands it to this
 * renderer via a contextBridge global, since a static bundle has no other
 * way to learn it.
 */

/** What the renderer is allowed to see of a stored host config — never the
 * database URL or password. Null when the current mode has no host section
 * (client, or an unconfigured install). See config.js's hostSettingsView. */
/** A host's tailnet exposure, as stored. Never carries the auth key. */
export interface TailnetSettings {
  enabled: boolean;
  hostname: string;
  funnel: boolean;
  controlUrl?: string;
}

export interface HostSettingsView {
  name: string;
  port: number;
  bind: 'lan' | 'localhost';
  advertiseUrl: string | null;
  db: { kind: string };
  tailnet: TailnetSettings | null;
}

export interface ClientSettingsView {
  hostUrl: string;
  via: 'direct' | 'tsnet';
  controlUrl: string | null;
}

/**
 * The embedded Tailscale sidecar, live. `needs-auth` carries the link a
 * person has to open to approve this machine; `up` carries the address the
 * node is reachable at (a host's `https://….ts.net`, or a client's local
 * proxy); `error` carries a sentence. `off` when no sidecar is running.
 */
export interface TailnetState {
  state: 'off' | 'starting' | 'needs-auth' | 'up' | 'error';
  mode: 'serve' | 'client' | null;
  authUrl: string | null;
  url: string | null;
  funnel: boolean;
  error: string | null;
  status: { ips?: string[]; certDomain?: string } | null;
}

/** Everything the desktop main process can be asked to do, plus the launch
 * URL. See apps/desktop/src/preload.cjs — absent on every other platform. */
export interface InstanceState {
  mode: 'solo' | 'host' | 'client' | null;
  /** The mode config.json holds, even when nothing is running (`mode` null). */
  storedMode: 'solo' | 'host' | 'client' | null;
  apiBaseUrl: string | null;
  /** What to file this server's session token and cache under, as the main
   * process names it (`clientServerKey`): the stored host for a client
   * started from config.json, `apiBaseUrl` otherwise. Absent from older
   * desktop builds. */
  serverKey?: string | null;
  needsOnboarding: boolean;
  defaultHostName: string;
  defaultPort: number;
  lanAddress: string | null;
  /** This machine's executor id — the same id it registers under, so the
   * chooser can tell "this machine" from the user's others. */
  instanceId: string;
  host: HostSettingsView | null;
  client: ClientSettingsView | null;
  /** The port the server actually bound — can differ from what was
   * requested (an adopted leftover, say). Null off solo/host. */
  listenPort: number | null;
  /** What the server was actually told to advertise — after a tailnet join,
   * the ts.net address, whatever config.json says. Null off solo/host. */
  effectiveAdvertiseUrl: string | null;
  defaultTailnetHostname: string;
  /** Whether an auth key is stored; the key itself never leaves the main
   * process. */
  hasTailnetAuthKey: boolean;
  tailnet: TailnetState;
  error?: string;
}

/** Payload accepted by `instance.setMode` — the renderer's only way to write
 * config.json. Mirrors config.js's `buildConfig` input; validation is
 * authoritative there, not here. An `authKey` anywhere in it is peeled off by
 * the main process into secrets.json: absent leaves the stored one alone,
 * empty clears it. */
export interface InstanceConfigInput {
  mode: 'solo' | 'host' | 'client';
  host?: {
    name?: string;
    port?: number;
    bind?: 'lan' | 'localhost';
    advertiseUrl?: string;
    tailnet?: Partial<TailnetSettings> & { authKey?: string };
  };
  client?: {
    hostUrl?: string;
    via?: 'direct' | 'tsnet';
    controlUrl?: string;
    authKey?: string;
  };
}

/** The local executor as the main process reports it. `roots` is the list
 * the user chose in the native folder dialog; `unavailable` means the
 * install has no executor payload (a dev launch without build:server). */
export interface ExecutorState {
  state: 'starting' | 'online' | 'connecting' | 'offline' | 'unauthorized' | 'unavailable';
  reason: string | null;
  executorId: string;
  name: string;
  roots: string[];
  /** This desktop's own Loxaic folder, while it is still a root. Absent from
   * an older desktop. */
  defaultFolder?: string | null;
  /** Whether a new agent here starts on this computer (default on). */
  newAgentsHere?: boolean;
}

/** This desktop as a device node (#371), as the main process reports it. */
export interface DeviceNodeState {
  state: 'starting' | 'online' | 'connecting' | 'offline' | 'unauthorized' | 'refused' | 'unavailable';
  reason: string | null;
  /** An admin switched this device off on the host, as the node last heard. */
  disabled: boolean;
  /** Whether this install is a client: only a client can run models for its host. */
  available: boolean;
  /** Whether "Run models on this device" is on. */
  enabled: boolean;
}

/**
 * The desktop updater as the main process reports it.
 *
 * `enabled: false` is not an error — a development build, a launch that
 * switched checks off, an install from a .deb — and `disabledReason` says
 * which, because "this app never updates" and "this app is up to date" look
 * identical from the outside otherwise.
 */
export interface DesktopUpdateState {
  enabled: boolean;
  disabledReason: string | null;
  /** Which desktop app this is — decided when it was packaged. */
  variant: 'production' | 'beta';
  status: 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error';
  /** The version found or downloaded — not the one running. */
  availableVersion: string | null;
  /** 0-1 while downloading. */
  progress: number | null;
  error: string | null;
  /** The running build's version. */
  version: string | null;
}

export interface LoxaicBridge {
  platform: 'electron';
  /** `process.platform` of the desktop app. Optional: older desktop builds
   * do not send it. */
  os?: string;
  apiBaseUrl: string | null;
  /** The machine sleeping or locking, and waking or unlocking. Optional: a
   * renderer served by Metro can meet an older desktop build. */
  power?: {
    onChange: (cb: (state: 'sleep' | 'wake') => void) => () => void;
  };
  /** Keeps the theme choice for the desktop's next launch splash. Absent from
   * an older desktop. */
  theme?: {
    set: (theme: 'light' | 'dark' | 'system') => Promise<void>;
  };
  /** Absent on a desktop build from before devices could run models. */
  node?: {
    getState: () => Promise<DeviceNodeState>;
    setEnabled: (enabled: boolean) => Promise<DeviceNodeState>;
    onState: (cb: (state: DeviceNodeState) => void) => () => void;
  };
  executor: {
    setSession: (token: string | null) => Promise<ExecutorState>;
    getState: () => Promise<ExecutorState>;
    /** Opens the OS folder dialog. Resolves with the chosen folder (now a
     * root), or `canceled`. Takes no path — that is the whole point. */
    pickDirectory: () => Promise<{ path: string; roots: string[] } | { canceled: true }>;
    removeRoot: (dir: string) => Promise<ExecutorState>;
    /** Absent from an older desktop. */
    setNewAgentsHere?: (enabled: boolean) => Promise<ExecutorState>;
    onState: (cb: (state: ExecutorState) => void) => () => void;
  };
  instance: {
    getState: () => Promise<InstanceState>;
    setMode: (config: InstanceConfigInput) => Promise<InstanceState>;
    probeEngine: () => Promise<{ ok: boolean; engine?: string; reason?: string }>;
    /** With `{ via: 'tsnet' }` the probe goes through the embedded sidecar,
     * joining the tailnet first — which, on a first run, waits for the person
     * to approve this machine; follow `onStackState` for the prompt. */
    probeHost: (
      url: string,
      opts?: { via: 'tsnet'; controlUrl?: string },
    ) => Promise<{
      ok: boolean;
      url?: string;
      /** https:// was tried first and nothing spoke TLS there, so this is
       * the cleartext address — say so before anyone connects to it. */
      plainHttp?: boolean;
      reason?: string;
      cluster?: { id: string; name: string };
      hosts?: { id: string; name: string; online: boolean }[];
    }>;
    testDb: (input: { url: string; password?: string }) => Promise<{ ok: boolean; url?: string; reason?: string }>;
    detach: () => Promise<InstanceState>;
    onStackState: (cb: (state: InstanceState) => void) => () => void;
  };
  updates: {
    getState: () => Promise<DesktopUpdateState>;
    check: () => Promise<DesktopUpdateState>;
    /** Stops the embedded stack and restarts into the downloaded update. */
    install: () => Promise<DesktopUpdateState>;
    onState: (cb: (state: DesktopUpdateState) => void) => () => void;
  };
  tailnet: {
    getState: () => Promise<TailnetState>;
    /** Opens the approval link the sidecar printed — never one the renderer
     * names. */
    openAuthUrl: () => Promise<TailnetState>;
    restart: () => Promise<TailnetState>;
  };
}

type ElectronWindow = Window & { loxaic?: LoxaicBridge };

/** The desktop bridge, or null on web/native. */
export function electronBridge(): LoxaicBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as ElectronWindow).loxaic ?? null;
}

const PROBE_TIMEOUT_MS = 1500;

async function probe(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/health`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let resolved: string | null = null;
let serverKey: string | null = null;

/**
 * The name this server's session token and offline cache are filed under.
 *
 * Usually the address the requests go to. Not for a desktop client: there the
 * requests go to the Tailscale sidecar's loopback proxy, whose port is new on
 * every launch and every server switch, so keying by it signed the person out
 * at each restart and stranded the cache. The main process names the key
 * (`serverKey`), because only it knows whether `apiBaseUrl` came from the
 * stored client config or from a launch override pointing somewhere else.
 * Kept while a tailnet join is still under way, so the stored session is
 * found before the address arrives.
 */
export function storageKeyFor(apiBaseUrl: string | null, state: Pick<InstanceState, 'serverKey'> | null): string | null {
  return state?.serverKey ?? apiBaseUrl;
}

/**
 * Where a desktop renderer's requests go, asked of the main process now.
 *
 * Never the bridge's `apiBaseUrl` alone when the main process can answer: that
 * is fixed when the window opens, so after a server switch it names the
 * previous sidecar's port, which is closed. Onboarding re-resolves right after
 * its switch, and reading it there sent every request to that dead port.
 */
async function desktopResolution(bridge: LoxaicBridge): Promise<{ url: string | null; key: string | null }> {
  let live: InstanceState | null;
  try {
    live = await bridge.instance.getState();
  } catch {
    live = null;
  }
  const url = live ? live.apiBaseUrl : bridge.apiBaseUrl;
  return { url, key: storageKeyFor(url, live) };
}

/**
 * Resolve the best API endpoint and configure the api-client with it.
 * Cached for the session; call `resolveEndpoint(true)` to force a re-probe
 * (e.g. after a connection failure).
 */
export async function resolveEndpoint(force = false): Promise<string | null> {
  if (resolved && !force) return resolved;

  const override = getItem('loxaic-endpoint');
  if (override) {
    resolved = override;
    serverKey = override;
    setApiBaseUrl(override);
    return override;
  }

  const bridge = electronBridge();
  if (bridge) {
    const desktop = await desktopResolution(bridge);
    if (desktop.url) {
      resolved = desktop.url;
      serverKey = desktop.key;
      setApiBaseUrl(desktop.url);
      return desktop.url;
    }
    // A client whose tailnet join outlasted the launch grace: its address
    // arrives with a later push. Falling through would resolve to the page's
    // own app:// origin, find no session under it and sign the person out.
    if (desktop.key) {
      resolved = null;
      serverKey = desktop.key;
      return null;
    }
  }

  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    // Metro dev server → API on the same host, default port; otherwise
    // same-origin. Using window.location.hostname (not a hardcoded
    // "localhost") matters as soon as Metro itself is reached remotely —
    // e.g. a browser opening http://<tailscale-ip>:8081 needs the API at
    // that same tailscale-ip:4000, not at its own machine's localhost.
    const url =
      window.location.port === '8081'
        ? `${window.location.protocol}//${window.location.hostname}:4000`
        : window.location.origin;
    resolved = url;
    serverKey = url;
    setApiBaseUrl(url);
    return url;
  }

  const lan = process.env.EXPO_PUBLIC_LAN_API_URL;
  const remote = process.env.EXPO_PUBLIC_API_URL;
  const fallback =
    Platform.OS === 'android' ? 'http://10.0.2.2:4000' : 'http://localhost:4000';

  const candidates = [lan, remote].filter((u): u is string => !!u);
  if (candidates.length > 0) {
    const results = await Promise.all(candidates.map(probe));
    const winner = candidates.find((_, i) => results[i]);
    if (winner) {
      resolved = winner;
      serverKey = winner;
      setApiBaseUrl(winner);
      return winner;
    }
    // Nothing reachable right now — prefer the remote URL (most likely to
    // start working once the tailnet reconnects) and let callers re-probe.
    const best = remote ?? candidates[0];
    resolved = best;
    serverKey = best;
    setApiBaseUrl(best);
    return best;
  }

  resolved = fallback;
  serverKey = fallback;
  setApiBaseUrl(fallback);
  return fallback;
}

/** Currently resolved endpoint, if resolution has run. */
export function currentEndpoint(): string | null {
  return resolved;
}

/** What to file this server's token and cache under (`storageKeyFor`). */
export function currentServerKey(): string | null {
  return serverKey;
}

type EndpointListener = (url: string | null) => void;
const listeners = new Set<EndpointListener>();

/**
 * Point the app at `url` now, and tell everything holding a socket.
 *
 * This is the seam that makes an endpoint change take effect without an app
 * restart. Writing storage alone was never enough: the api-client keeps its
 * own base URL and the chat/agent sockets are opened from a URL captured when
 * their effect last ran, so both have to be told.
 *
 * `null` clears the resolution — the caller has removed the override and the
 * next `resolveEndpoint()` should start over.
 */
export function setEndpoint(url: string | null, key: string | null = url): void {
  resolved = url;
  serverKey = key;
  if (url) setApiBaseUrl(url);
  for (const listener of listeners) listener(url);
}

/**
 * Resolve from scratch and tell every listener: the path for dropping a
 * Settings override. The key comes from the resolution, not from the address
 * (`setEndpoint(url)` alone would file a desktop client's session under its
 * sidecar port and sign the person out).
 */
export async function refreshEndpoint(): Promise<string | null> {
  const url = await resolveEndpoint(true);
  setEndpoint(url, serverKey);
  return url;
}

/** Subscribe to endpoint changes. Returns an unsubscribe function. */
export function onEndpointChange(listener: EndpointListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Keeps the renderer following the desktop main process. A mode switch or a
 * detach changes where the API lives, and the app must follow it in place —
 * the alternative is telling the user to restart, for a change they made
 * inside the app.
 *
 * No-op off Electron.
 */
export function subscribeToDesktopEndpoint(): () => void {
  const bridge = electronBridge();
  if (!bridge) return () => undefined;
  return bridge.instance.onStackState((state) => {
    // A Settings override outranks the bridge (it always has), so a user who
    // pinned an endpoint keeps it across a mode change they didn't make.
    if (getItem('loxaic-endpoint')) return;
    setEndpoint(state.apiBaseUrl, storageKeyFor(state.apiBaseUrl, state));
  });
}
