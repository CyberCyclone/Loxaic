/**
 * What a channel does with a token that has gone away.
 *
 * Each transport answers differently, and getting it wrong either deletes a
 * working registration or keeps trying a dead one forever:
 * - Expo says `DeviceNotRegistered` per ticket, and anything else may succeed
 *   on the next notification;
 * - Web Push gives a 404 or a 410 for a subscription that is gone, and a 429 or
 *   a connection failure for a network that is having a day;
 * - ntfy is fire-and-forget and has no registrations to prune.
 */
import { describe, expect, it } from "vitest";
import { expoMessage, isExpoToken, parseReceipts, sendExpo, sendExpoToOne } from "../channels/expo.ts";
import { sendWebPush } from "../channels/webpush.ts";
import { ntfyTopic, sendNtfy } from "../channels/ntfy.ts";
import type { NotificationPayload } from "../types.ts";

const CONV = "11111111-1111-4111-8111-111111111111";
// The shape a phone's `getExpoPushTokenAsync` returns.
const TOKEN = "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]";

function payload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    title: "Needs your answer",
    body: "Fix the flaky test",
    conversationId: CONV,
    trigger: "needs_you",
    ...overrides,
  };
}

/** A VAPID identity to sign with. A web push request without one is refused by
 * every push service, so these tests pass keys the way `dispatch.ts` does. */
const VAPID = {
  subject: "mailto:admin@example.test",
  publicKey: "BPub-key",
  privateKey: "priv-key",
};

describe("isExpoToken", () => {
  it("accepts the shape Expo issues to a phone", () => {
    expect(isExpoToken(TOKEN)).toBe(true);
  });

  it("accepts the other spelling Expo takes", () => {
    expect(isExpoToken("ExpoPushToken[xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx]")).toBe(true);
  });

  it("refuses anything else, rather than spending a round trip on it", () => {
    expect(isExpoToken("not-a-token")).toBe(false);
    expect(isExpoToken("")).toBe(false);
    expect(isExpoToken("ExpoPushToken[]")).toBe(false);
    expect(isExpoToken("ExponentPushToken[]")).toBe(false);
  });
});

describe("expoMessage", () => {
  it("gives a question its own channel, so it can interrupt", () => {
    // A finished chat is quiet; a question is allowed to make a sound.
    expect(expoMessage(payload(), TOKEN)).toMatchObject({ channelId: "loxaic-needs-you", priority: "high" });
  });

  it("keeps a finished chat on the quiet channel", () => {
    expect(expoMessage(payload({ trigger: "run_finished" }), TOKEN)).toMatchObject({
      channelId: "loxaic-chats",
      priority: "default",
    });
  });

  it("carries what the tap needs to open the thread", () => {
    expect(expoMessage(payload(), TOKEN)).toMatchObject({ data: { conversationId: CONV, kind: "needs_you" } });
  });

  it("sends one message per token, so a dead one is named", () => {
    // A batched `to` cannot say which device was uninstalled, and the row for a
    // dead token would then be deleted for everybody it was sent to.
    expect(expoMessage(payload(), TOKEN).to).toBe(TOKEN);
  });
});

describe("parseReceipts", () => {
  it("counts an accepted ticket", () => {
    expect(parseReceipts({ data: [{ status: "ok" }] }, [TOKEN])).toEqual({ sent: 1, dead: [] });
  });

  it("names the token whose ticket said the app was uninstalled", () => {
    const other = "ExpoPushToken[yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy]";
    const result = parseReceipts(
      { data: [{ status: "error", details: { error: "DeviceNotRegistered" } }, { status: "ok" }] },
      [TOKEN, other],
    );
    expect(result.dead).toEqual([TOKEN]);
    expect(result.sent).toBe(1);
  });

  it("keeps a registration that failed for a reason that may pass", () => {
    // Deleting on any error would unregister working phones on a rate limit.
    const result = parseReceipts({ data: [{ status: "error", details: { error: "InternalError" } }] }, [TOKEN]);
    expect(result.dead).toEqual([]);
    expect(result.sent).toBe(0);
  });

  it("ignores a ticket past the end of the tokens it was sent for", () => {
    // Trusting the pairing past its end would delete a live registration.
    const other = "ExpoPushToken[zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzzz]";
    const result = parseReceipts({ data: [{ status: "ok" }] }, [other]);
    expect(result.dead).toEqual([]);
    expect(result.sent).toBe(1);
  });

  it("reads a reply that is not a reply as nothing sent", () => {
    expect(parseReceipts(null, [TOKEN])).toEqual({ sent: 0, dead: [] });
    expect(parseReceipts({ error: "nope" }, [TOKEN])).toEqual({ sent: 0, dead: [] });
  });
});

