// The name a window shows in the taskbar, the Alt-Tab and Mission Control
// lists, and Windows' title bar: the app's own, "Loxaic" or "Loxaic Beta".
//
// Electron takes a window's title from its page's <title> once one loads, and
// the web build's is "Loxaic" in every build. Left alone, Loxaic Beta was
// called "Loxaic" everywhere a window is named, so it could not be told apart
// from the app it is installed beside.

/** Names `win` `title`, and keeps that name whatever its page's <title> says. */
export function nameWindow(win, title) {
  win.setTitle(title);
  win.on("page-title-updated", (event) => {
    event.preventDefault();
  });
}
