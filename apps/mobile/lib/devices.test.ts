import { describe, expect, it } from 'vitest';
import type { DeviceView } from '@loxaic/api-client';
import { ago, deviceStatus, orderDevices, sharingLine } from './devices';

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
