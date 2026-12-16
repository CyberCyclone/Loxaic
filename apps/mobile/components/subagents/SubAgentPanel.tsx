import { useEffect, useMemo, useState } from 'react';
import { ScrollView } from 'react-native';
import { ArrowLeft, Bot, Square } from 'lucide-react-native';
import { PermissionBar } from '@/components/agent/PermissionBar';
import { ReviewSheet } from '@/components/agent/ReviewSheet';
import { MessageList } from '@/components/chat/MessageList';
import { ReviewStatus } from '@/components/chat/ReviewStatus';
import { RunReviewContext, type RunReviewsUi } from '@/components/chat/RunReviewContext';
import { RunReviewDetails } from '@/components/chat/RunReviewDetails';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { Icon } from '@/components/ui/icon';
import { Pressable } from '@/components/ui/pressable';
import { Spinner } from '@/components/ui/spinner';
import { Text } from '@/components/ui/text';
import { DisconnectedNote } from '@/components/shell/DisconnectedNote';
import { useServerReachable } from '@/lib/connection';
import type { SubAgentView } from '@/lib/subAgents';
import type { ChildTranscript } from '@/lib/subAgentTranscript';
import type { Conversation } from '@/lib/types';
import type { PermissionMode, RunReview } from '@loxaic/api-client';
import { useRunReviewDetail } from '@/hooks/useRunReviewDetail';
import { reviewCardView, reviewLineMode } from '@/lib/progressReview';
import { SubAgentStats } from './SubAgentStats';

interface SubAgentPanelProps {
  /** The sub-agent shown, or null for closed. */
  view: SubAgentView | null;
  transcript: ChildTranscript | null;
  stopping: boolean;
  /** Whether this person may stop it or answer it — see SubAgentsUi. */
  canAct: boolean;
  onStop: () => void;
  onAllow: () => void;
  /** "Allow always" for the sub-agent's tool, where the screen offers it. */
  onAllowAlways?: () => void;
  onDeny: () => void;
  onClose: () => void;
  /** The thread's mode selector, where there is one, so the bar can say
   * when the asking run is in another mode. */
  selectorMode?: PermissionMode;
  /** The sub-agent's own progress reviews: cards in its transcript. */
  reviews?: readonly RunReview[];
}

/**
 * A sub-agent, running: its own transcript in a bottom panel, drawn by the
 * same message list its parent's thread uses, streaming as it goes.
 *
 * Built on `ReviewSheet` for what that sheet already learnt on devices (its
 * height is set on a view inside; the keyboard is padded for by hand), with
 * its body left unscrolled — the list is a virtualised FlatList that scrolls
 * for itself and cannot sit inside a ScrollView.
 *
 * The approval is in the footer, as an inline bar, rather than a dialog over
 * the sheet: nothing in this app stacks a modal on a sheet, and iOS will not
 * present one while the other is up. While this panel is open the screen
 * behind it does not show the same question a second time.
 *
 * There is no composer: nobody talks to a sub-agent but the agent that started
 * it. What a person can do here is watch, stop it, and answer what it asks.
 */
