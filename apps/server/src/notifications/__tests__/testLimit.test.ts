/**
 * The test-notification limit: a gap between presses, and a ceiling per hour,
 * both per person. Pure — the clock is passed in.
 */
import { describe, expect, it } from "vitest";
import { TEST_COOLDOWN_MS, TEST_HOURLY_MAX, createTestLimiter } from "../testLimit.ts";

const HOUR = 60 * 60 * 1000;

describe("createTestLimiter", () => {
  it("allows the first test", () => {
    expect(createTestLimiter().take("a", 0)).toEqual({ ok: true });
  });

  it("refuses a second press inside the gap, saying how long is left", () => {
    const limiter = createTestLimiter();
    limiter.take("a", 1_000);
    expect(limiter.take("a", 1_000 + 10_000)).toEqual({ ok: false, retryAfterMs: TEST_COOLDOWN_MS - 10_000 });
  });

  it("allows the next test once the gap has passed", () => {
    const limiter = createTestLimiter();
    limiter.take("a", 0);
    expect(limiter.take("a", TEST_COOLDOWN_MS)).toEqual({ ok: true });
  });

  it("does not count a refused press against the person", () => {
    // A refusal that recorded itself would push the next allowed test further
    // out on every press: holding the button down would lock it for good.
    const limiter = createTestLimiter();
    limiter.take("a", 0);
    for (let t = 1_000; t < TEST_COOLDOWN_MS; t += 1_000) limiter.take("a", t);
    expect(limiter.take("a", TEST_COOLDOWN_MS)).toEqual({ ok: true });
  });

  it("keeps each person's window to themself", () => {
    const limiter = createTestLimiter();
    limiter.take("a", 0);
    expect(limiter.take("b", 1)).toEqual({ ok: true });
  });

  it("stops at the hourly ceiling even when every gap is respected", () => {
    const limiter = createTestLimiter();
    for (let i = 0; i < TEST_HOURLY_MAX; i++) {
      expect(limiter.take("a", i * TEST_COOLDOWN_MS)).toEqual({ ok: true });
    }
    const now = TEST_HOURLY_MAX * TEST_COOLDOWN_MS;
    // Free again when the oldest test in the window turns an hour old.
    expect(limiter.take("a", now)).toEqual({ ok: false, retryAfterMs: HOUR - now });
    expect(limiter.take("a", HOUR)).toEqual({ ok: true });
  });

  it("forgets tests older than an hour", () => {
    const limiter = createTestLimiter(1, 2);
    limiter.take("a", 0);
    limiter.take("a", 10);
    expect(limiter.take("a", 20).ok).toBe(false);
    expect(limiter.take("a", HOUR + 10)).toEqual({ ok: true });
  });
});
