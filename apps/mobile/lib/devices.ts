import type { DesktopView, DeviceView } from '@loxaic/api-client';
import type { DeviceNodeState } from './endpoint';

/**
 * Devices as model providers (#371): what the Devices screen says about each
 * of a person's desktops that run models, and about everyone's for an admin.
 * Pure, so every sentence is pinned by a test.
 */

/** "3 minutes ago", coarse on purpose: last-seen is a hint, not a log. */
export function ago(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${String(m)} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${String(h)} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  return `${String(d)} days ago`;
}

function models(n: number): string {
  return n === 1 ? '1 model' : `${String(n)} models`;
}

/** One line under a device's name. */
export function deviceStatus(d: DeviceView, now: number): string {
  if (d.admin_disabled) return 'Switched off by an admin. Its models are not offered to anyone.';
  if (d.online) return `Connected · ${models(d.model_count)}`;
  const seen = ago(d.last_seen_at, now);
  return seen ? `Not connected · last seen ${seen}` : 'Not connected';
}

/** Who can use its models, as its owner reads it. */
export function sharingLine(d: DeviceView): string {
  if (d.admin_disabled) return 'Nobody can use its models until an admin turns it back on.';
  return d.shared ? 'Everyone on this server can use its models.' : 'Only you can use its models.';
}

/** Connected first, then by name: the ones that can do something on top. */
export function orderDevices(list: DeviceView[]): DeviceView[] {
  return [...list].sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** What the confirmation says before a device's models are offered to everyone. */
export const SHARE_WARNING =
  'Everyone signed in to this server will be able to pick this device’s models. Their prompts, and whatever they attach, will be processed on this machine while it is connected. You can stop sharing at any time.';

/** What the desktop says about its own node, under "Run models on this device". */
export function nodeStatusLine(n: DeviceNodeState): string {
  if (!n.enabled) return 'Off. Only the server’s models, and other devices’ shared ones, are offered here.';
  // Only while it is connected, or getting there: `disabled` is what the node
  // last heard, and must not hide that the server has since refused it.
  if (n.disabled && (n.state === 'online' || n.state === 'connecting')) {
    return 'Switched off by an admin on this server. Its models are not offered to anyone.';
  }
  switch (n.state) {
    case 'starting':
      return 'Starting…';
    case 'online':
      return 'Connected. Its models are in your model picker.';
    case 'connecting':
      return n.reason ? `Reconnecting (${n.reason})…` : 'Reconnecting…';
    case 'unauthorized':
      return 'The server did not accept this session. Sign out and in again.';
    case 'refused':
      return n.reason ?? 'The server refused this device.';
    case 'unavailable':
      return 'This build of Loxaic cannot run models on this device.';
    default:
      return n.reason === 'not signed in' ? 'Starts once you are signed in.' : 'Not running.';
  }
}

/**
 * Your other desktops that can take "Run models" from here (#371). This one
 * is left out: "This device" above is already its switch. `ownExecutorId` is
 * null off the desktop, and undefined on one that has not said its id yet,
 * which shows none rather than briefly listing itself.
 */
export function otherDesktops(list: DesktopView[], ownExecutorId: string | null | undefined): DesktopView[] {
  if (ownExecutorId === undefined) return [];
  return list.filter((d) => d.id !== ownExecutorId);
}

/** Your desktops from the latest ask: null when it failed, which hides the
 * section rather than keeping switches for desktops that may have gone. */
export function desktopsFrom(read: PromiseSettledResult<DesktopView[]>): DesktopView[] | null {
  return read.status === 'fulfilled' ? read.value : null;
}

/**
 * This desktop's executor id for `otherDesktops`: undefined only while the
 * main process has not answered yet. One that could not say (an IPC error, an
 * older preload) counts as no id, so every desktop is listed rather than
 * none for the whole session.
 */
export function ownDesktopId(executor: { loading: boolean; executorId: string | null }): string | null | undefined {
  return executor.loading ? undefined : executor.executorId;
}

/** The line under one of your desktops' "Run models on this desktop". */
export function desktopRunModelsLine(d: DesktopView): string {
  return d.run_models
    ? 'On. Its models are offered here once it has connected.'
    : 'Off. Turn it on to run models on that desktop and use them here.';
}

/** What "Your devices" says when it has none. */
export function noDevicesLine(hasDesktops: boolean): string {
  return hasDesktops
    ? 'No devices yet. Turn on “Run models on this desktop” above.'
    : 'No devices yet. In the Loxaic desktop app, connected to this server, open Settings › Devices and turn on “Run models on this device”.';
}