describe("sendExpo", () => {
  it("sends nothing when no token is usable", async () => {
    let called = 0;
    const result = await sendExpo(payload(), ["nonsense"], () => {
      called += 1;
      return Promise.resolve({ status: 200, body: { data: [] } });
    });
    expect(result).toEqual({ sent: 0, dead: [] });
    // The token never reached the push service: a nonsense one is refused here
    // rather than spending a round trip on it.
    expect(called).toBe(0);
  });

  it("reports nothing when the push service is unreachable — a run must not fail on it", async () => {
    const result = await sendExpo(payload(), [TOKEN], () => {
      throw new Error("EHOSTUNREACH");
    });
    expect(result).toEqual({ sent: 0, dead: [] });
  });

  it("prunes exactly the dead token", async () => {
    const other = "ExpoPushToken[yyyyyyyy-yyyy-yyyy-yyyy-yyyyyyyyyyyy]";
    const result = await sendExpo(payload(), [TOKEN, other], () =>
      Promise.resolve({
        status: 200,
        body: { data: [{ status: "error", details: { error: "DeviceNotRegistered" } }, { status: "ok" }] },
      }),
    );
    expect(result.dead).toEqual([TOKEN]);
  });
});

describe("sendWebPush", () => {
  const sub = JSON.stringify({
    endpoint: "https://push.example/abc",
    keys: { p256dh: "bM4x", auth: "gW5q" },
  });

  it("sends to a subscription it can encrypt to", async () => {
    let seen: unknown;
    const result = await sendWebPush(payload(), sub, (s) => {
      seen = s;
      return Promise.resolve();
    }, VAPID);
    expect(result).toBe("ok");
    expect(seen).toMatchObject({ endpoint: "https://push.example/abc" });
  });

  it("refuses a subscription with no keys — it cannot be encrypted to", async () => {
    const result = await sendWebPush(payload(), JSON.stringify({ endpoint: "https://push.example/abc" }), undefined, VAPID);
    expect(result).toBe("dead");
  });

  it("refuses a subscription that is not JSON", async () => {
    expect(await sendWebPush(payload(), "not json", undefined, VAPID)).toBe("dead");
  });

  it("calls a 410 gone, and deletes the row", async () => {
    const result = await sendWebPush(payload(), sub, () => {
      throw Object.assign(new Error("gone"), { statusCode: 410 });
    }, VAPID);
    expect(result).toBe("dead");
  });

  it("calls a 410 and a 404 alike", async () => {
    const result = await sendWebPush(payload(), sub, () => {
      throw Object.assign(new Error("gone"), { statusCode: 404 });
    }, VAPID);
    expect(result).toBe("dead");
  });

  it("does not unregister a browser over a rate limit", async () => {
    // A 429 says nothing about the subscription; the row must stay.
    const result = await sendWebPush(payload(), sub, () => {
      throw Object.assign(new Error("slow down"), { statusCode: 429 });
    }, VAPID);
    expect(result).toBe("skipped");
  });

  it("does not unregister a browser over a network failure", async () => {
    const result = await sendWebPush(payload(), sub, () => {
      throw new Error("ECONNRESET");
    }, VAPID);
    expect(result).toBe("skipped");
  });

  it("carries the thread id in the payload the service worker reads", async () => {
    let body = "";
    await sendWebPush(payload(), sub, (_s, b) => {
      body = b;
      return Promise.resolve();
    }, VAPID);
    const sent = JSON.parse(body) as { data: { conversationId: string } };
    expect(sent.data).toMatchObject({ conversationId: CONV });
  });

  it("signs every request with the server's VAPID identity", async () => {
    // The bug this pins: nothing ever passed vapidDetails, so every browser's
    // push service rejected the send 401/403, and the failure was filed under
    // "skipped" — web push looked configured and never delivered, forever.
    let seenOptions: Record<string, unknown> | undefined;
    const result = await sendWebPush(payload(), sub, (_s, _b, options) => {
      seenOptions = options;
      return Promise.resolve();
    }, VAPID);
    expect(result).toBe("ok");
    expect(seenOptions).toMatchObject({
      vapidDetails: { subject: "mailto:admin@example.test", publicKey: "BPub-key", privateKey: "priv-key" },
    });
  });

  it("asks the push service to hold it for an hour, in seconds", async () => {
    // `TTL` is the header of that name and is seconds. It was given milliseconds,
    // which asked for ~41 days: a "chat finished" could arrive weeks late.
    let seenOptions: Record<string, unknown> | undefined;
    await sendWebPush(payload(), sub, (_s, _b, options) => {
      seenOptions = options;
      return Promise.resolve();
    }, VAPID);
    expect(seenOptions?.TTL).toBe(3600);
  });

  it("refuses to send unsigned rather than failing silently at the push service", async () => {
    // No sender is ever called: the answer is local. The row stays — the
    // subscription is fine, the server is not.
    let called = false;
    const result = await sendWebPush(payload(), sub, () => {
      called = true;
      return Promise.resolve();
    });
    expect(result).toBe("skipped");
    expect(called).toBe(false);
  });

  it("refuses keys with an empty private half", async () => {
    let called = false;
    const result = await sendWebPush(payload(), sub, () => {
      called = true;
      return Promise.resolve();
    }, { subject: "mailto:a@b.c", publicKey: "pub", privateKey: "" });
    expect(result).toBe("skipped");
    expect(called).toBe(false);
  });

  it("keeps the browser over a 401: that refuses the sender, not the subscription", async () => {
    // Deleting the row here would unregister every browser the moment an
    // operator's VAPID subject went bad.
    const result = await sendWebPush(payload(), sub, () => {
      throw Object.assign(new Error("unauthorized"), { statusCode: 401 });
    }, VAPID);
    expect(result).toBe("skipped");
  });

  it("tags by thread and trigger, so two questions do not stack as two banners", async () => {
    let body = "";
    await sendWebPush(payload(), sub, (_s, b) => {
      body = b;
      return Promise.resolve();
    }, VAPID);
    const sent = JSON.parse(body) as { tag: string };
    expect(sent.tag).toBe(`loxaic:${CONV}:needs_you`);
  });
});

