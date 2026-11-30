import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@loxaic/api-client';
import { chipLabel, hasDeviceModels, machineOf, rowWhere } from './modelMachine';

function model(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: 'qwen:Q4',
    display_name: 'Qwen3 8B',
    quant: 'Q4_K_M',
    format: 'gguf',
    context_tokens: 32768,
    max_context_tokens: 32768,
    loaded_context_tokens: null,
    context_source: 'max',
    location: 'server',
    host_id: 'h',
    host_name: 'Pheonix',
    price: 0,
    loaded: false,
    provider_id: 'default',
    provider_name: 'Built-in',
    upstream_id: 'qwen:Q4',
    ...over,
  };
}

const onDevice = (over: Partial<ModelInfo> = {}) =>
  model({
    id: 'macbook::qwen:Q4',
    location: 'device',
    provider_id: 'device:d1',
    provider_name: 'MacBook',
    host_id: 'd1',
    host_name: 'MacBook',
    device_id: 'd1',
    ...over,
  });

describe('machineOf', () => {
  it('names the host by its registered name, or says "this server" without one', () => {
    expect(machineOf(model(), null)).toEqual({ kind: 'host', header: 'Pheonix (host)', short: 'Pheonix' });
    expect(machineOf(model({ host_name: null }), null).header).toBe('This server');
  });

  it('says "this device" only on the machine itself', () => {
    const mine = onDevice({ device_instance_id: 'inst-1' });
    expect(machineOf(mine, 'inst-1')).toEqual({ kind: 'thisDevice', header: 'MacBook (this device)', short: 'this device' });
    expect(machineOf(mine, 'inst-2')).toEqual({ kind: 'yourDevice', header: 'MacBook (your device)', short: 'MacBook' });
    expect(machineOf(mine, null).kind).toBe('yourDevice');
  });

  it("names whose a shared device is", () => {
    const theirs = onDevice({ device_owner_name: 'Casey' });
    expect(machineOf(theirs, 'inst-1')).toEqual({ kind: 'sharedDevice', header: 'Casey’s MacBook', short: 'Casey’s MacBook' });
  });

  it("groups a provider's models under its admin's label", () => {
    const m = model({ location: 'remote', provider_id: 'p1', provider_name: 'OpenRouter' });
    expect(machineOf(m, null)).toEqual({ kind: 'provider', header: 'OpenRouter', short: 'OpenRouter' });
  });
});

describe('chipLabel', () => {
  it('names the machine only once a device could be meant', () => {
    const host = model();
    expect(chipLabel(host, 'Select model', [host], null)).toBe('Qwen3 8B');
    const device = onDevice({ device_instance_id: 'inst-1' });
    expect(chipLabel(host, 'Select model', [host, device], null)).toBe('Qwen3 8B · Pheonix');
    expect(chipLabel(device, 'Select model', [host, device], 'inst-1')).toBe('Qwen3 8B · this device');
    expect(chipLabel(undefined, 'Select model', [host], null)).toBe('Select model');
  });

  it('never names a machine for a provider model', () => {
    const remote = model({ location: 'remote', provider_id: 'p1', provider_name: 'OpenRouter' });
    expect(chipLabel(remote, 'x', [remote, onDevice()], null)).toBe('Qwen3 8B');
  });
});

describe('rowWhere', () => {
  it('says where each kind of model runs', () => {
    expect(rowWhere(model(), null)).toBe('Pheonix');
    expect(rowWhere(model({ host_name: null }), null)).toBe('on the host');
    expect(rowWhere(onDevice({ device_instance_id: 'i' }), 'i')).toBe('this device');
    expect(rowWhere(onDevice({ offline: true, device_owner_name: 'Casey' }), null)).toBe('Casey’s MacBook · not connected');
    expect(rowWhere(model({ location: 'remote', price: 1.5 }), null)).toBe('$1.50/1M');
    expect(rowWhere(model({ location: 'remote', price: 0 }), null)).toBe('');
  });
});

describe('hasDeviceModels', () => {
  it('is true only with a device model in the list', () => {
    expect(hasDeviceModels([model()])).toBe(false);
    expect(hasDeviceModels([model(), onDevice()])).toBe(true);
  });
});
