import { describe, expect, it } from 'vitest';
import { localRunStart, syncFollowsRun } from './runStart';

describe('localRunStart', () => {
  it('places the start by how long the run has been going on the server, not by either clock alone', () => {
    // Server says: started 6 minutes ago. This device's clock is a minute fast.
    const serverNow = 1_000_000_000;
    const now = serverNow + 60_000;
    expect(localRunStart(serverNow - 360_000, serverNow, now)).toBe(now - 360_000);
  });

  it('times from now when the server did not say', () => {
    expect(localRunStart(undefined, 5, 1_000)).toBe(1_000);
    expect(localRunStart(5, undefined, 1_000)).toBe(1_000);
  });

  it('never puts the start in the future', () => {
    expect(localRunStart(2_000, 1_000, 5_000)).toBe(5_000);
  });
});

describe('syncFollowsRun', () => {
  const tracked = { streamId: 'run-b', startedAt: 2_000 };
  const sync = (stream_id: string, status: string, started_at?: number) => ({ stream_id, status, ...(started_at === undefined ? {} : { started_at }) });

  it('follows the run already followed, whatever it says, and any run when none is followed', () => {
    expect(syncFollowsRun(tracked, sync('run-b', 'active', 2_000))).toBe(true);
    expect(syncFollowsRun(tracked, sync('run-b', 'complete', 2_000))).toBe(true);
    expect(syncFollowsRun(undefined, sync('run-a', 'complete', 1_000))).toBe(true);
  });

  it('never follows another run’s catch-up once it has finished', () => {
    expect(syncFollowsRun(tracked, sync('run-c', 'complete', 3_000))).toBe(false);
  });

  it('follows a newer active run, which has taken the followed one’s place', () => {
    expect(syncFollowsRun(tracked, sync('run-c', 'active', 3_000))).toBe(true);
  });

  it('never follows an older run still said to be active: it ended a moment ago', () => {
    expect(syncFollowsRun(tracked, sync('run-a', 'active', 1_000))).toBe(false);
    expect(syncFollowsRun(tracked, sync('run-a', 'active', 2_000))).toBe(false);
  });

  it('never follows another run with no start (its status is a guess), and lets a run of unknown start give way', () => {
    expect(syncFollowsRun(tracked, sync('run-c', 'active'))).toBe(false);
    expect(syncFollowsRun({ streamId: 'run-b' }, sync('run-c', 'active', 3_000))).toBe(true);
  });
});
