import type { PromptCacheStatus, PromptStats, RunReview } from '@loxaic/api-client';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { FlatList, Platform, type ListRenderItemInfo, type NativeSyntheticEvent, type NativeScrollEvent } from 'react-native';
import { Box } from '@/components/ui/box';
import { Pressable } from '@/components/ui/pressable';
import { Spinner } from '@/components/ui/spinner';
import { Text } from '@/components/ui/text';
import { ContextStageCard } from './ContextStageCard';
import { PromptCacheCard } from './PromptCacheCard';
import { Message } from './Message';
import { RunReviewCard } from './RunReviewCard';
import { TypingIndicator } from './TypingIndicator';
import { compactionCardState } from './compactionState';
import type { Conversation, Message as MessageType } from '@/lib/types';
import { useServerReachable } from '@/lib/connection';
import { isStageActive, type StageCard } from '@/lib/stageCard';
import { promptCacheActive } from '@/lib/promptCache';
import { canRewind, isContextFailure, retryIndex } from '@/lib/rewind';
import { isEmptyGenerating, liveCounterStart, typingIndicatorFor } from '@/lib/liveTimer';
import { notesSaidByCards, reviewsByMessage } from '@/lib/progressReview';

const CONTENT_PADDING = 16;
/** How close to the newest message still counts as "following along". */
const STICKY_THRESHOLD = 120;

interface MessageListProps {
  conversation: Conversation | null;
  /** Epoch ms the current response started at (set at send time), or null when nothing's in flight. */
  responseStartedAt?: number | null;
  /** True when the backend reported the target model isn't loaded yet. */
  loadingModel?: boolean;
  /** Place in the inference queue while this run waits for a slot. */
  queuePosition?: number | null;
  /** Model the in-flight send targeted — shown on the typing indicator before any assistant message exists yet. */
  model?: string;
  /** What the in-flight request is evaluating — see TypingIndicator. */
  promptStats?: PromptStats | null;
  /** The run status line's words (`runPhase`), so the typing indicator says
   * the same thing; absent, it decides its own. */
  statusText?: string;
  /** Scroll-back through history older than what is loaded (#213). Absent
   * where a thread has no server history to page through. */
  history?: MessageHistory | null;
  /** The latest step of a context-stage switch in this thread. */
  stageCard?: StageCard | null;
  /** A saved KV cache going back in before the reply (lib/promptCache.ts). */
  promptCache?: PromptCacheStatus | null;
  /** The list's own testID. `chat.messageList` unless a screen shows a second
   * list at once — a sub-agent's panel over its parent's thread — where two
   * with one id would make every selector on it ambiguous. */
  testID?: string;
  /** Rewind and Retry (#166), for someone who can send here. Absent leaves
   * both off — a viewer, a sub-agent's transcript. Both functions must be
   * stable: every message's memo compares them. */
  actions?: MessageActions | null;
  /** The conversation's progress reviews, in thread order: each is a card
   * under the message it followed (lib/progressReview.ts). */
  reviews?: readonly RunReview[];
}

const NO_REVIEWS: readonly RunReview[] = [];

export interface MessageActions {
  onRewind: (messageId: string) => void;
  onRetry: () => void;
  /** "Edit message" on a reply that could not fit: rewinds to the message it
   * answers, conversation only, with no dialog — nothing else goes. */
  onEdit: (messageId: string) => void;
}

/** What the session hooks expose for the open thread's scroll-back. */
export interface MessageHistory {
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
}

/**
 * Virtualised and inverted, both deliberately.
 *
 * Virtualised because a plain ScrollView renders and lays out *every* message,
 * so cost grows with the whole history rather than with what's on screen —
 * untenable once a thread reaches thousands of messages.
 *
 * Inverted because messages vary enormously in height (a single reply can be
 * thousands of pixels) and are never measured until rendered. That makes
 * "scroll to the end" unreliable by nature: the end is at an offset the list
 * can only estimate. Inverting puts the newest message at offset 0, so the
 * position we care about is a fixed, exactly-known one — the list simply opens
 * there, and following a live response is a scroll to zero rather than a chase
 * after a moving, half-measured target.
 */
