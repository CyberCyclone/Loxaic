/**
 * The defaults for new conversations used to be kept on each device
 * (`loxaic-settings`), so each device had its own. They live on the account
 * now. This decides what one device's old values may still say there, once:
 * never over something the account already has.
 *
 * The old per-device display name is not moved: the key belongs to the
 * device, not to an account, and a name is what everyone on the server sees,
 * so it would land on whichever account signed in there first.
 *
 * Pure; `hooks/useAccountDefaults.ts` runs it after the prefs load.
 */
import { isThinkingLevel, type ThinkingLevel } from '@loxaic/types';

export interface LegacyDeviceSettings {
  name?: unknown;
  defaultMode?: unknown;
  defaultThinkingLevel?: unknown;
}

/** Fields for `PATCH /v1/prefs`; empty when there is nothing to say. */
export interface LocalSettingsPush {
  planAcceptMode?: 'manual' | 'auto';
  defaultThinkingLevel?: ThinkingLevel;
}

/**
 * What this device's old settings may still set on the account.
 *
 * - A default is pushed only where the account has none (null), and only when
 *   it differs from what an unchosen one means anyway (manual, Medium): a
 *   device that never changed anything has nothing to say.
 * - An older server that does not know a field (it is absent) gets nothing;
 *   the caller keeps the device's values for it instead.
 */
export function localSettingsToPush(input: {
  local: LegacyDeviceSettings | null;
  server: { planAcceptMode?: string | null; defaultThinkingLevel?: string | null };
}): LocalSettingsPush {
  const { local, server } = input;
  const prefs: LocalSettingsPush = {};
  if (!local) return prefs;

  if (server.planAcceptMode === null && local.defaultMode === 'auto') prefs.planAcceptMode = 'auto';
  if (
    server.defaultThinkingLevel === null &&
    isThinkingLevel(local.defaultThinkingLevel) &&
    local.defaultThinkingLevel !== 'Medium'
  ) {
    prefs.defaultThinkingLevel = local.defaultThinkingLevel;
  }
  return prefs;
}

/**
 * What to do with this device's old settings once the prefs have loaded:
 * - `keep`: the server is too old to keep the defaults on the account
 *   (it did not report the fields). Leave them on the device and use them,
 *   so an upgrade of the server can still move them later.
 * - `move`: push what the account lacks (possibly nothing), then forget the
 *   device's copy.
 */
export function legacySettingsStep(input: {
  local: LegacyDeviceSettings;
  server: { planAcceptMode?: string | null; defaultThinkingLevel?: string | null };
}): { kind: 'keep' } | { kind: 'move'; push: LocalSettingsPush } {
  const { server } = input;
  if (server.planAcceptMode === undefined || server.defaultThinkingLevel === undefined) return { kind: 'keep' };
  return { kind: 'move', push: localSettingsToPush(input) };
}
