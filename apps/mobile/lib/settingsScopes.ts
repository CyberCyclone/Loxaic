/**
 * The three things a setting can belong to, and which rows the settings menu
 * shows under each.
 *
 * - **Your account**: stored on the server for you, so the same on every
 *   device you sign in on.
 * - **Host server**: the server everyone on it shares. An admin's to change;
 *   everyone else sees what it allows.
 * - **This device**: stored on this device (this copy of the app) only.
 *
 * A row goes under the scope its value is stored in, never the one it seems
 * closest to: that is the whole point of the split.
 */
import type { SettingsPage } from './settingsNav';

export const SETTINGS_SCOPES = ['account', 'host', 'device'] as const;
export type SettingsScope = (typeof SETTINGS_SCOPES)[number];

export const PAGE_SCOPE: Record<SettingsPage, SettingsScope> = {
  account: 'account',
  defaults: 'account',
  checkins: 'account',
  notifications: 'account',
  location: 'account',
  permissions: 'account',
  mcp: 'account',
  skills: 'account',
  github: 'account',
  devices: 'account',
  sandboxes: 'account',
  myImages: 'account',
  providers: 'host',
  hostModels: 'host',
  server: 'host',
  sandbox: 'host',
  containerImages: 'host',
  allDevices: 'host',
  deviceStorage: 'account',
};

export const PAGE_TITLE: Record<SettingsPage, string> = {
  account: 'Account',
  defaults: 'New conversations',
  checkins: 'Approvals & progress',
  notifications: 'Notifications',
  location: 'Location',
  permissions: 'Command permissions',
  mcp: 'MCP Servers',
  skills: 'Skills',
  github: 'GitHub',
  devices: 'Your devices',
  sandboxes: 'Your sandboxes',
  myImages: 'My Images',
  providers: 'Model Providers',
  hostModels: 'Host Models',
  server: 'Server Settings',
  sandbox: 'Server sandbox',
  containerImages: 'Container Images',
  allDevices: 'Everyone’s devices',
  deviceStorage: 'Storage',
};

/**
 * A menu row: a page it opens, or a control drawn in place.
 *
 * - `appearance`, `serverAddress`, `updates`, `changelog`: this copy of the app.
 * - `connection`: a desktop connected to someone else's host, and Change host.
 * - `runModels`: whether this desktop runs models for the server it is on.
 * - `newAgentsHere`: whether a new agent on this desktop runs on it, in its
 *   Loxaic folder, with no sandbox.
 * - `detach`: a desktop leaving its host.
 * - `thisServer`: the server this desktop runs (solo or host): its port,
 *   address and Tailscale, which every user of it reaches it by.
 * - `hostSummary`: what the host allows, for someone who cannot change it.
 */
export type SettingsRow =
  | { kind: 'page'; page: SettingsPage }
  | {
      kind:
        | 'appearance'
        | 'serverAddress'
        | 'connection'
        | 'runModels'
        | 'newAgentsHere'
        | 'updates'
        | 'changelog'
        | 'detach'
        | 'thisServer'
        | 'hostSummary';
    };

export interface SettingsRowsInput {
  isAdmin: boolean;
  /** Running in the desktop app, whether or not its mode is known yet. */
  isDesktop: boolean;
  /** The desktop's instance mode; null off the desktop or while unknown. */
  desktopMode: 'solo' | 'host' | 'client' | null;
  /** This desktop can run models for the server it is connected to. */
  runModelsAvailable: boolean;
  /** Which image screens the host's policy offers (`imageScreens`). */
  images: { shared: boolean; personal: boolean };
}

const page = (p: SettingsPage): SettingsRow => ({ kind: 'page', page: p });

export function settingsRows(input: SettingsRowsInput): Record<SettingsScope, SettingsRow[]> {
  const account: SettingsRow[] = [
    page('account'),
    page('defaults'),
    page('checkins'),
    page('notifications'),
    page('location'),
    page('permissions'),
    page('mcp'),
    page('skills'),
    page('github'),
    page('devices'),
    page('sandboxes'),
    ...(input.images.personal ? [page('myImages')] : []),
  ];

  // A desktop that runs the server: how everyone reaches it. It is this
  // machine's own config, not an admin route, so whoever sits at the machine
  // gets it, admin or not, and also while the server is down and the account
  // unknown: it is how a setting that stopped the server gets repaired.
  const thisServer: SettingsRow[] =
    input.desktopMode === 'solo' || input.desktopMode === 'host' ? [{ kind: 'thisServer' }] : [];

  // Everything else here changes the server for every user of it, so only an
  // admin gets a row that can. The sandbox page stays for everyone: it is
  // where someone finds out what their agents may do, read-only.
  const host: SettingsRow[] = input.isAdmin
    ? [
        page('providers'),
        page('hostModels'),
        page('server'),
        page('sandbox'),
        ...(input.images.shared ? [page('containerImages')] : []),
        page('allDevices'),
        ...thisServer,
      ]
    : [{ kind: 'hostSummary' }, page('sandbox'), ...thisServer];

  const device: SettingsRow[] = [
    { kind: 'appearance' },
    { kind: 'serverAddress' },
    ...(input.desktopMode === 'client' ? [{ kind: 'connection' } as const] : []),
    ...(input.isDesktop ? [{ kind: 'newAgentsHere' } as const] : []),
    ...(input.runModelsAvailable ? [{ kind: 'runModels' } as const] : []),
    { kind: 'updates' },
    { kind: 'changelog' },
    // Leaving the host is a local action: offered whenever this is the
    // desktop app, even before its mode is known or with the stack broken.
    ...(input.isDesktop ? [{ kind: 'detach' } as const] : []),
  ];

  return { account, host, device };
}

/**
 * What the host is called in the menu, from the most specific name known: the
 * name this desktop hosts as, the cluster's name for the server answering, the
 * cluster's own name, then the address it is reached at. Null when none is
 * known yet; the heading then says "Host server" alone.
 */
export function hostDisplayName(input: {
  desktopHostName?: string | null;
  clusterSelfName?: string | null;
  clusterName?: string | null;
  endpoint?: string | null;
}): string | null {
  const named = [input.desktopHostName, input.clusterSelfName, input.clusterName].find((n) => n?.trim());
  if (named) return named.trim();
  if (!input.endpoint) return null;
  try {
    return new URL(input.endpoint).hostname || null;
  } catch {
    return null;
  }
}

export const SCOPE_TITLE: Record<SettingsScope, string> = {
  account: 'Your account',
  host: 'Host server',
  device: 'This device',
};

/** The chip on a page's header: whose setting this is. */
export function scopeLabel(scope: SettingsScope, hostName: string | null): string {
  return scope === 'host' && hostName ? `Host server · ${hostName}` : SCOPE_TITLE[scope];
}
