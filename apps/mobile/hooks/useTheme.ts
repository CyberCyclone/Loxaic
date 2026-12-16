import { useCallback, useSyncExternalStore } from 'react';
import {
  setThemePreference,
  subscribeThemePreference,
  themePreference,
  type ThemePreference,
} from '@/lib/themePreference';

export type { ThemePreference };

/**
 * The stored theme preference. Feed the value into GluestackUIProvider's
 * `mode` prop — it applies it via Uniwind.setTheme (and the html class on web).
 * The store and its post-hydration adoption live in lib/themePreference.ts.
 */
export function useThemePreference(): [ThemePreference, (p: ThemePreference) => void] {
  const pref = useSyncExternalStore(subscribeThemePreference, themePreference, themePreference);
  const setPref = useCallback((p: ThemePreference) => {
    setThemePreference(p);
  }, []);
  return [pref, setPref];
}
