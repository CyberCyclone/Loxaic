import { describe, expect, it } from 'vitest';
import type { DesktopView, DeviceView } from '@loxaic/api-client';
import { ago, desktopRunModelsLine, desktopsFrom, deviceStatus, noDevicesLine, nodeStatusLine, orderDevices, otherDesktops, ownDesktopId, sharingLine } from './devices';
import type { DeviceNodeState } from './endpoint';

const NOW = Date.parse('2026-11-29T12:00:00Z');

function device(over: Partial<DeviceView> = {}): DeviceView {
  return {
    id: 'd1',
    name: 'MacBook',
    platform: 'darwin',
    slug: 'macbook',
    owner_id: 'u1',
    owner_name: 'Casey',
    mine: true,
    shared: false,
    admin_disabled: false,
    online: true,
    last_seen_at: '2026-11-29T11:00:00Z',
    model_count: 2,
    ...over,
  };
}

describe('ago', () => {
  it('rounds coarsely, and says nothing it cannot know', () => {
    expect(ago('2026-11-29T11:59:30Z', NOW)).toBe('just now');
    expect(ago('2026-11-29T11:59:00Z', NOW)).toBe('1 minute ago');
    expect(ago('2026-11-29T11:00:00Z', NOW)).toBe('1 hour ago');
    expect(ago('2026-11-26T12:00:00Z', NOW)).toBe('3 days ago');
    expect(ago(null, NOW)).toBeNull();
    expect(ago('not a date', NOW)).toBeNull();
  });
});

describe('deviceStatus', () => {
  it('counts the models of a connected device', () => {
    expect(deviceStatus(device(), NOW)).toBe('Connected · 2 models');
    expect(deviceStatus(device({ model_count: 1 }), NOW)).toBe('Connected · 1 model');
  });

  it('says when an offline one was last seen, or only that it is offline', () => {
    expect(deviceStatus(device({ online: false }), NOW)).toBe('Not connected · last seen 1 hour ago');
    expect(deviceStatus(device({ online: false, last_seen_at: null }), NOW)).toBe('Not connected');
  });

  it("puts an admin's switch above everything else", () => {
    expect(deviceStatus(device({ admin_disabled: true }), NOW)).toMatch(/Switched off by an admin/);
  });
});

describe('sharingLine', () => {
  it('says who can use the models', () => {
    expect(sharingLine(device())).toBe('Only you can use its models.');
    expect(sharingLine(device({ shared: true }))).toBe('Everyone on this server can use its models.');
    expect(sharingLine(device({ shared: true, admin_disabled: true }))).toMatch(/Nobody/);
  });
});

describe('orderDevices', () => {
  it('lists connected devices first, then by name', () => {
    const list = [
      device({ id: 'a', name: 'Zed', online: true }),
      device({ id: 'b', name: 'Alpha', online: false }),
      device({ id: 'c', name: 'Beta', online: true }),
    ];
    expect(orderDevices(list).map((d) => d.id)).toEqual(['c', 'a', 'b']);
  });
});

describe('nodeStatusLine', () => {
  const node = (over: Partial<DeviceNodeState> = {}): DeviceNodeState => ({
    state: 'online',
    reason: null,
    disabled: false,
    available: true,
    enabled: true,
    ...over,
  });

  it('says it is off before anything about its state', () => {
    expect(nodeStatusLine(node({ enabled: false, state: 'offline', reason: 'off' }))).toMatch(/^Off\./);
  });

  it("puts an admin's switch above a connection", () => {
    expect(nodeStatusLine(node({ disabled: true }))).toMatch(/Switched off by an admin/);
    expect(nodeStatusLine(node({ disabled: true, state: 'connecting' }))).toMatch(/Switched off by an admin/);
  });

  it("never lets a switch the node last heard hide that the server has since refused it", () => {
    expect(nodeStatusLine(node({ disabled: true, state: 'unauthorized' }))).toMatch(/Sign out and in again/);
    expect(nodeStatusLine(node({ disabled: true, state: 'refused', reason: 'Another copy of this device connected.' }))).toBe(
      'Another copy of this device connected.',
    );
    expect(nodeStatusLine(node({ disabled: true, state: 'offline', reason: 'not signed in' }))).toBe('Starts once you are signed in.');
  });

  it('reads each state', () => {
    expect(nodeStatusLine(node())).toBe('Connected. Its models are in your model picker.');
    expect(nodeStatusLine(node({ state: 'starting' }))).toBe('Starting…');
    expect(nodeStatusLine(node({ state: 'connecting', reason: 'exited with code 1; restarting in 2s' }))).toBe(
      'Reconnecting (exited with code 1; restarting in 2s)…',
    );
    expect(nodeStatusLine(node({ state: 'refused', reason: 'Update Loxaic on this device to share its models.' }))).toBe(
      'Update Loxaic on this device to share its models.',
    );
    expect(nodeStatusLine(node({ state: 'unauthorized' }))).toMatch(/Sign out and in again/);
    expect(nodeStatusLine(node({ state: 'offline', reason: 'not signed in' }))).toBe('Starts once you are signed in.');
  });
});

describe('your desktops (#371)', () => {
  const desktop = (over: Partial<DesktopView> = {}): DesktopView => ({ id: 'pc-1', name: 'Gaming PC', platform: 'win32', run_models: false, ...over });

  it('leaves out the desktop this is, whose switch is "This device" already', () => {
    const list = [desktop(), desktop({ id: 'pc-2', name: 'Laptop' })];
    expect(otherDesktops(list, 'pc-1').map((d) => d.id)).toEqual(['pc-2']);
    // Off the desktop there is no "this one".
    expect(otherDesktops(list, null).map((d) => d.id)).toEqual(['pc-1', 'pc-2']);
    // On a desktop that has not said which it is yet: none, not itself.
    expect(otherDesktops(list, undefined)).toEqual([]);
  });

  it('drops the list when the latest ask failed, rather than keeping old switches', () => {
    expect(desktopsFrom({ status: 'fulfilled', value: [desktop()] })).toEqual([desktop()]);
    expect(desktopsFrom({ status: 'rejected', reason: new Error('503') })).toBeNull();
  });

  it('waits for the desktop to say which it is, but lists every desktop if it cannot', () => {
    expect(ownDesktopId({ loading: true, executorId: null })).toBeUndefined();
    expect(ownDesktopId({ loading: false, executorId: 'pc-1' })).toBe('pc-1');
    // The ask failed, or this is not the desktop app: no id, so none is left out.
    expect(ownDesktopId({ loading: false, executorId: null })).toBeNull();
  });

  it('says whether each runs models', () => {
    expect(desktopRunModelsLine(desktop({ run_models: true }))).toBe('On. Its models are offered here once it has connected.');
    expect(desktopRunModelsLine(desktop())).toBe('Off. Turn it on to run models on that desktop and use them here.');
  });

  it('points an empty device list at the switch above when there is one', () => {
    expect(noDevicesLine(true)).toBe('No devices yet. Turn on “Run models on this desktop” above.');
    expect(noDevicesLine(false)).toMatch(/^No devices yet\. In the Loxaic desktop app/);
  });
});
