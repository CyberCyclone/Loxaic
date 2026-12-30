// The window a packaged app shows while it starts: the Loxaic mark on white,
// or on the dark background in dark, the same splash the iOS and Android apps
// show. Starting the embedded stack (Postgres, migrations, the server) takes
// seconds, and until it answers the real window cannot open — it needs the
// server's address when it is created — so without this the app showed nothing
// at all.
//
// Colours and the mark come from the Loxaic design system (`primary`,
// `foreground-muted` and `background`; assets/Logos/loxaic-mark.svg), the same
// values as apps/mobile/global.css and lib/designTokens.ts.

const SPLASH = {
  light: { background: "#ffffff", mark: "#47740e", caption: "#656d75" },
  dark: { background: "#13161a", mark: "#a3e635", caption: "#8d9399" },
};
const MARK_PATH =
  "M36 59 52 45 36 31 36 39 24 39 24 25.25 18 29.54 12 25.25 12 51 36 51zM24 17.25 18 21.54 12 17.25 12 22.18 18 26.46 24 22.18zM18 11 12 5 12 14.18 18 18.46 24 14.18 24 5z";

export const splashBackground = (dark) => SPLASH[dark ? "dark" : "light"].background;

/** Behind the app's own window before its page draws: the page's `background`,
 * so the first screen does not arrive as a flash. */
export const windowBackground = (dark) => (dark ? "#13161a" : "#f9fafc");

/** The splash page as a data: URL — no file to ship, nothing to fetch. */
export function launchSplashPageUrl(dark) {
  const { background, mark, caption } = SPLASH[dark ? "dark" : "light"];
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Loxaic</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;background:${background};-webkit-user-select:none;-webkit-app-region:drag}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
font:500 13px/18px system-ui,-apple-system,"Segoe UI",sans-serif;color:${caption}}
svg{width:88px;height:88px}
</style></head><body data-testid="launchSplash">
<svg viewBox="0 0 64 64" role="img" aria-label="Loxaic"><path fill="${mark}" d="${MARK_PATH}"/></svg>
<div>Starting Loxaic…</div>
</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
