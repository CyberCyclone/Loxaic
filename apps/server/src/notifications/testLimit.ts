/**
 * How often a person may send themself a test notification.
 *
 * Every test is an outbound request to a third party on this deployment's
 * behalf: an Expo send counts against the app's project-wide quota, which every
 * server running the store app shares, and a Web Push send against the browser
 * vendor's. A button held down, or a script, must not be able to spend either.
 * So two limits, both per person: a short gap between tests, which is what a
 * repeated press meets, and a ceiling per hour, which is what a patient loop
 * meets.
 *
 * In memory, per process: the server is one process, a restart forgetting the
 * window costs at most one extra test, and a database round trip per press would
 * be a write path for a button. Pure apart from the map — the clock is passed in.
 */

/** The gap between two tests from one person. */
export const TEST_COOLDOWN_MS = 30_000;
/** How many tests one person may send in any hour. */
export const TEST_HOURLY_MAX = 10;
const HOUR_MS = 60 * 60 * 1000;

export type TestLimitVerdict = { ok: true } | { ok: false; retryAfterMs: number };

export interface TestLimiter {
  /** Take one test for `userId` at `now`, or say how long until one is free.
   * Taking is the check: a refused take records nothing. */
  take(userId: string, now: number): TestLimitVerdict;
}

export function createTestLimiter(cooldownMs = TEST_COOLDOWN_MS, hourlyMax = TEST_HOURLY_MAX): TestLimiter {
  /** Each person's tests in the last hour, oldest first, trimmed on their next
   * press. One entry per person who has ever pressed, so it is bounded by the
   * accounts on the deployment. */
  const sent = new Map<string, number[]>();
  return {
    take(userId, now) {
      const recent = (sent.get(userId) ?? []).filter((at) => now - at < HOUR_MS);
      const last = recent.at(-1);
      if (last !== undefined && now - last < cooldownMs) {
        sent.set(userId, recent);
        return { ok: false, retryAfterMs: cooldownMs - (now - last) };
      }
      if (recent.length >= hourlyMax) {
        sent.set(userId, recent);
        // The oldest test in the window is the one whose expiry frees a slot.
        return { ok: false, retryAfterMs: HOUR_MS - (now - recent[0]) };
      }
      recent.push(now);
      sent.set(userId, recent);
      return { ok: true };
    },
  };
}
