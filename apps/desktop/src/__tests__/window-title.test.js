import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { nameWindow } from "../window-title.js";

/** What Electron does with a page's <title>: tell the window, which takes it unless prevented. */
class FakeWindow extends EventEmitter {
  title = "Electron";
  setTitle(title) {
    this.title = title;
  }
  pageTitle(title) {
    let prevented = false;
    this.emit("page-title-updated", { preventDefault: () => { prevented = true; } }, title);
    if (!prevented) this.title = title;
  }
}

describe("nameWindow", () => {
  it("names the window after the app at once", () => {
    const win = new FakeWindow();
    nameWindow(win, "Loxaic Beta");
    expect(win.title).toBe("Loxaic Beta");
  });

  it("keeps that name when the page sets its own title, every time it does", () => {
    const win = new FakeWindow();
    nameWindow(win, "Loxaic Beta");
    win.pageTitle("Loxaic");
    win.pageTitle("Settings");
    expect(win.title).toBe("Loxaic Beta");
  });

  it("is what makes the difference: an unnamed window takes the page's", () => {
    const win = new FakeWindow();
    win.pageTitle("Loxaic");
    expect(win.title).toBe("Loxaic");
  });
});
