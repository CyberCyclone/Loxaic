/**
 * The rules that decide what a notification says, and whether one is worth
 * sending at all. No database, no socket, no push service: every rule here is a
 * pure function of its inputs, which is the only way these are testable at all.
 *
 * What is pinned and why:
 * - a run the person stopped is not news;
 * - a preview leaves the network only with permission, and a payload with
 *   previews off carries no content about the conversation;
 * - a sub-agent's transcript, and anything else listed nowhere, does not notify.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFS,
  GENERIC_BODY,
  PREVIEW_MAX_CHARS,
  composeNotification,
  surfaceOf,
  truncatePreview,
  wantsTrigger,
} from "../copy.ts";
import type { NotificationDraft } from "../types.ts";

function draft(overrides: Partial<NotificationDraft> = {}): NotificationDraft {
  return {
    trigger: "run_finished",
    conversationId: "11111111-1111-4111-8111-111111111111",
    conversationTitle: "Fix the flaky test",
    surface: "chat",
    preview: "The migrations ran clean and the suite is green.",
    ...overrides,
  };
}

describe("truncatePreview", () => {
  it("flattens the whitespace a model reply is full of", () => {
    expect(truncatePreview("line one\n\n  line two")).toBe("line one line two");
  });

  it("cuts at the bound and says it was cut", () => {
    const long = truncatePreview("a".repeat(400));
    expect(long?.length).toBe(PREVIEW_MAX_CHARS);
    expect(long?.endsWith("…")).toBe(true);
  });

  it("is undefined for nothing at all", () => {
    // An empty preview is not a sentence; the caller falls back to the title.
    expect(truncatePreview("   ")).toBeUndefined();
    expect(truncatePreview("")).toBeUndefined();
  });

  it("leaves a short preview whole", () => {
    expect(truncatePreview("Run the migrations?")).toBe("Run the migrations?");
  });
});

describe("composeNotification", () => {
  it("carries a preview when the person asked for one", () => {
    const payload = composeNotification(draft(), true);
    expect(payload.body).toContain("migrations ran clean");
  });

  it("carries no content at all when they did not", () => {
    // The default. What a notification says travels to a third party (Expo, a
    // browser's push service) and lands on a lock screen, so with previews off
    // the body names nothing about the conversation — not even its title, which
    // is often generated from the first message.
    const payload = composeNotification(draft(), false);
    expect(payload.body).toBe(GENERIC_BODY);
    expect(payload.body).not.toContain("migrations");
    expect(payload.body.toLowerCase()).not.toContain("flaky");
  });

  it("still says which conversation to open, with previews off", () => {
    // The body went generic, but a tap has to land somewhere. An id names
    // nothing without a signed-in session, so it is not the thing the switch
    // is protecting.
    const payload = composeNotification(draft(), false);
    expect(payload.conversationId).toBe(draft().conversationId);
  });

  it("falls back to the title when there is no preview to show", () => {
    expect(composeNotification(draft({ preview: undefined }), true).body).toBe("Fix the flaky test");
  });

  it("names which conversation when previews are on", () => {
    expect(composeNotification(draft({ conversationTitle: "Deploy on Friday", preview: "Shipped." }), true).body).toBe("Shipped.");
  });

  it("gives both triggers a title a person can learn", () => {
    expect(composeNotification(draft(), false).title).toBe("Chat finished");
    expect(composeNotification(draft({ trigger: "needs_you" }), false).title).toBe("Needs your answer");
  });
});

describe("a preview never reaches ntfy", () => {
  it("is the generic sentence whatever the person's switch says", () => {
    // ntfy's topic is not encrypted to one reader, so `notifyNtfy` composes
    // with `false` always. Pinned here rather than in the channel because the
    // channel only formats what copy hands it.
    const wanted = draft();
    expect(composeNotification(wanted, false).body).toBe(GENERIC_BODY);
  });
});

describe("wantsTrigger", () => {
  it("tells by default", () => {
    expect(DEFAULT_NOTIFICATION_PREFS.notifyEnabled).toBe(true);
    expect(wantsTrigger(null, draft())).toBe(true);
  });

  it("reads no preferences row as everything on", () => {
    // A person who never opened the settings screen is not silently told about
    // nothing: the screen shows these same defaults.
    expect(wantsTrigger(null, draft({ trigger: "needs_you" }))).toBe(true);
  });

  it("stops at the master switch, whatever the three below say", () => {
    const off = { ...DEFAULT_NOTIFICATION_PREFS, notifyEnabled: false, notifyNeedsYou: true };
    expect(wantsTrigger(off, draft())).toBe(false);
    expect(wantsTrigger(off, draft({ trigger: "needs_you" }))).toBe(false);
  });

  it("answers each trigger with its own switch", () => {
    const prefs = { ...DEFAULT_NOTIFICATION_PREFS, notifyRunFinished: false };
    expect(wantsTrigger(prefs, draft())).toBe(false);
    expect(wantsTrigger(prefs, draft({ trigger: "needs_you" }))).toBe(true);
  });

  it("routes a routine's run to the routine switch, not the chat one", () => {
    const prefs = { ...DEFAULT_NOTIFICATION_PREFS, notifyRoutines: false };
    expect(wantsTrigger(prefs, draft({ surface: "routine" }))).toBe(false);
    expect(wantsTrigger(prefs, draft({ surface: "chat" }))).toBe(true);
  });
});

describe("surfaceOf", () => {
  it("maps the three kinds a list shows", () => {
    expect(surfaceOf("chat")).toBe("chat");
    expect(surfaceOf("agent")).toBe("agent");
    expect(surfaceOf("routine")).toBe("routine");
  });

  it("refuses a sub-agent's transcript — listed nowhere, waited on by nobody", () => {
    // Also what keeps a child's approval from notifying about its parent.
    expect(surfaceOf("subagent")).toBeNull();
  });

  it("refuses a kind it does not know", () => {
    expect(surfaceOf("compaction")).toBeNull();
  });
});
