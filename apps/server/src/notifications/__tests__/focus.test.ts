/**
 * Which device a notification is withheld from, and why a device with no socket
 * is always woken.
 *
 * The load-bearing rule is the last one in each group: a device that went away
 * must not stay suppressed, or a phone that was shut while a run finished is
 * exactly the phone that never hears about it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  __focusedCountForTest,
  clearDeviceFocus,
  clearPersonFocus,
  deviceFocus,
  isDeviceFocused,
  setDeviceFocus,
} from "../focus.ts";

const CONV = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  // The registry is process-wide, and vitest runs files in one process.
  clearPersonFocus("user-1");
  clearPersonFocus("user-2");
});

describe("setDeviceFocus / deviceFocus", () => {
  it("remembers what a device is looking at", () => {
    setDeviceFocus("user-1", "phone", CONV);
    expect(deviceFocus("user-1", "phone")).toBe(CONV);
  });

  it("follows it as the device moves between threads", () => {
    setDeviceFocus("user-1", "phone", CONV);
    setDeviceFocus("user-1", "phone", OTHER);
    expect(deviceFocus("user-1", "phone")).toBe(OTHER);
  });

  it("forgets it when the device opens no thread", () => {
    setDeviceFocus("user-1", "phone", CONV);
    setDeviceFocus("user-1", "phone", null);
    expect(deviceFocus("user-1", "phone")).toBeNull();
  });

  it("is null for a device that never said", () => {
    expect(deviceFocus("user-1", "never-seen")).toBeNull();
  });

  it("keeps two devices apart", () => {
    setDeviceFocus("user-1", "phone", CONV);
    setDeviceFocus("user-1", "laptop", OTHER);
    expect(deviceFocus("user-1", "phone")).toBe(CONV);
    expect(deviceFocus("user-1", "laptop")).toBe(OTHER);
  });

  it("keeps two people apart", () => {
    setDeviceFocus("user-1", "phone", CONV);
    setDeviceFocus("user-2", "phone", OTHER);
    expect(deviceFocus("user-2", "phone")).toBe(OTHER);
  });
});

describe("clearDeviceFocus", () => {
  it("forgets a device whose socket closed", () => {
    setDeviceFocus("user-1", "phone", CONV);
    clearDeviceFocus("user-1", "phone");
    expect(deviceFocus("user-1", "phone")).toBeNull();
  });

  it("leaves that person's other devices alone", () => {
    setDeviceFocus("user-1", "phone", CONV);
    setDeviceFocus("user-1", "laptop", CONV);
    clearDeviceFocus("user-1", "phone");
    expect(deviceFocus("user-1", "laptop")).toBe(CONV);
  });

  it("is a no-op for a device that never said anything", () => {
    clearDeviceFocus("user-1", "ghost");
    expect(deviceFocus("user-1", "ghost")).toBeNull();
  });
});

describe("clearPersonFocus", () => {
  it("drops every device of one person and nobody else's", () => {
    setDeviceFocus("user-1", "phone", CONV);
    setDeviceFocus("user-1", "laptop", CONV);
    setDeviceFocus("user-2", "phone", CONV);
    clearPersonFocus("user-1");
    expect(deviceFocus("user-1", "phone")).toBeNull();
    expect(deviceFocus("user-2", "phone")).toBe(CONV);
  });
});

describe("isDeviceFocused", () => {
  it("suppresses a device looking at that conversation", () => {
    setDeviceFocus("user-1", "phone", CONV);
    expect(isDeviceFocused("user-1", "phone", CONV)).toBe(true);
  });

  it("does not suppress a device on another thread", () => {
    setDeviceFocus("user-1", "phone", OTHER);
    expect(isDeviceFocused("user-1", "phone", CONV)).toBe(false);
  });

  it("does not suppress a device with no id — it must be woken rather than stay quiet forever", () => {
    // An install that never told the server its id cannot be named, so the only
    // safe answer is to notify it.
    setDeviceFocus("user-1", "", CONV);
    expect(isDeviceFocused("user-1", "", CONV)).toBe(false);
  });

  it("does not suppress a device that is not looking", () => {
    expect(isDeviceFocused("user-1", "ghost", CONV)).toBe(false);
  });
});

describe("the registry holds nothing after a sign-out", () => {
  it("leaves no entry behind", () => {
    setDeviceFocus("user-1", "phone", CONV);
    clearPersonFocus("user-1");
    expect(__focusedCountForTest()).toBe(0);
  });
});
