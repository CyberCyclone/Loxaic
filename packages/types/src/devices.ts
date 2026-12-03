/**
 * Devices as model providers (#371): a desktop connected to a host as a client
 * that runs llama.cpp models of its own and offers them to the host. Its models
 * are always its owner's to use; `shared` offers them to everyone on the host,
 * and an admin can switch a device off (`admin_disabled`).
 *
 * A device's models are referenced like an added provider's, `slug::<id>`,
 * with the device's own immutable slug — one opaque string, as every other
 * model reference is (see `MODEL_REF_SEPARATOR`).
 */

/** The prefix of a device's provider id (`ModelInfo.provider_id`). */
export const DEVICE_PROVIDER_PREFIX = "device:";

export function deviceProviderId(deviceId: string): string {
  return `${DEVICE_PROVIDER_PREFIX}${deviceId}`;
}

/** The device id inside a provider id, or null for any other provider. */
export function deviceIdOfProvider(providerId: string): string | null {
  return providerId.startsWith(DEVICE_PROVIDER_PREFIX) ? providerId.slice(DEVICE_PROVIDER_PREFIX.length) : null;
}

/** One device as `GET /v1/devices` (its owner) and `GET /v1/admin/devices`
 * (an admin) list it. */
export interface DeviceView {
  id: string;
  /** What the machine calls itself; the label beside its models. */
  name: string;
  platform: string;
  slug: string;
  owner_id: string;
  owner_name: string;
  /** Whether the reader owns it. */
  mine: boolean;
  shared: boolean;
  admin_disabled: boolean;
  online: boolean;
  last_seen_at: string | null;
  /** How many models it offers (the last list it sent, while offline). */
  model_count: number;
  /** The desktop's `instanceId`; only ever sent to the owner. */
  instance_id?: string;
}

/**
 * One of the reader's desktops that is signed in to this server right now and
 * could run models for it, as `GET /v1/devices/desktops` lists it: its "Run
 * models on this device" switch, which its owner can set from any of their
 * devices. Only ever listed to its owner.
 */
export interface DesktopView {
  /** The desktop's `instanceId`; a device row's `instance_id` once it has run models. */
  id: string;
  name: string;
  platform: string;
  run_models: boolean;
}
