import { createContext, useContext } from 'react';
import type { SettingsEntry } from '@/lib/settingsNav';

/** What a settings page can do with the panel it is shown in. */
export interface SettingsPanelApi {
  /** Shows another page in the panel, over this one. */
  push: (entry: SettingsEntry) => void;
  back: () => void;
  close: () => void;
  /** What the host is called, for a host page's header; null if unknown. */
  hostName: string | null;
  /** The params the page on top was opened with. */
  params: Record<string, string>;
}

export const SettingsPanelContext = createContext<SettingsPanelApi | null>(null);

export function useSettingsPanel(): SettingsPanelApi {
  const ctx = useContext(SettingsPanelContext);
  if (!ctx) throw new Error('useSettingsPanel must be used inside the settings panel');
  return ctx;
}
