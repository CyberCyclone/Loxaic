/**
 * When a run began, on this device's clock, from what the server said in a
 * `stream.sync`: its own clock now (`serverNow`) and the run's start on that
 * clock (`startedAt`). The difference is how long the run has been going,
 * whatever this device's clock says — a phone a minute fast would otherwise
 * show a minute too much.
 *
 * Without both (an older server), the run is timed from now, as it always
 * was. A run discovered late — an automatic compaction started while the app
 * was in the background — used to be timed from the moment the app heard of
 * it: "Compacting… 84s" six minutes in.
 */
export function localRunStart(startedAt: number | undefined, serverNow: number | undefined, now = Date.now()): number {
  if (startedAt === undefined || serverNow === undefined) return now;
  return now - Math.max(0, serverNow - startedAt);
}

/**
 * Whether a `stream.sync` speaks for a thread's run: the run the thread
 * follows (`tracked`), or a newer one that has taken its place.
 *
 * A finished run's catch-up sync never does. An `active` one for another run
 * does only if that run began after the followed one: then the followed run
 * has ended unheard (a `stream.end` lost with a socket). The server reads a
 * run's status before folding its log, so the sync of a run that ended a
 * moment ago can still say `active` after the next run has begun; by start
 * time it is the older of the two, and is not followed. Without a start on
 * the sync (no meta: its status is a guess) it is not followed either; a
 * followed run whose start is unknown gives way to any active one.
 */
export function syncFollowsRun(
  tracked: { streamId: string; startedAt?: number } | undefined,
  sync: { stream_id: string; status: string; started_at?: number },
): boolean {
  if (!tracked || tracked.streamId === sync.stream_id) return true;
  if (sync.status !== 'active' || sync.started_at === undefined) return false;
  return tracked.startedAt === undefined || sync.started_at > tracked.startedAt;
}
