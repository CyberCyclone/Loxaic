/**
 * This account's defaults for new conversations, as the server last said:
 * what accepting a plan runs it in, and the thinking level a chat with none
 * of its own starts at. One copy for the whole app, so the agent screen, the
 * composer and the settings panel (whose pages render through a portal, out of
 * reach of a context in the shell) all read the same thing.
 */
import { DEFAULT_THINKING_LEVEL, type ThinkingLevel } from '@loxaic/types';
import type { UserPrefs } from '@loxaic/api-client';

export interface AccountDefaults {
  planAcceptMode: 'manual' | 'auto';
  defaultThinkingLevel: ThinkingLevel;
  /** The server keeps these (it reported the fields). False before the first
   * answer and against an older server; the settings page then hides them. */
  known: boolean;
}

export const UNKNOWN_ACCOUNT_DEFAULTS: AccountDefaults = {
  planAcceptMode: 'manual',
  defaultThinkingLevel: DEFAULT_THINKING_LEVEL,
  known: false,
};

/** The defaults a prefs answer means: unchosen (null) is manual and Medium. */
export function accountDefaultsFromPrefs(prefs: Pick<UserPrefs, 'planAcceptMode' | 'defaultThinkingLevel'>): AccountDefaults {
  return {
    planAcceptMode: prefs.planAcceptMode ?? 'manual',
    defaultThinkingLevel: prefs.defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL,
    known: prefs.planAcceptMode !== undefined && prefs.defaultThinkingLevel !== undefined,
  };
}

let current: AccountDefaults = UNKNOWN_ACCOUNT_DEFAULTS;
const listeners = new Set<() => void>();

export function getAccountDefaults(): AccountDefaults {
  return current;
}

export function setAccountDefaults(next: AccountDefaults): void {
  current = next;
  for (const l of listeners) l();
}

export function subscribeAccountDefaults(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
