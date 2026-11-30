import { DEFAULT_PROVIDER_ID } from '@loxaic/types';
import type { ModelInfo } from '@loxaic/api-client';

/**
 * Which machine a model runs on, as the picker and the composer say it (#371).
 *
 * A model is on the host (the built-in llama.cpp router), on a device — this
 * one, another of yours, or someone else's shared one — or with an added
 * provider, which is named by its admin's label. `thisInstanceId` is the
 * desktop app's own `instanceId`, or null off the desktop; the server gives a
 * device model's `device_instance_id` only to its owner, so a match means
 * "the machine you are using".
 */
export type MachineKind = 'host' | 'thisDevice' | 'yourDevice' | 'sharedDevice' | 'provider';

export interface Machine {
  kind: MachineKind;
  /** The picker's group header. */
  header: string;
  /** A few words for a row or the composer: "this device", "Casey's MacBook". */
  short: string;
}

export function machineOf(m: ModelInfo, thisInstanceId: string | null): Machine {
  if (m.provider_id === DEFAULT_PROVIDER_ID) {
    const name = m.host_name ?? null;
    return { kind: 'host', header: name ? `${name} (host)` : 'This server', short: name ?? 'the host' };
  }
  if (m.location === 'device') {
    const name = m.host_name ?? m.provider_name;
    if (m.device_instance_id !== undefined) {
      if (thisInstanceId !== null && m.device_instance_id === thisInstanceId) {
        return { kind: 'thisDevice', header: `${name} (this device)`, short: 'this device' };
      }
      return { kind: 'yourDevice', header: `${name} (your device)`, short: name };
    }
    const owner = m.device_owner_name ?? 'Someone';
    const label = `${owner}’s ${name}`;
    return { kind: 'sharedDevice', header: label, short: label };
  }
  return { kind: 'provider', header: m.provider_name, short: m.provider_name };
}

/** Whether there is any model on a device in the list: only then does the
 * host need naming in the composer, where it otherwise goes without saying. */
export function hasDeviceModels(models: ModelInfo[]): boolean {
  return models.some((m) => m.location === 'device');
}

/** The composer's model chip: the model's name, and where it runs whenever
 * more than one machine could be meant. */
export function chipLabel(m: ModelInfo | undefined, fallback: string, models: ModelInfo[], thisInstanceId: string | null): string {
  if (!m) return fallback;
  const machine = machineOf(m, thisInstanceId);
  if (machine.kind === 'provider') return m.display_name;
  if (machine.kind === 'host' && !hasDeviceModels(models)) return m.display_name;
  return `${m.display_name} · ${machine.short}`;
}

/** What a picker row says about where its model runs. */
export function rowWhere(m: ModelInfo, thisInstanceId: string | null): string {
  if (m.location === 'remote') return m.price > 0 ? `$${m.price.toFixed(2)}/1M` : '';
  if (m.offline) return `${machineOf(m, thisInstanceId).short} · not connected`;
  return machineOf(m, thisInstanceId).kind === 'host' ? (m.host_name ?? 'on the host') : machineOf(m, thisInstanceId).short;
}
