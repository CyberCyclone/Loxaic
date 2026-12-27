import { describe, expect, it } from 'vitest';
import { ApiError } from '@loxaic/api-client';
import {
  testButtonLabel,
  testCooldownUntil,
  testErrorCopy,
  testResultCopy,
  testSecondsLeft,
} from './notificationTest';

const sent = (devices: number, accepted: number, ntfy = false) =>
  ({ outcome: 'sent', devices, accepted, ntfy, retry_after_seconds: 30 }) as const;

describe('testResultCopy', () => {
  it('says every device took it', () => {
    expect(testResultCopy(sent(1, 1))).toBe('Sent to your 1 device. It should arrive within a few seconds.');
    expect(testResultCopy(sent(2, 2))).toBe('Sent to your 2 devices. It should arrive within a few seconds.');
  });

  it('says how many of them took it when some did not', () => {
    expect(testResultCopy(sent(3, 1))).toBe(
      'Sent to 1 of your 3 devices. The others will register again the next time they open Loxaic.',
    );
  });

  it('says the push service refused it when none took it', () => {
    expect(testResultCopy(sent(2, 0))).toMatch(/^The push service did not accept it for your 2 devices\./);
  });

  it('adds ntfy when it went there too', () => {
    expect(testResultCopy(sent(1, 1, true))).toMatch(/ Also sent to ntfy\.$/);
  });

  it('names ntfy alone when it was the only way out', () => {
    expect(testResultCopy(sent(0, 0, true))).toBe('Sent to ntfy. Check the ntfy app.');
    expect(testResultCopy(sent(0, 0, false))).toMatch(/^ntfy did not accept it\./);
  });

  it('says every channel is off, and who can change that', () => {
    expect(testResultCopy({ outcome: 'no_channel' })).toMatch(/switched off.*An admin can turn one on/);
  });

  it('says no device has registered', () => {
    expect(testResultCopy({ outcome: 'no_device' })).toMatch(/none of your devices has registered/);
  });
});

describe('testErrorCopy', () => {
  it("shows the server's own sentence for a rate limit", () => {
    const err = new ApiError('Too many test notifications. Try again in 25 seconds.', 429, 'RATE_LIMITED');
    expect(testErrorCopy(err)).toBe('Too many test notifications. Try again in 25 seconds.');
  });

  it('says to check the connection for anything else', () => {
    expect(testErrorCopy(new ApiError('boom', 500))).toMatch(/^The test could not be sent\./);
    expect(testErrorCopy(new TypeError('Network request failed'))).toMatch(/^The test could not be sent\./);
  });
});

describe('the wait between tests', () => {
  it('starts after a sent test, for as long as the server said', () => {
    expect(testCooldownUntil(sent(1, 1), 1_000)).toBe(31_000);
  });

  it('does not start when nothing was sent', () => {
    expect(testCooldownUntil({ outcome: 'no_device' }, 1_000)).toBeNull();
    expect(testCooldownUntil({ outcome: 'no_channel' }, 1_000)).toBeNull();
  });

  it('counts whole seconds up, and is 0 once over', () => {
    expect(testSecondsLeft(null, 0)).toBe(0);
    expect(testSecondsLeft(31_000, 1_000)).toBe(30);
    expect(testSecondsLeft(31_000, 30_001)).toBe(1);
    expect(testSecondsLeft(31_000, 31_000)).toBe(0);
  });

  it('labels the button by what pressing it would do', () => {
    expect(testButtonLabel(false, 0)).toBe('Send a test notification');
    expect(testButtonLabel(true, 0)).toBe('Sending…');
    expect(testButtonLabel(false, 12)).toBe('Send another in 12 s');
  });
});
