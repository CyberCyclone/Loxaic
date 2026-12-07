import { useEffect, useSyncExternalStore } from 'react';
import { getPrefs, updatePrefs, type UserPrefs } from '@loxaic/api-client';
import {
  accountDefaultsFromPrefs,
  getAccountDefaults,
  setAccountDefaults,
  subscribeAccountDefaults,
  UNKNOWN_ACCOUNT_DEFAULTS,
  type AccountDefaults,
} from '@/lib/accountDefaults';
import { localSettingsToPush, type LegacyDeviceSettings } from '@/lib/localSettingsMigration';
import { useServerReachable } from '@/lib/connection';
import { useSession } from '@/lib/session';
import { getItem, removeItem } from '@/lib/storage';

/** This account's defaults for new conversations (lib/accountDefaults.ts). */
export function useAccountDefaults(): AccountDefaults {
  return useSyncExternalStore(subscribeAccountDefaults, getAccountDefaults, getAccountDefaults);
}

/** Saves defaults to the account and shows what the server stored. */
export async function saveAccountDefaults(
  patch: Pick<UserPrefs, 'planAcceptMode' | 'defaultThinkingLevel'>,
): Promise<void> {
  setAccountDefaults(accountDefaultsFromPrefs(await updatePrefs(patch)));
}

/** Where a device kept these before they moved to the account. */
const LEGACY_KEY = 'loxaic-settings';

function readLegacy(): LegacyDeviceSettings | null {
  const raw = getItem(LEGACY_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Loads the defaults for the signed-in account, once per sign-in and again
 * whenever the server comes back, and moves this device's old values onto the
 * account the first time (lib/localSettingsMigration.ts). Mounted once, in
 * AppShell.
 */
export function useAccountDefaultsLoader(): void {
  const { token, user, renameAccount } = useSession();
  const reachable = useServerReachable();
  const userId = user?.id ?? null;

  useEffect(() => {
    if (!token || !userId) {
      setAccountDefaults(UNKNOWN_ACCOUNT_DEFAULTS);
      return;
    }
    if (!reachable) return;
    // Asked through a function, not read as a flag: the cleanup decides it,
    // after the awaits below, which narrowing cannot see.
    let live = true;
    const wanted = () => live;
    void (async () => {
      try {
        let prefs = await getPrefs();
        if (!wanted()) return;
        const local = readLegacy();
        if (local && user) {
          const push = localSettingsToPush({ local, server: prefs, account: { name: user.name, email: user.email } });
          if (Object.keys(push.prefs).length > 0) prefs = await updatePrefs(push.prefs);
          if (push.name) await renameAccount(push.name);
          // Only once everything it had to say has been said: a failure keeps
          // it for the next load.
          removeItem(LEGACY_KEY);
        }
        if (wanted()) setAccountDefaults(accountDefaultsFromPrefs(prefs));
      } catch {
        // Unreachable or refused: keep what is shown; the next load retries.
      }
    })();
    return () => { live = false; };
    // `user` is read for its name and email at the moment of the move; the
    // load itself is per account, keyed by its id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, userId, reachable, renameAccount]);
}
