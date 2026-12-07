/**
 * This account's defaults for new conversations, as the server last said:
 * what accepting a plan runs it in, and the thinking level a chat with none
 * of its own starts at. One copy for the whole app, so the agent screen, the
 * composer and the settings panel (whose pages render through a portal, out of
 * reach of a context in the shell) all read the same thing.
 */
import { DEFAULT_THINKING_LEVEL, isThinkingLevel, type ThinkingLevel } from '@loxaic/types';
import type { UserPrefs } from '@loxaic/api-client';
import type { LegacyDeviceSettings } from './localSettingsMigration';

/**
 * Where the values came from:
 * - `account`: the server keeps them for the account.
 * - `device`: a server too old to keep them; this device's own old choices
 *   (or the unchosen ones) are used, and stay on the device until it can.
 * - `loading`: not asked yet, or the answer is on its way.
 * - `failed`: the server could not be asked. Never shown as "none".
 */
export type AccountDefaultsSource = 'account' | 'device' | 'loading' | 'failed';

export interface AccountDefaults {
  planAcceptMode: 'manual' | 'auto';
  defaultThinkingLevel: ThinkingLevel;
  source: AccountDefaultsSource;
}

export const UNKNOWN_ACCOUNT_DEFAULTS: AccountDefaults = {
  planAcceptMode: 'manual',
  defaultThinkingLevel: DEFAULT_THINKING_LEVEL,
  source: 'loading',
};

/** The defaults a prefs answer means: unchosen (null) is manual and Medium. */
export function accountDefaultsFromPrefs(prefs: Pick<UserPrefs, 'planAcceptMode' | 'defaultThinkingLevel'>): AccountDefaults {
  return {
    planAcceptMode: prefs.planAcceptMode ?? 'manual',
    defaultThinkingLevel: prefs.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL,
    source: prefs.planAcceptMode !== undefined && prefs.defaultThinkingLevel !== undefined ? 'account' : 'device',
  };
}

/** What this device chose before the defaults moved to the account, for a
 * server too old to keep them there. */
export function accountDefaultsFromDevice(local: LegacyDeviceSettings): AccountDefaults {
  return {
    planAcceptMode: local.defaultMode === 'auto' ? 'auto' : 'manual',
    defaultThinkingLevel: isThinkingLevel(local.defaultThinkingLevel) ? local.defaultThinkingLevel : DEFAULT_THINKING_LEVEL,
    source: 'device',
  };
}

let current: AccountDefaults = UNKNOWN_ACCOUNT_DEFAULTS;
let attempt = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

export function getAccountDefaults(): AccountDefaults {
  return current;
}

export function setAccountDefaults(next: AccountDefaults): void {
  current = next;
  notify();
}

export function subscribeAccountDefaults(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Bumped by Try again; the loader asks the server again on each change. */
export function getAccountDefaultsAttempt(): number {
  return attempt;
}

export function retryAccountDefaults(): void {
  attempt += 1;
  notify();
}
