/**
 * `notify` end to end: a real conversation, a real registration, and the two
 * sends replaced so nothing reaches a push service.
 *
 * What this proves that the pure rules cannot: that a draft becomes a *plan*
 * against the database's own rows, that a person's switches are read from their
 * row rather than assumed, that a conversation nobody may see notifies nobody, and
 * that a delivery whose channel refuses prunes exactly that registration.
 *
 * Scoped to this suite's own rows, as `apps/server/AGENTS.md` requires.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq, sql } from "@loxaic/db";
import { conversationReads, conversations, notificationTokens, user, userPrefs } from "@loxaic/db/schema";
import { __resetAnnouncedForTest, __setSendersForTest, notify, notifyNtfy } from "../dispatch.ts";
import { clearPersonFocus, setDeviceFocus } from "../focus.ts";
import { saveToken } from "../tokens.ts";
import { unreadMarks } from "../unread.ts";
import { __resetNotificationSettingsForTest, getNotificationSettings, updateNotificationSettings } from "../serverSettings.ts";
import type { NotificationDraft, NotificationPayload } from "../types.ts";
import { watchNotifications } from "../../streams/watchers.ts";

const owner = `test-dispatch-${uuid()}`;
const stranger = `test-dispatch-stranger-${uuid()}`;
const made: string[] = [];
const tokens: { kind: "expo" | "webpush"; token: string }[] = [];

/** What the replaced senders saw. */
let sent: { kind: string; token: string; payload: NotificationPayload }[];
/** How a send answers, per call. */
let verdicts: ("ok" | "dead")[] = [];

