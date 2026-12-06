import { useState } from 'react';
import { AlertCircle, ChevronRight, Scissors } from 'lucide-react-native';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import type { CompactionStats } from '@/lib/types';
import { compactionCardState, liveCompactionLabel, type LiveCompaction } from './compactionState';
import { LiveElapsed } from './LiveElapsed';
import { PromptProgressBar } from './PromptProgressBar';
import { describePromptStats } from '@/lib/promptStats';

const fmt = (n: number) => n.toLocaleString();

const SKIP_COPY: Record<NonNullable<CompactionStats['skipped']>, string> = {
  already_compacted: 'Already compacted — nothing new since the last compaction.',
  too_short: 'Not enough conversation to compact yet.',
};

interface CompactionCardProps {
  /** The summary message's id, for testIDs: a thread can hold several of these cards. */
  id?: string;
  /** Undefined until the run's `compaction` event lands — the card renders
   * as "Compacting…" with the growing summary text visible, same idiom as
   * ThinkingBlock's live state. */
  stats?: CompactionStats;
  /** The summary itself. Empty for a skipped (no-op) compaction. */
  summaryText?: string;
  /** The summary run failed. Its partial text is not a summary, so it is not shown. */
  failed?: boolean;
  /** Why, when the server recorded a reason. */
  errorText?: string;
  /** The summary run was stopped before it finished. Its partial text is not a summary either. */
  stopped?: boolean;
  /** Set while this compaction is the run in flight: what the pill shows as
   * it works — elapsed from the run's real start, the queue, the prompt's
   * size and the backend's measured progress. The card is the compaction's
   * one face for its whole life; it used to hand over to the chat's typing
   * indicator mid-run whenever the client learnt the run was going. */
  live?: LiveCompaction | null;
}

/**
 * Renders in place of the normal message bubble for `role: 'summary'` — this
 * is the one visible seam of compaction. Everything above it in the thread
 * is untouched and still on screen; this card just marks where prompt
 * assembly now starts.
 */
export function CompactionCard({ id, stats, summaryText, failed, errorText, stopped, live: liveRun }: CompactionCardProps) {
  const [open, setOpen] = useState(false);
  const state = compactionCardState(stats, failed, stopped);

  if (state === 'stopped') {
    return (
      <Box className="my-2 items-center px-4">
        <Text testID={`chat.compaction.stopped.${id ?? ''}`} size="xs" className="text-muted-foreground">
          Compaction stopped, so the conversation was not compacted.
        </Text>
      </Box>
    );
  }

  if (state === 'failed') {
    return (
      <Box className="my-2 items-center px-4">
        <HStack space="xs" className="max-w-[820px] items-start">
          <Icon as={AlertCircle} size="2xs" className="mt-0.5 text-destructive" />
          {/* Plain Text, never Markdown: the reason is an upstream error body,
              stored and shown to every reader of the thread (see the server's
              streams/error-text.ts). */}
          <Text testID="chat.compaction.error" size="xs" className="shrink text-destructive">
            {`Compaction failed, so the conversation was not compacted. ${errorText ?? ''}`.trim()}
          </Text>
        </HStack>
      </Box>
    );
  }

  // Past the failed and stopped branches, "no stats" is exactly compactionCardState's
  // `live` — kept as `!stats` so the checker narrows `stats` below.
  const live = !stats;

  if (stats?.skipped) {
    return (
      <Box className="my-2 items-center px-4">
        <Text size="xs" className="text-muted-foreground">
          {SKIP_COPY[stats.skipped]}
        </Text>
      </Box>
    );
  }

  return (
    <Box className="my-2 px-4">
      <Pressable
        onPress={() => {
          if (!live) setOpen((o) => !o);
        }}
        className="mx-auto max-w-[820px] items-center"
      >
        <HStack space="xs" className="items-center rounded-full border border-border bg-card px-3 py-1.5">
          {live ? (
            <>
              <Spinner size="small" className="text-muted-foreground" />
              <Text testID="chat.compaction.live" size="xs" className="text-muted-foreground">
                {liveRun ? liveCompactionLabel(liveRun) : 'Compacting…'}
              </Text>
              {liveRun && <LiveElapsed since={liveRun.since} className="text-muted-foreground" />}
            </>
          ) : (
            <>
              <Icon as={Scissors} size="2xs" className="text-muted-foreground" />
              <Text size="xs" className="text-muted-foreground">
                {`${stats.auto ? 'Auto-compacted' : 'Compacted'} · ${String(stats.messages_compacted)} message${stats.messages_compacted === 1 ? '' : 's'} → summary · `}
                {stats.before_estimated ? '~' : ''}
                {fmt(stats.before_tokens)} → {fmt(stats.after_tokens)} tokens · saved{' '}
                {stats.before_estimated ? '~' : ''}
                {fmt(stats.saved_tokens)}
              </Text>
              <Icon
                as={ChevronRight}
                size="2xs"
                className="text-muted-foreground"
                style={{ transform: [{ rotate: open ? '90deg' : '0deg' }] }}
              />
            </>
          )}
        </HStack>
      </Pressable>

      {live && liveRun?.promptStats && !liveRun.queuePosition && (
        <Box className="mx-auto mt-1 max-w-[820px] items-center">
          <Text testID="chat.compaction.promptStats" size="2xs" className="text-center text-muted-foreground">
            {describePromptStats(liveRun.promptStats)}
          </Text>
          <PromptProgressBar stats={liveRun.promptStats} />
        </Box>
      )}

      {stats?.auto && !stats.skipped && (
        // A summary nobody asked for, appearing mid-conversation, needs to say
        // why it is there — otherwise it reads as the app having lost the
        // thread rather than deliberately condensing it.
        <Text size="2xs" className="mt-1 text-center text-muted-foreground">
          The conversation reached the model's context limit — earlier messages are now summarised.
        </Text>
      )}

      {stats?.guidance && (
        <Text testID="chat.compaction.guidance" size="2xs" className="mt-1 text-center text-muted-foreground">
          Focused: {stats.guidance}
        </Text>
      )}

      {(live || open) && !!summaryText && (
        <Box className="mx-auto mt-1.5 max-w-[820px] rounded-md border border-border bg-card p-3">
          <Text size="xs" className="text-muted-foreground">
            {summaryText}
          </Text>
        </Box>
      )}
    </Box>
  );
}
