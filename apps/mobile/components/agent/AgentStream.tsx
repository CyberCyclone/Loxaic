import type { PromptCacheStatus, PromptStats, ReviewMode, RunReview } from '@loxaic/api-client';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Box } from '@/components/ui/box';
import type { StageCard } from '@/lib/stageCard';
import { MessageList, type MessageActions, type MessageHistory } from '@/components/chat/MessageList';
import { RunHeader } from './RunHeader';
import { ModeSwitch } from './ModeSwitch';
import { PlanningBanner } from './PlanningBanner';
import { WaitBar } from './WaitBar';
import { ReviewStatus } from '@/components/chat/ReviewStatus';
import type { Conversation, AgentMode } from '@/lib/types';
import type { RunState } from '@/hooks/useAgentSession';
import type { WaitView } from '@/hooks/usePermissionChecks';
import { reviewLineMode } from '@/lib/progressReview';
import { ToolCardStatesContext } from '@/components/chat/ToolCardStates';
import type { ToolCardState } from '@/lib/runPhase';

interface AgentStreamProps {
  run: Conversation | null;
  state: RunState;
  mode: AgentMode;
  /** Choosing the mode (#266) — the control moved from the composer's chip
   * row into the header (and this screen's empty state). */
  onModeChange: (mode: AgentMode) => void;
  iteration: { n: number } | null;
  loadingModel?: boolean;
  promptStats?: PromptStats | null;
  queuePosition?: number | null;
  responseStartedAt?: number | null;
  /** What the run, or one of its sub-agents, is asking or could be answered
   * about, and what can be done — see `usePermissionChecks`. */
  wait: WaitView | null;
  /** A progress review of the run under way, and how; null when none is. */
  reviewing?: ReviewMode | null;
  /** The run's progress reviews, as cards in the thread — see MessageList. */
  reviews?: readonly RunReview[];
  /** Scroll-back through older history — see MessageList. */
  history?: MessageHistory | null;
  /** The latest step of a context-stage switch in this run. */
  stageCard?: StageCard | null;
  /** A saved KV cache going back in before the reply. */
  promptCache?: PromptCacheStatus | null;
  /** Rewind and Retry — see MessageList. */
  actions?: MessageActions | null;
  /** The typing indicator's words, and each call's card state, from
   * `threadRunView` — the same decision chat makes. */
  statusText?: string;
  cardStates?: ReadonlyMap<string, ToolCardState> | null;
}

export function AgentStream({
  run,
  state,
  mode,
  onModeChange,
  iteration,
  loadingModel,
  promptStats,
  queuePosition,
  responseStartedAt,
  wait,
  reviewing = null,
  reviews,
  history,
  stageCard,
  promptCache,
  actions = null,
  statusText,
  cardStates = null,
}: AgentStreamProps) {
  if (!run) {
    return (
      <VStack className="flex-1 items-center justify-center px-8">
        <Text className="text-center text-muted-foreground">
          Start a new agent run — describe what you want done, and it'll work in an isolated sandbox.
        </Text>
        {/* The mode of the *first* message has to be choosable before any run
            exists, and RunHeader — where the control lives now — only renders
            for one. Without this the chip row's removal would leave no way to
            start a run in Planning or Auto at all. */}
        <Box className="mt-4">
          <ModeSwitch mode={mode} onChange={onModeChange} />
        </Box>
      </VStack>
    );
  }

  return (
    <VStack className="flex-1">
      <RunHeader
        state={state}
        mode={mode}
        onModeChange={onModeChange}
        iteration={iteration}
        queuePosition={queuePosition}
      />
      <Box className="flex-1">
        <ToolCardStatesContext.Provider value={cardStates}>
        <MessageList
          conversation={run}
          responseStartedAt={responseStartedAt}
          loadingModel={loadingModel}
          promptStats={promptStats}
          queuePosition={queuePosition}
          history={history}
          stageCard={stageCard}
          promptCache={promptCache}
          actions={actions}
          reviews={reviews}
          statusText={statusText}
        />
        </ToolCardStatesContext.Provider>
      </Box>
      {mode === 'planning' && <PlanningBanner />}
      <WaitBar view={wait} selectorMode={mode} />
      {/* Only for a review an older server sent no card for: the card in the
          thread says it otherwise. */}
      <ReviewStatus mode={reviewLineMode(reviewing, reviews)} />
    </VStack>
  );
}
