/**
 * What the Host Models screen offers and says, by the machine it manages
 * (#371): the host itself, for an admin, or one of the signed-in person's
 * devices, whose requests the host forwards and the device checks.
 *
 * A device refuses third-party llama.cpp builds, extra llama.cpp options and
 * the HuggingFace token from the host (apps/server/src/node/admin-allowlist.ts),
 * and its models have no context stages (v1), so none of those are offered
 * there — and a hidden control must not keep blocking or pricing a save.
 */
export type LocalModelsTargetKind = 'host' | 'device';

export interface TargetOffers {
  /** Choosing a third-party build of llama.cpp. */
  customRuntimes: boolean;
  /** Extra llama.cpp options, on the runtime and on a model. */
  extraOptions: boolean;
  /** The HuggingFace token. */
  hfToken: boolean;
  /** Context stages on a model: shown, validated, sent and priced. */
  contextStages: boolean;
}

export function targetOffers(kind: LocalModelsTargetKind): TargetOffers {
  const host = kind === 'host';
  return { customRuntimes: host, extraOptions: host, hfToken: host, contextStages: host };
}

/** What the device managed is known to be: its name, and whether its owner
 * offers it to everyone. Null until the owner's device list has loaded. */
export interface TargetDevice {
  name: string;
  shared: boolean;
}

/** The screen's title. A device's name comes from the owner's own device list,
 * never from the link that opened the screen. */
export function targetTitle(kind: LocalModelsTargetKind, device: TargetDevice | null): string {
  if (kind === 'host') return 'Host Models';
  return device ? `Models on ${device.name}` : 'Models on your device';
}

/** Whose picker an enabled model is in. */
export type PickerAudience = 'everyone' | 'owner';

export function pickerAudience(kind: LocalModelsTargetKind, device: TargetDevice | null): PickerAudience {
  if (kind === 'host') return 'everyone';
  return device?.shared === true ? 'everyone' : 'owner';
}

/** A downloaded model's line: in whose picker it is, or that it is in none. */
export function pickerStatusText(audience: PickerAudience, enabled: boolean): string {
  if (audience === 'everyone') return enabled ? 'In everyone’s picker' : 'Not offered to users';
  return enabled ? 'In your picker' : 'Not in your picker';
}

/** Why "Keep loaded" cannot be switched on for a model that is off. */
export function enableFirstNote(audience: PickerAudience): string {
  return audience === 'everyone' ? 'Enable it for everyone first.' : 'Switch it on first.';
}

/** What deleting an enabled model takes away, as part of the confirmation. */
export function deletePickerNote(audience: PickerAudience): string {
  return audience === 'everyone' ? 'everyone’s model picker' : 'your model picker';
}
