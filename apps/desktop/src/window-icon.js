// The icon a window carries itself. Linux shows it in the taskbar whenever no
// launcher entry is matched to the window (an AppImage run without desktop
// integration, or a WM_CLASS that differs from the entry's StartupWMClass),
// and otherwise falls back to a generic icon. macOS and Windows take the
// bundle's icon. The file is build/icon.png, shipped by builder-variants.cjs.
import path from "node:path";

/** BrowserWindow options: `{ icon }` for a packaged Linux app, else nothing. */
export function windowIconOptions({ platform, isPackaged, resourcesPath }) {
  if (platform !== "linux" || !isPackaged || !resourcesPath) return {};
  return { icon: path.join(resourcesPath, "icon.png") };
}
