import type { PromptStats } from '@loxaic/api-client';
import type { CompactionStats } from '@/lib/types';

export type CompactionCardState = 'failed' | 'stopped' | 'skipped' | 'live' | 'done';

/** What a compaction still in flight is doing, as live facts from its stream. */
export interface LiveCompaction {
  /** Epoch ms the run began, on this device's clock. */
  since: number;
  queuePosition?: number | null;
  loadingModel?: boolean;
  promptStats?: PromptStats | null;
}

/** The pill's label while a compaction runs: queued, loading, or at work. */
export function liveCompactionLabel(live: Pick<LiveCompaction, 'queuePosition' | 'loadingModel'>): string {
  if (live.queuePosition) return `Queued · #${String(live.queuePosition)}`;
  if (live.loadingModel) return 'Loading model…';
  return 'Compacting…';
}

/**
 * Which face a summary card shows. Kept out of the component so it can be
 * tested without rendering one.
 *
 * `failed` is checked first because a failed summary row has no stats either:
 * no `compaction` block is ever written for it, and "no stats" used to be the
 * whole definition of live — so a failed `/compact` reloaded as a card
 * spinning on "Compacting…" forever.
 *
 * `stopped` is a summary whose run was stopped (its message ended
 * `cancelled`): it has no stats and no error, so it too read as live, and
 * the card kept spinning after the run was over. Reloaded, a cancelled row is
 * not loaded at all, so this face is only ever seen live or from a snapshot.
 */
export function compactionCardState(
  stats: CompactionStats | undefined,
  failed: boolean | undefined,
  stopped?: boolean,
): CompactionCardState {
  if (failed) return 'failed';
  if (stopped) return 'stopped';
  if (stats?.skipped) return 'skipped';
  return stats ? 'done' : 'live';
}
