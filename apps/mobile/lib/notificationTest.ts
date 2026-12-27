import { ApiError, type TestNotificationResult } from '@loxaic/api-client';

/**
 * The "Send a test notification" button: what its answer says, and how long the
 * button waits before it may be pressed again.
 *
 * The server is what limits tests (`apps/server/src/notifications/testLimit.ts`);
 * the wait here only keeps the button from offering a press the server would
 * refuse. Pure, so every sentence and every second is pinned by a test.
 */

function devicesWord(n: number): string {
  return n === 1 ? '1 device' : `${String(n)} devices`;
}

/** What a test's answer says to the person who pressed. */
export function testResultCopy(result: TestNotificationResult): string {
  if (result.outcome === 'no_channel') {
    return 'This server has every notification service switched off, so nothing could be sent. An admin can turn one on under Server → Notifications.';
  }
  if (result.outcome === 'no_device') {
    return 'This server can send notifications, but none of your devices has registered for them. Allow notifications on this device, then try again.';
  }
  const { devices, accepted, ntfy } = result;
  const alsoNtfy = ntfy ? ' Also sent to ntfy.' : '';
  if (devices === 0) {
    return ntfy
      ? 'Sent to ntfy. Check the ntfy app.'
      : 'ntfy did not accept it. Check that this server can reach ntfy, then try again.';
  }
  if (accepted === 0) {
    return `The push service did not accept it for your ${devicesWord(devices)}. Check that this server can reach it, then try again.${alsoNtfy}`;
  }
  if (accepted < devices) {
    return `Sent to ${String(accepted)} of your ${devicesWord(devices)}. The others will register again the next time they open Loxaic.${alsoNtfy}`;
  }
  return `Sent to your ${devicesWord(devices)}. It should arrive within a few seconds.${alsoNtfy}`;
}

/** What a failed press says. A rate-limit refusal carries the server's own
 * sentence, which names the wait. */
export function testErrorCopy(err: unknown): string {
  if (err instanceof ApiError && err.status === 429) return err.message;
  return 'The test could not be sent. Check the connection to the server and try again.';
}

/** When the button may be pressed again, as a clock time, or null when it
 * already may. */
export function testCooldownUntil(result: TestNotificationResult, now: number): number | null {
  return result.outcome === 'sent' ? now + result.retry_after_seconds * 1000 : null;
}

/** Whole seconds left until `until`, rounded up so the button never says 0
 * while it is still disabled; 0 once it may be pressed. */
export function testSecondsLeft(until: number | null, now: number): number {
  if (until === null || now >= until) return 0;
  return Math.ceil((until - now) / 1000);
}

/** The button's label. */
export function testButtonLabel(sending: boolean, secondsLeft: number): string {
  if (sending) return 'Sending…';
  if (secondsLeft > 0) return `Send another in ${String(secondsLeft)} s`;
  return 'Send a test notification';
}