export function SubAgentPanel({ view, transcript, stopping, canAct, onStop, onAllow, onAllowAlways, onDeny, onClose, selectorMode, reviews }: SubAgentPanelProps) {
  const reachable = useServerReachable();
  // One of its reviews, opened from its card. Shown in this panel in place of
  // the transcript, with a way back: no sheet goes over another, so the
  // review cannot have a panel of its own here.
  const [openReviewId, setOpenReviewId] = useState<string | null>(null);
  const childConvId = view?.conversation_id ?? null;
  useEffect(() => {
    setOpenReviewId(null);
  }, [childConvId]);
  const openReview = useMemo(
    () => (openReviewId ? (reviews?.find((r) => r.id === openReviewId) ?? null) : null),
    [reviews, openReviewId],
  );
  const { state: reviewDetail, retry: retryReviewDetail } = useRunReviewDetail(childConvId, openReview);
  const reviewsUi = useMemo<RunReviewsUi>(() => ({ open: (review) => { setOpenReviewId(review.id); } }), []);
  // The message list takes a conversation; a child is one, with no title or
  // model of its own worth showing beyond what the header already says.
  const conversation = useMemo<Conversation | null>(
    () =>
      view
        ? {
            id: view.conversation_id,
            title: view.description,
            kind: 'subagent',
            time: '',
            model: view.model,
            location: 'server',
            // Every user turn in a sub-agent's conversation was written by the
            // agent that started it (or by the server), never typed by a person.
            msgs: (transcript?.msgs ?? []).map((m) => (m.role === 'user' ? { ...m, fromAgent: true } : m)),
          }
        : null,
    [view, transcript?.msgs],
  );
  const running = view?.status === 'running';
  const live = transcript?.live ?? null;
  const approval = canAct ? view?.approval : undefined;
  // Nothing to show yet: the history has not answered and the stream has not
  // been heard from. Said, rather than left as an empty sheet.
  const waiting = !!view && (transcript?.msgs.length ?? 0) === 0 && !transcript?.historyLoaded;

  return (
    <ReviewSheet
      open={view !== null}
      onClose={onClose}
      testIDBase="subagent"
      icon={Bot}
      eyebrow="Sub-agent"
      title={view?.description ?? ''}
      scroll={false}
      headerActions={
        running && canAct ? (
          <Pressable
            testID="subagent.panel.stop"
            accessibilityLabel="Stop this sub-agent"
            disabled={stopping || !reachable}
            onPress={onStop}
            className={`flex-row items-center gap-1.5 rounded-md border border-destructive/40 px-2.5 py-1.5 web:hover:bg-destructive/10 ${stopping || !reachable ? 'opacity-40' : ''}`}
          >
            <Icon as={Square} size="xs" className="text-destructive" />
            <Text size="xs" className="font-medium text-destructive">
              {stopping ? 'Stopping…' : 'Stop'}
            </Text>
          </Pressable>
        ) : null
      }
      footer={
        approval ? (
          // Out to the sheet's edges, like the bar under a thread: the footer
          // box pads, and a tinted bar with a margin round it reads as a card.
          <Box className="-mx-4 -mb-4 -mt-3">
            <PermissionBar
              key={`${approval.streamId}:${approval.callId}`}
              testIDBase="subagent.permission"
              detailsSheet={false}
              tool={approval.tool}
              args={approval.args}
              deadline={approval.deadline}
              mode={approval.mode}
              selectorMode={selectorMode}
              granterUserId={approval.granterUserId}
              rules={approval.rules}
              check={approval.check}
              answering={approval.answeringAt !== undefined}
              onAllow={onAllow}
              onAllowAlways={onAllowAlways}
              onDeny={onDeny}
            />
          </Box>
        ) : null
      }
    >
      {view && (
        <Box className="border-b border-border px-4 py-2">
          <SubAgentStats view={view} stopping={stopping} testIDBase="subagent.panel" />
          {view.status === 'error' && view.error ? (
            <Text testID="subagent.panel.error" size="2xs" className="mt-1 text-destructive">
              {view.error}
            </Text>
          ) : null}
          <DisconnectedNote testID="subagent.panel.reconnecting" />
        </Box>
      )}
      {openReview ? (
        <ScrollView testID="subagent.panel.review" style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ padding: 16 }}>
          <Pressable
            testID="subagent.panel.review.back"
            accessibilityLabel="Back to the sub-agent's transcript"
            onPress={() => { setOpenReviewId(null); }}
            className="mb-3 flex-row items-center gap-1.5 self-start rounded-md border border-border px-2.5 py-1.5 web:hover:bg-muted/50"
          >
            <Icon as={ArrowLeft} size="xs" className="text-foreground" />
            <Text size="xs" className="font-medium text-foreground">
              Back to the transcript
            </Text>
          </Pressable>
          <Text testID="subagent.panel.review.title" size="sm" className="mb-3 font-semibold text-foreground">
            {reviewCardView(openReview).title}
          </Text>
          <RunReviewDetails review={openReview} detail={reviewDetail} onRetry={retryReviewDetail} />
        </ScrollView>
      ) : waiting ? (
        <HStack space="sm" className="flex-1 items-center justify-center">
          <Spinner size="small" className="text-muted-foreground" />
          <Text testID="subagent.panel.loading" size="sm" className="text-muted-foreground">
            Loading its transcript…
          </Text>
        </HStack>
      ) : (
        <RunReviewContext.Provider value={reviewsUi}>
        <MessageList
          // Its own testID: the parent's list is on screen behind this sheet,
          // and two lists under one id would be one selector.
          testID="subagent.panel.messageList"
          conversation={conversation}
          // The typing line under the transcript, while a request is out.
          responseStartedAt={running ? (live?.responseStartedAt ?? null) : null}
          loadingModel={live?.loadingModel ?? false}
          queuePosition={view?.state === 'queued' ? (view.queue_position ?? null) : null}
          model={live?.model ?? view?.model}
          promptStats={live?.promptStats ?? null}
          reviews={reviews}
        />
        </RunReviewContext.Provider>
      )}
      {/* A progress review of the child an older server sent no card for. */}
      {running ? <ReviewStatus mode={reviewLineMode(live?.reviewing, reviews)} /> : null}
    </ReviewSheet>
  );
}
