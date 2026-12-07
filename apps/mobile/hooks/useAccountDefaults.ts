import { useEffect, useSyncExternalStore } from 'react';
import { getPrefs, updatePrefs, type UserPrefs } from '@loxaic/api-client';
import {
  accountDefaultsFromDevice,
  accountDefaultsFromPrefs,
  getAccountDefaults,
  getAccountDefaultsAttempt,
  setAccountDefaults,
  subscribeAccountDefaults,
  UNKNOWN_ACCOUNT_DEFAULTS,
  type AccountDefaults,
} from '@/lib/accountDefaults';
import { legacySettingsStep, type LegacyDeviceSettings } from '@/lib/localSettingsMigration';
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
 * Loads the defaults for the signed-in account, once per sign-in, again
 * whenever the server comes back and on Try again, and moves this device's
 * old values onto the account the first time (lib/localSettingsMigration.ts).
 * Against a server too old to keep them, this device's old values stay where
 * they are and are used as they were. Mounted once, in AppShell.
 */
export function useAccountDefaultsLoader(): void {
  const { token, user } = useSession();
  const reachable = useServerReachable();
  const attempt = useSyncExternalStore(subscribeAccountDefaults, getAccountDefaultsAttempt, getAccountDefaultsAttempt);
  const userId = user?.id ?? null;

  useEffect(() => {
    if (!token || !userId) {
      setAccountDefaults(UNKNOWN_ACCOUNT_DEFAULTS);
      return;
    }
    if (!reachable) return;
    // Asked through a function, not read as a flag: the cleanup decides it,
    // after the awaits below, which narrowing cannot see. Checked after every
    // await, so a sign-out or another account signing in meanwhile is never
    // written to, or shown, this account's values.
    let live = true;
    const wanted = () => live;
    if (getAccountDefaults().source === 'failed') setAccountDefaults({ ...getAccountDefaults(), source: 'loading' });
    void (async () => {
      try {
        let prefs = await getPrefs();
        if (!wanted()) return;
        const local = readLegacy();
        const step = local ? legacySettingsStep({ local, server: prefs }) : null;
        if (local && step?.kind === 'keep') {
          // An older server: the device's own values are all there is.
          setAccountDefaults(accountDefaultsFromDevice(local));
          return;
        }
        if (step?.kind === 'move') {
          const { push } = step;
          if (Object.keys(push).length > 0) {
            prefs = await updatePrefs(push);
            if (!wanted()) return;
          }
          // Only once everything it had to say has been said: a failure keeps
          // it for the next load.
          removeItem(LEGACY_KEY);
        }
        setAccountDefaults(accountDefaultsFromPrefs(prefs));
      } catch {
        // Could not ask: say so, unless an answer is already showing.
        if (wanted() && getAccountDefaults().source !== 'account') {
          setAccountDefaults({ ...getAccountDefaults(), source: 'failed' });
        }
      }
    })();
    return () => { live = false; };
  }, [token, userId, reachable, attempt]);
}
