import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// The theme chosen in Settings, kept where the main process can read it: the
// launch splash opens before the page, and the page's own storage, exist.
// Nothing stored means the system's.
const THEMES = ["light", "dark", "system"];

const themePath = (dataDir) => path.join(dataDir, "theme.json");

export function loadTheme(dataDir) {
  try {
    const { theme } = JSON.parse(readFileSync(themePath(dataDir), "utf8"));
    return THEMES.includes(theme) ? theme : "system";
  } catch {
    return "system";
  }
}

/** Applies `theme` to `nativeTheme`, then keeps it for the next launch. Applied
 * whether or not it can be kept: the page asks Chromium for the system's theme,
 * which answers with `themeSource`, so a failed write that left the old one in
 * force would pin "system" to it. The page reports its theme on every launch,
 * so an unchanged one writes nothing. */
export function chooseTheme(nativeTheme, dataDir, theme) {
  if (!THEMES.includes(theme)) return;
  nativeTheme.themeSource = theme;
  if (theme === loadTheme(dataDir)) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(themePath(dataDir), JSON.stringify({ theme }) + "\n");
  } catch (err) {
    console.error(`[loxaic] could not keep the theme for the next launch: ${err instanceof Error ? err.message : String(err)}`);
  }
}
