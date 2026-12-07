/**
 * The display name and the defaults for new conversations used to be kept on
 * each device (`loxaic-settings`), so each device had its own. They live on
 * the account now. This decides what one device's old values may still say
 * there, once: never over something the account already has.
 *
 * Pure; `hooks/useAccountDefaults.ts` runs it after the prefs load.
 */
import type { ThinkingLevel } from '@loxaic/types';

export interface LegacyDeviceSettings {
  name?: unknown;
  defaultMode?: unknown;
  defaultThinkingLevel?: unknown;
}

const LEVELS: readonly ThinkingLevel[] = ['None', 'Low', 'Medium', 'High'];

export interface LocalSettingsPush {
  /** Fields for `PATCH /v1/prefs`; empty when there is nothing to say. */
  prefs: { planAcceptMode?: 'manual' | 'auto'; defaultThinkingLevel?: ThinkingLevel };
  /** A name for `PATCH /v1/account`, or null to leave the account's alone. */
  name: string | null;
}

/**
 * What this device's old settings may still set on the account.
 *
 * - A default is pushed only where the account has none (null), and only when
 *   it differs from what an unchosen one means anyway (manual, Medium): a
 *   device that never changed anything has nothing to say.
 * - The name only while the account still has the one sign-up gave it (the
 *   email's local part), so a name chosen since, here or on another device,
 *   is never overwritten by whichever device happens to start first.
 * - An older server that does not know a field (it is absent) gets nothing.
 */
export function localSettingsToPush(input: {
  local: LegacyDeviceSettings | null;
  server: { planAcceptMode?: string | null; defaultThinkingLevel?: string | null };
  account: { name: string; email: string };
}): LocalSettingsPush {
  const { local, server, account } = input;
  const prefs: LocalSettingsPush['prefs'] = {};
  if (!local) return { prefs, name: null };

  if (server.planAcceptMode === null && local.defaultMode === 'auto') prefs.planAcceptMode = 'auto';
  if (
    server.defaultThinkingLevel === null &&
    typeof local.defaultThinkingLevel === 'string' &&
    (LEVELS as readonly string[]).includes(local.defaultThinkingLevel) &&
    local.defaultThinkingLevel !== 'Medium'
  ) {
    prefs.defaultThinkingLevel = local.defaultThinkingLevel as ThinkingLevel;
  }

  const localName = typeof local.name === 'string' ? local.name.trim() : '';
  const signUpName = account.email.split('@')[0] ?? '';
  const name = localName && localName !== account.name && account.name === signUpName ? localName : null;
  return { prefs, name };
}