export function MessageList({ conversation, responseStartedAt, loadingModel, queuePosition, model, promptStats, statusText, history, stageCard, promptCache, testID = 'chat.messageList', actions = null, reviews = NO_REVIEWS }: MessageListProps) {
  const listRef = useRef<FlatList<MessageType>>(null);
  const pending = !!responseStartedAt;
  const reachable = useServerReachable();

  // Sticky-to-newest: true until the user deliberately scrolls back through
  // history. A streamed response only keeps following while that's still
  // where the user actually is — scrolling away to read earlier messages must
  // not get yanked back on the next token.
  const isNearBottomRef = useRef(true);
  // Whether the *user* is the one moving the list, on native. `onScroll`
  // fires for programmatic scrolls too, so without this the auto-follow reads
  // its own scroll back and can latch stickiness off mid-stream. The web does
  // not use it — see handleScroll.
  const userDraggingRef = useRef(false);

  const scrollToNewest = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);

  // Switching threads, or sending, re-arms the follow. Someone who just hit
  // send wants to watch the reply even if they'd scrolled up to re-read
  // history first. Keyed on the *newest* message rather than the count: an
  // older page arriving at the top changes the count too, and re-arming then
  // would throw someone reading back through history straight to the bottom
  // the moment the page they scrolled up for landed (#213).
  const newestId = conversation?.msgs.at(-1)?.id;
  useEffect(() => {
    isNearBottomRef.current = true;
    scrollToNewest();
  }, [conversation?.id, newestId, scrollToNewest]);

  const updateStickiness = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    // Inverted: offset 0 *is* the newest message, so distance from the live
    // edge is simply the current offset. No content-size arithmetic, and
    // nothing that depends on unmeasured items further up the history.
    isNearBottomRef.current = e.nativeEvent.contentOffset.y < STICKY_THRESHOLD;
  };

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    // Native reports every drag, so only a drag's scrolls count there. The
    // web reports drags for touch only — a wheel, a trackpad, the scrollbar
    // and the keyboard all arrive as bare scroll events — and gating on them
    // left a desktop reader stuck to the newest message: every streamed token,
    // and every older page landing at the top (#213), threw them back down.
    // A window after each wheel event fixed the wheel and nothing else. So on
    // the web every scroll event is taken at its word: the list's own scrolls
    // only ever go to the newest message, offset 0, which reads back as
    // exactly that.
    if (Platform.OS !== 'web' && !userDraggingRef.current) return;
    updateStickiness(e);
  };

  const handleScrollEndDrag = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    updateStickiness(e);
    userDraggingRef.current = false;
  };

  const handleMomentumScrollEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    updateStickiness(e);
    userDraggingRef.current = false;
  };

  // Content growing (a new token, a new message) while we're following the
  // live edge — hold position at the newest content.
  const handleContentSizeChange = () => {
    if (isNearBottomRef.current) scrollToNewest();
  };

  // The assistant message row is created immediately (a `message.start` event
  // lands as soon as the run begins), well before any real content — model
  // load and prompt processing both happen in the gap before the first token.
  // So "nothing to show yet" isn't just "no assistant message exists"; it's
  // "the assistant message exists but has neither thinking nor text yet".
  // A /compact run's summary message goes through the identical gap before
  // its first delta, so it gets the same placeholder treatment.
  const msgs = conversation?.msgs ?? [];
  const lastIndex = msgs.length - 1;
  // Asserted, not just annotated: a plain `const lastMsg = msgs[lastIndex]`
  // infers (and — for a `const`, narrows to) always-defined (no
  // noUncheckedIndexedAccess), which would make every `?.` below look
  // redundant to the linter even though `lastIndex` is -1 for an empty
  // conversation and `msgs[-1]` is genuinely undefined then.
  const lastMsg = msgs[lastIndex] as MessageType | undefined;
  // A reply with nothing to show yet is stood in for by the typing indicator.
  // A compaction is not: its card is its face for the whole run — it used to
  // hand over to the indicator whenever this device learnt the run was going,
  // which could be minutes in, and switch styles mid-compaction.
  const lastIsEmptyGenerating = isEmptyGenerating(lastMsg);
  // Every live counter below times the newest message, not the run — see
  // lib/liveTimer.ts.
  const counterSince = liveCounterStart(lastMsg, responseStartedAt);
  const liveCompactionIndex =
    pending &&
    lastMsg?.role === 'summary' &&
    compactionCardState(lastMsg.compaction, lastMsg.error, lastMsg.stopped) === 'live'
      ? lastIndex
      : -1;
  const liveCompaction = useMemo(
    () =>
      liveCompactionIndex >= 0 && counterSince
        ? { since: counterSince, queuePosition, loadingModel, promptStats }
        : null,
    [liveCompactionIndex, counterSince, queuePosition, loadingModel, promptStats],
  );
  // A switch in progress is its own status: the typing indicator beside it
  // would claim the model is working on a reply. Not `lastIsEmptyGenerating`:
  // that decides whether the reply has a row, and a tool-only reply has one
  // while the run can still be queued behind it — see typingIndicatorFor.
  const showTyping =
    pending &&
    !isStageActive(stageCard ?? null) &&
    // Nor while a saved cache is read back: nothing is being evaluated yet.
    !promptCacheActive(promptCache) &&
    typingIndicatorFor(lastMsg, { queuePosition, loadingModel });
  // While the empty placeholder is represented by the typing indicator, don't
  // *also* render it as its own contentless row — that produced two stacked
  // "S" rows for the same in-flight response.
  const msgsToRender = pending && lastIsEmptyGenerating ? msgs.slice(0, lastIndex) : msgs;
  // Reasoning is "live" only for the last message, while it's still streaming
  // and hasn't moved on to the answer yet — once `text` starts, the model has
  // finished thinking even if this message object lingers.
  const liveThinkingIndex = pending && lastMsg?.role === 'assistant' && lastMsg.thinking && !lastMsg.text && !lastMsg.writing ? lastIndex : -1;
  // The elapsed-time readout carries all the way through the response —
  // prompt processing through generation — until real usage stats land.
  const liveElapsedIndex = pending && lastMsg?.role === 'assistant' && !lastMsg.usage ? lastIndex : -1;

  // Newest first, to match the inverted axis.
  const data = useMemo(() => [...msgsToRender].reverse(), [msgsToRender]);
  const lastRenderIndex = msgsToRender.length - 1;
  // Each review's card under the message it followed, by that message's index.
  const reviewsAt = useMemo(() => reviewsByMessage(msgsToRender, reviews), [msgsToRender, reviews]);
  // The notes a card already speaks for: they show the reviewer's reason alone.
  const notesOnCards = useMemo(() => notesSaidByCards(msgsToRender, reviews), [msgsToRender, reviews]);
  // Nothing to rewind or retry while a run is going: the server would refuse.
  const live = actions && !pending ? actions : null;
  // A long run can push the typed message out of the loaded page; Retry stays.
  const retryAt = live ? retryIndex(msgsToRender, history?.hasOlder ?? false) : -1;
  // The message that reply answers: the newest one someone typed. Unloaded,
  // there is no "Edit message": it would need that message's id.
  const editTarget = retryAt >= 0 ? [...msgsToRender.slice(0, retryAt)].reverse().find(canRewind)?.id : undefined;
  const onEdit = useMemo(() => (live && editTarget ? () => { live.onEdit(editTarget); } : undefined), [live, editTarget]);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MessageType>) => {
      // Undo the reversal to recover each message's true position, so the
      // live-thinking / elapsed markers still land on the right one.
      const originalIndex = lastRenderIndex - index;
      return (
        // Per-row centring rather than one wrapper around the whole list:
        // with virtualisation there is no single content wrapper to centre.
        <Box className="mx-auto w-full max-w-[820px]">
          <Message
            msg={item}
            liveThinking={originalIndex === liveThinkingIndex}
            elapsedSince={originalIndex === liveElapsedIndex ? counterSince : null}
            isNewest={originalIndex === lastRenderIndex}
            liveCompaction={originalIndex === liveCompactionIndex ? liveCompaction : null}
            onRewind={live && canRewind(item) ? live.onRewind : undefined}
            onRetry={live && originalIndex === retryAt ? live.onRetry : undefined}
            onEdit={originalIndex === retryAt && isContextFailure(item) ? onEdit : undefined}
            noteOnCard={notesOnCards.has(originalIndex)}
          />
          {reviewsAt.get(originalIndex)?.map((review) => (
            <Box key={review.id} className="px-4">
              <RunReviewCard review={review} />
            </Box>
          ))}
        </Box>
      );
    },
    [lastRenderIndex, liveThinkingIndex, liveElapsedIndex, counterSince, liveCompactionIndex, liveCompaction, live, retryAt, onEdit, reviewsAt, notesOnCards],
  );

  if (!conversation) return null;

  return (
    <FlatList
      testID={testID}
      ref={listRef}
      className="flex-1"
      // A message's own buttons (Rewind, Retry, Edit message) answer the
      // first tap while the keyboard is up, as it is after every send on a
      // phone; a tap anywhere else still closes the keyboard.
      keyboardShouldPersistTaps="handled"
      inverted
      data={data}
      keyExtractor={(item, index) => item.id ?? String(index)}
      renderItem={renderItem}
      // Inverted, so the header renders at the visual bottom — directly below
      // the newest message, which is where the typing indicator belongs.
      ListHeaderComponent={
        stageCard || promptCache || showTyping ? (
          <Box className="mx-auto w-full max-w-[820px]">
            {stageCard ? <ContextStageCard card={stageCard} /> : null}
            {pending && promptCache ? <PromptCacheCard status={promptCache} /> : null}
            {showTyping && counterSince !== null ? (
              <TypingIndicator
                loadingModel={loadingModel}
                queuePosition={queuePosition}
                promptStats={promptStats}
                since={counterSince}
                model={model}
                label={statusText}
              />
            ) : null}
          </Box>
        ) : null
      }
      // Inverted, so the footer is the visual top — above the oldest loaded
      // message, which is where older history arrives. Reaching it loads the
      // next page by itself; the button is for when there was nothing to
      // scroll (a short page) and for anyone who prefers to ask.
      ListFooterComponent={
        history?.hasOlder ? (
          <Box className="mx-auto w-full max-w-[820px] items-center py-3">
            {history.loadingOlder ? (
              <Spinner testID="chat.history.loadingOlder" size="small" />
            ) : (
              <Pressable
                testID="chat.history.loadOlder"
                onPress={history.loadOlder}
                disabled={!reachable}
                className={`rounded-full bg-muted px-3 py-1.5 web:hover:bg-muted/80 ${reachable ? '' : 'opacity-50'}`}
              >
                <Text size="xs" className="text-muted-foreground">
                  Load earlier messages
                </Text>
              </Pressable>
            )}
          </Box>
        ) : null
      }
      // An older page is a request: scrolling to the top while the server is
      // unreachable would only fail, quietly, over and over.
      onEndReached={history?.hasOlder && !history.loadingOlder && reachable ? history.loadOlder : undefined}
      onEndReachedThreshold={0.5}
      contentContainerStyle={{ paddingVertical: CONTENT_PADDING }}
      onScroll={handleScroll}
      onScrollBeginDrag={() => {
        userDraggingRef.current = true;
      }}
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollEnd={handleMomentumScrollEnd}
      onContentSizeChange={handleContentSizeChange}
      scrollEventThrottle={100}
      // Messages vary enormously in height, so keep a generous window: too
      // aggressive a setting blanks large items while scrolling past them.
      initialNumToRender={12}
      maxToRenderPerBatch={8}
      windowSize={11}
    />
  );
}
