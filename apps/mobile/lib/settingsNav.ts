/**
 * Where the settings panel is: closed, on its menu, or on a page reached from
 * it. A page replaces the panel's content rather than leaving the panel, and
 * Back walks the stack: from a page to the one before it, from the first page
 * to the menu, and from the menu out of the panel.
 *
 * Pure, so every move is pinned by a test; `SettingsPanel` only renders it.
 */

export const SETTINGS_PAGES = [
  'account',
  'defaults',
  'checkins',
  'notifications',
  'location',
  'permissions',
  'mcp',
  'skills',
  'github',
  'devices',
  'sandboxes',
  'myImages',
  'providers',
  'hostModels',
  'server',
  'sandbox',
  'containerImages',
  'allDevices',
  'deviceStorage',
] as const;

export type SettingsPage = (typeof SETTINGS_PAGES)[number];

export function isSettingsPage(value: unknown): value is SettingsPage {
  return typeof value === 'string' && (SETTINGS_PAGES as readonly string[]).includes(value);
}

export interface SettingsEntry {
  page: SettingsPage;
  /** What a page is aimed at, e.g. Host Models for one device. */
  params?: Record<string, string>;
}

export interface SettingsNavState {
  open: boolean;
  /** Pages over the menu; empty is the menu itself. */
  stack: SettingsEntry[];
}

export type SettingsNavAction =
  | { type: 'open'; entry?: SettingsEntry }
  | { type: 'push'; entry: SettingsEntry }
  | { type: 'back' }
  | { type: 'close' };

export const SETTINGS_CLOSED: SettingsNavState = { open: false, stack: [] };

export function settingsNav(state: SettingsNavState, action: SettingsNavAction): SettingsNavState {
  switch (action.type) {
    case 'open':
      // Opening always starts from the menu, or from the one page asked for
      // with the menu under it: whatever was open before is not resumed, so a
      // banner's "Fix" never lands on a page someone left an hour ago.
      return { open: true, stack: action.entry ? [action.entry] : [] };
    case 'push':
      return state.open ? { open: true, stack: [...state.stack, action.entry] } : state;
    case 'back':
      if (!state.open) return state;
      return state.stack.length > 0 ? { open: true, stack: state.stack.slice(0, -1) } : SETTINGS_CLOSED;
    case 'close':
      return SETTINGS_CLOSED;
  }
}

/** The page on top, or null on the menu or when closed. */
export function currentEntry(state: SettingsNavState): SettingsEntry | null {
  return state.open ? (state.stack.at(-1) ?? null) : null;
}