describe("ntfy", () => {
  it("gives each person their own topic", () => {
    expect(ntfyTopic("user-1")).toBe("loxaic-user-1");
  });

  it("posts to that topic and reports a good answer", async () => {
    const previous = process.env.NTFY_URL;
    process.env.NTFY_URL = "http://127.0.0.1:1";
    try {
      const ok = await sendNtfy("user-1", payload(), (url) => {
        expect(url).toBe("http://127.0.0.1:1/loxaic-user-1");
        return Promise.resolve({ ok: true });
      });
      expect(ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.NTFY_URL;
      else process.env.NTFY_URL = previous;
    }
  });

  it("reports a failure rather than throwing", async () => {
    const ok = await sendNtfy("user-1", payload(), () => {
      throw new Error("ECONNREFUSED");
    });
    expect(ok).toBe(false);
  });

  it("tolerates a trailing slash on the configured URL", async () => {
    let url = "";
    await sendNtfy("user-1", payload(), (u) => {
      url = u;
      return Promise.resolve({ ok: true });
    });
    expect(url).toBe("http://localhost:4003/loxaic-user-1");
  });
});

describe("sendExpoToOne", () => {
  function replying(ticket: unknown) {
    let calls = 0;
    const sender = () => {
      calls += 1;
      return Promise.resolve({ status: 200, body: { data: [ticket] } });
    };
    return { sender, calls: () => calls };
  }

  it("sends a phone's token and reports it delivered", async () => {
    const expo = replying({ status: "ok" });
    expect(await sendExpoToOne(payload(), TOKEN, expo.sender)).toBe("ok");
    expect(expo.calls()).toBe(1);
  });

  it("is dead only when Expo says the app is gone", async () => {
    const expo = replying({ status: "error", details: { error: "DeviceNotRegistered" } });
    expect(await sendExpoToOne(payload(), TOKEN, expo.sender)).toBe("dead");
  });

  it("keeps the registration when the send failed for a reason that may pass", async () => {
    // "dead" deletes the row: a rate limit or Expo's own error must not
    // unregister a working phone.
    expect(await sendExpoToOne(payload(), TOKEN, replying({ status: "error", details: { error: "InternalError" } }).sender)).toBe("skipped");
    expect(await sendExpoToOne(payload(), TOKEN, () => Promise.reject(new Error("timeout")))).toBe("skipped");
  });

  it("calls a value that can never be a token dead, without a round trip", async () => {
    const expo = replying({ status: "ok" });
    expect(await sendExpoToOne(payload(), "nonsense", expo.sender)).toBe("dead");
    expect(expo.calls()).toBe(0);
  });
});