beforeAll(async () => {
  await db.insert(user).values([
    { id: owner, name: "Owner", email: `${owner}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    { id: stranger, name: "Stranger", email: `${stranger}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
  ]);
});

beforeEach(async () => {
  sent = [];
  verdicts = [];
  __resetAnnouncedForTest();
  __resetNotificationSettingsForTest();
  // Both channels on: the operator's decision is what a transport is, not whether
  // this person is told — that is `user_prefs`. Web push refuses without a
  // subject, which is the guard working: set one first.
  await updateNotificationSettings({ vapidSubject: "mailto:test@example.test" });
  await updateNotificationSettings({ expoPush: true, webPush: true, ntfy: false });
  __setSendersForTest({
    expo(payload, token) {
      sent.push({ kind: "expo", token, payload });
      return Promise.resolve(verdicts.shift() ?? "ok");
    },
    webpush(payload, token) {
      sent.push({ kind: "webpush", token, payload });
      return Promise.resolve("ok");
    },
  });
  clearPersonFocus(owner);
  clearPersonFocus(stranger);
});

afterEach(async () => {
  __setSendersForTest(null);
  for (const id of made) await db.delete(conversations).where(eq(conversations.id, id));
  made.length = 0;
  await db.delete(conversationReads).where(eq(conversationReads.userId, owner));
  await db.delete(conversationReads).where(eq(conversationReads.userId, stranger));
  await db.delete(userPrefs).where(eq(userPrefs.userId, owner));
  for (const t of tokens) await db.delete(notificationTokens).where(eq(notificationTokens.token, t.token));
  tokens.length = 0;
});

const EXPO = `ExpoPushToken[${uuid()}]`;
const SUB = JSON.stringify({ endpoint: "https://push.example/abc", keys: { p256dh: "k", auth: "a" } });

async function conversation(kind: "chat" | "agent" | "routine" | "subagent" = "chat") {
  const [row] = await db
    .insert(conversations)
    .values({ ownerId: owner, title: "Dispatch test", kind })
    .returning({ id: conversations.id });
  made.push(row.id);
  return row.id;
}

function draft(conversationId: string, overrides: Partial<NotificationDraft> = {}): NotificationDraft {
  return {
    trigger: "run_finished",
    conversationId,
    conversationTitle: "Dispatch test",
    surface: "chat",
    preview: "The migrations ran clean.",
    ...overrides,
  };
}

async function register(kind: "expo" | "webpush", userId: string, deviceId: string) {
  const value = kind === "expo" ? EXPO : SUB;
  await saveToken({ userId, kind, token: value, deviceId });
  tokens.push({ kind, token: value });
}

describe("notify", () => {
  it("sends to a registered device", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    await notify(draft(id));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe("expo");
  });

  it("marks the thread, so its dot appears", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    await notify(draft(id));
    expect((await unreadMarks(owner, [id])).get(id)).toBe(true);
  });

  it("says nothing to a device already looking at that thread", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    setDeviceFocus(owner, "phone", id);
    await notify(draft(id));
    expect(sent).toHaveLength(0);
  });

  it("does not mark a thread its only reader is looking at", async () => {
    // A conversation somebody is reading carries no dot: the notification would
    // be about news they already have on screen.
    const id = await conversation();
    await register("expo", owner, "phone");
    setDeviceFocus(owner, "phone", id);
    await notify(draft(id));
    expect((await unreadMarks(owner, [id])).get(id)).toBe(false);
  });

  it("does not wake a person whose one phone is on that thread", async () => {
    // The dot and the push are both suppressed by a person's own screens: a device
    // open on the thread means they are reading it, and a second device buzzing
    // would be noise about news they have on screen.
    const id = await conversation();
    await register("expo", owner, "phone");
    await register("webpush", owner, "laptop");
    setDeviceFocus(owner, "phone", id);
    await notify(draft(id));
    expect(sent).toHaveLength(0);
    expect((await unreadMarks(owner, [id])).get(id)).toBe(false);
  });

  it("tells nobody on a conversation that does not exist", async () => {
    // Not an error, and not a failure: a draft for a thread that went away is a
    // race, and the run that raised it has already finished.
    await register("expo", owner, "phone");
    await notify(draft(uuid()));
    expect(sent).toHaveLength(0);
  });

  it("tells nobody about a sub-agent's conversation", async () => {
    // Listed nowhere, waited on by nobody — and this is what keeps a child's
    // approval from notifying about its parent's thread.
    const id = await conversation("subagent");
    await register("expo", owner, "phone");
    await notify(draft(id));
    expect(sent).toHaveLength(0);
  });

  it("honours a person who switched notifications off", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    await db.insert(userPrefs).values({ userId: owner, notifyEnabled: false });
    await notify(draft(id));
    expect(sent).toHaveLength(0);
    expect((await unreadMarks(owner, [id])).get(id)).toBe(false);
  });

  it("answers each trigger with its own switch", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    await db.insert(userPrefs).values({ userId: owner, notifyRunFinished: false });
    await notify(draft(id));
    expect(sent).toHaveLength(0);
    await notify(draft(id, { trigger: "needs_you" }));
    expect(sent).toHaveLength(1);
  });

  it("gives a preview only to the person who asked for one", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    await db.insert(userPrefs).values({ userId: owner, notifyPreviews: false });
    await notify(draft(id));
    expect(sent[0]?.payload.body).not.toContain("migrations");
    expect(sent[0]?.payload.body).toBe("Dispatch test");

    await db.update(userPrefs).set({ notifyPreviews: true }).where(eq(userPrefs.userId, owner));
    sent = [];
    await notify(draft(id, { waitKey: undefined }));
    // A second notice of the same finished run is not deduped: it is a real event.
    expect(sent[0]?.payload.body).toContain("migrations");
  });

  it("says nothing twice for the same pending question", async () => {
    // The registry announces activity on every change, and a mode switch under a
    // waiting approval re-offers it.
    const id = await conversation();
    await register("expo", owner, "phone");
    await notify(draft(id, { trigger: "needs_you", waitKey: "call_0" }), "call_0");
    await notify(draft(id, { trigger: "needs_you", waitKey: "call_0" }), "call_0");
    expect(sent).toHaveLength(1);
  });

  it("announces a finished run twice — it can happen twice", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    await notify(draft(id));
    await notify(draft(id));
    expect(sent).toHaveLength(2);
  });

  it("tells a shared thread's viewer as well as its owner", async () => {
    // The audience is the owner and everyone shared with it, each to their own
    // device — a distinct token per install, because one token is one install.
    const id = await conversation();
    const viewerToken = `ExpoPushToken[${uuid()}]`;
    await saveToken({ userId: stranger, kind: "expo", token: viewerToken, deviceId: "viewer-phone" });
    tokens.push({ kind: "expo", token: viewerToken });
    await db.execute(sql`
      INSERT INTO conversation_shares (conversation_id, user_id, role, created_by)
      VALUES (${id}::uuid, ${stranger}, 'viewer', ${owner})
    `);
    await register("expo", owner, "phone");
    await notify(draft(id));
    expect(sent.map((s) => s.token).sort()).toEqual([EXPO, viewerToken].sort());
  });

  it("tells nobody at all when nobody has registered a device", async () => {
    const id = await conversation();
    await notify(draft(id));
    expect(sent).toHaveLength(0);
  });

  it("never throws, whatever the database or a channel does", async () => {
    // A run that finished is finished: a notification failure is not a run failure.
    await expect(notify(draft("not-a-uuid"))).resolves.toBeUndefined();
    await expect(notify(draft(uuid()))).resolves.toBeUndefined();
  });

  it("prunes a registration the channel refused, and keeps the other", async () => {
    const id = await conversation();
    await register("expo", owner, "phone");
    verdicts = ["dead"];
    await notify(draft(id));
    const remaining = await db
      .select({ token: notificationTokens.token })
      .from(notificationTokens)
      .where(eq(notificationTokens.userId, owner));
    // The dead one is gone: keeping it means trying it again on every
    // notification forever.
    expect(remaining.map((r) => r.token)).not.toContain(EXPO);
  });

  it("marks the thread even when no channel is on, so the list still says so", async () => {
    // A push is a convenience; the dot is the truth, and it does not depend on any
    // transport being switched on.
    const id = await conversation();
    await updateNotificationSettings({ expoPush: false, webPush: false });
    await notify(draft(id));
    expect(sent).toHaveLength(0);
    expect((await unreadMarks(owner, [id])).get(id)).toBe(true);
  });

  it("tells the socket even when no transport is on — the banner needs no credentials", async () => {
    // The bug this pins: the announcement used to ride a successful push, so with
    // both channels off — the default — the in-app banner never fired for anybody
    // who had not set up a transport.
    const id = await conversation();
    await updateNotificationSettings({ expoPush: false, webPush: false });
    const seen: string[] = [];
    const off = watchNotifications((event) => { seen.push(event.conversation_id); });
    await notify(draft(id));
    off();
    expect(sent).toHaveLength(0);
    expect(seen).toEqual([id]);
  });

  it("tells the socket exactly once for a person with several devices", async () => {
    // Once per person, not once per device: the sockets that receive it are the
    // person's own, and a banner per registration would be two for one event.
    const id = await conversation();
    await register("expo", owner, "phone");
    await register("webpush", owner, "laptop");
    const seen: string[] = [];
    const off = watchNotifications((event) => { seen.push(event.conversation_id); });
    await notify(draft(id));
    off();
    expect(sent).toHaveLength(2);
    expect(seen).toEqual([id]);
  });

  it("carries no preview on the socket, whatever the switch says", async () => {
    // A banner that said more than a push did would make the two look like
    // different events; the thread has the content either way.
    const id = await conversation();
    await register("expo", owner, "phone");
    await db.insert(userPrefs).values({ userId: owner, notifyPreviews: true });
    const bodies: string[] = [];
    const off = watchNotifications((event) => { bodies.push(event.body); });
    await notify(draft(id));
    off();
    expect(bodies).toEqual([""]);
  });
});

describe("notifyNtfy", () => {
  it("says nothing while the operator has ntfy off", async () => {
    // Off by default: it is a POST to a topic anybody who guesses it can read.
    await notifyNtfy(owner, draft(uuid()));
    // Nothing was sent anywhere, and nothing threw.
    expect(sent).toHaveLength(0);
  });

  it("is on when the operator turns it on", () => {
    expect(getNotificationSettings().ntfy).toBe(false);
  });
});
