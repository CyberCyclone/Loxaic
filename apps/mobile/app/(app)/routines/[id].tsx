import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { MessagesSquare, Play } from 'lucide-react-native';
import { getRoutineConversations, getRoutines, isUnreachableError, runRoutineNow, type Routine } from '@loxaic/api-client';
import { setUnreadMarks } from '@/hooks/useUnread';
import { marksFromList } from '@/lib/unreadStore';
import { describeRequestError, disconnectedCopy, showsDisconnected, useConnection } from '@/lib/connection';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { Button, ButtonText, ButtonIcon } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { MainHeader } from '@/components/shell/MainHeader';
import { useShell } from '@/components/shell/AppShell';
import { ThreadList } from '@/components/chat/ThreadList';
import { MessageList } from '@/components/chat/MessageList';
import { CHAT_APPROVAL_IDS } from '@/components/agent/ToolApprovalSheet';
import { PermissionBar } from '@/components/agent/PermissionBar';
import { ModeSwitch } from '@/components/agent/ModeSwitch';
import { RunStatusLine } from '@/components/chat/RunStatusLine';
import { ToolCardStatesContext } from '@/components/chat/ToolCardStates';
import { threadRunView } from '@/lib/runPhase';
import { ReviewStatus } from '@/components/chat/ReviewStatus';
import { LocationPrompt } from '@/components/chat/LocationPrompt';
import { deviceRequestKey } from '@/lib/deviceRequest';
import { approvalKey } from '@/lib/pendingWaits';
import { DeleteConversationModal } from '@/components/chat/DeleteConversationModal';
import { NoRoomModal } from '@/components/chat/NoRoomModal';
import { RewindModal } from '@/components/chat/RewindModal';
import { useSkills } from '@/hooks/useSkills';
import { useRewindRetry, type ComposerSeed } from '@/hooks/useRewindRetry';
import { Composer } from '@/components/composer/Composer';
import { useChatSession, toConversation, type ChatScope } from '@/hooks/useChatSession';
import { useModels } from '@/hooks/useModels';
import { useContextUsage } from '@/hooks/useContextUsage';
import { useServerConfig } from '@/hooks/useServerConfig';
import { useSession } from '@/lib/session';
import { useToastHelper } from '@/hooks/useToastHelper';
import { useMcpSwitches } from '@/hooks/useMcpSwitches';
import { useSubAgents } from '@/hooks/useSubAgents';
import { useRunReviews } from '@/hooks/useRunReviews';
import { RunReviewContext } from '@/components/chat/RunReviewContext';
import { RunReviewPanel } from '@/components/chat/RunReviewPanel';
import { reviewLineMode } from '@/lib/progressReview';
import { ConversationMenu } from '@/components/chat/ConversationMenu';
import { SubAgentContext } from '@/components/subagents/SubAgentContext';
import { SubAgentPanel } from '@/components/subagents/SubAgentPanel';
import { SubAgentsList } from '@/components/subagents/SubAgentsList';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { humanizeCron } from '@/lib/fixtures/routines';
import { runStatusIsError, runStatusLabel, runTimeLabel } from '@/lib/routineRuns';
import { routineRecordCheck, rowsNoLongerLive } from '@/lib/runWatch';
import { canEdit, type Conversation } from '@/lib/types';

/**
 * One routine's chats — #179.
 *
 * Opening a routine lands on its last run, with the ordinary composer to carry
 * the conversation on from there, and the messages icon opens a history list
 * holding this routine's chats and no others. Everything below the surface is
 * the Chat screen's own machinery, reached through `useChatSession`'s scope
 * parameter: one socket, one set of streaming, approval and check-in handling.
 *
 * What this screen does *not* offer is as deliberate as what it does. There is
 * no model picker — the routine's model is the only one its chats ever use,
 * and it is chosen in one place, the routine's own form. There is no new-chat
 * button: a routine's chats exist because its runs created them, so the same
 * corner offers Run now instead.
 */
/** A routine chat's modes, as a chat's: no Planning. */
const ROUTINE_CHAT_MODES = ['manual', 'auto'] as const;

export default function RoutineChatScreen() {
  const connection = useConnection();
  const router = useRouter();
  const shell = useShell();
  const { token, isAdmin } = useSession();
  const breakpoint = useBreakpoint();
  const { showToast } = useToastHelper();
  const { config } = useServerConfig();
  const { getName, getWindow, isKnown } = useModels(token);

  const params = useLocalSearchParams<{ id: string; c?: string; history?: string }>();
  const routineId = params.id;

  const [routine, setRoutine] = useState<Routine | null>(null);
  const [routineLoaded, setRoutineLoaded] = useState(false);
  /** The routine could not be asked about — not the same as it being gone,
   * which is what this screen used to say whenever the server was
   * unreachable. Asked again once the server answers. */
  const [routineUnknown, setRoutineUnknown] = useState(false);
  const [routineAttempt, setRoutineAttempt] = useState(0);
  const reachable = connection === 'online';
  useEffect(() => {
    if (reachable && routineUnknown) setRoutineAttempt((n) => n + 1);
  }, [reachable, routineUnknown]);
  const [threadListOpen, setThreadListOpen] = useState(params.history === '1');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  /** Each run's status and start time, by conversation id — every chat this
   * routine makes carries the same title, so this is what tells the rows
   * apart. */
  // `Partial<Record<…>>` rather than `Record<…>`: a lookup really can miss —
  // a conversation added optimistically, or one whose run row the list has
  // not caught up with — and the plain form lies about that.
  const [runMeta, setRunMeta] = useState<Partial<Record<string, { status: string; startedAt: string }>>>({});

  // There is no single-routine route, and adding one to answer "what is this
  // called" is not worth a round trip the list already makes.
  useEffect(() => {
    let cancelled = false;
    if (!token) return;
    getRoutines()
      .then((rows) => {
        if (cancelled) return;
        setRoutine(rows.find((r) => r.id === routineId) ?? null);
        setRoutineUnknown(false);
      })
      .catch((err: unknown) => {
        if (!cancelled) setRoutineUnknown(isUnreachableError(err));
      })
      .finally(() => {
        if (!cancelled) setRoutineLoaded(true);
      });
    return () => { cancelled = true; };
  }, [token, routineId, routineAttempt]);

  /**
   * This session is over one routine's chats.
   *
   * Recreated only when the routine changes — the hook reads it through a ref,
   * so a new object on every render would be harmless, but a stable one keeps
   * that obvious rather than incidental.
   */
  const scope = useMemo<ChatScope>(
    () => ({
      list: async () => {
        const rows = await getRoutineConversations(routineId);
        // The list is where each row's dot comes from (lib/unreadStore.ts).
        setUnreadMarks(marksFromList(rows));
        // Kept beside the list rather than folded into `Conversation`: the run
        // is a fact about this screen's rows, not about a conversation.
        setRunMeta(
          Object.fromEntries(rows.map((r) => [r.id, { status: r.run.status, startedAt: r.run.startedAt }])),
        );
        return rows.map(toConversation);
      },
      kind: 'routine',
      // A routine's chats come from its runs. Sending with nothing open would
      // open an ordinary chat conversation from this screen.
      allowCreate: false,
      // Deliberately not cached: these would take eviction slots from the
      // user's own threads, and the Chat surface's list write prunes anything
      // it does not recognise.
      cache: false,
      initialActiveId: params.c ?? null,
    }),
    [routineId, params.c],
  );

  const {
    conversations,
    listLoaded,
    refreshList,
    activeId,
    activeConv,
    setActiveId,
    streaming,
    stopping,
    runStatus,
    loadingModel,
    promptStats,
    promptCache,
    queuePosition,
    responseStartedAt,
    pendingApproval,
    checking,
    restoring,
    mode,
    handleModeChange,
    pendingDevice,
    locationAction,
    answerLocation,
    reviewing,
    handleSend,
    handleRetry,
    applyLocalRewind,
    handleStop,
    handleCommand,
    handleApprove,
    handleDeny,
    handleAllowAlways,
    handleDelete,
    history,
    noRoom,
    dismissNoRoom,
    subAgents: subAgentState,
    runReviews: runReviewState,
  } = useChatSession(token, undefined, scope);
  // What the "/" palette offers here, most-used first (#283).
  const { skills, noteUsed: noteSkillUsed } = useSkills(activeId, streaming);
  // A routine's run may hand work to sub-agents, like the agent's — see
  // agent.tsx. A routine's chats belong to their owner alone, so whoever is
  // looking at one may stop its sub-agents and answer them.
  const subAgents = useSubAgents(subAgentState, activeConv?.id ?? null, activeConv !== null);
  const childApproval = pendingApproval ? null : subAgents.approvalChild;
  // The chat's progress reviews: their cards, the panel one opens, and those
  // of the sub-agent whose panel is open.
  const runReviews = useRunReviews(runReviewState, activeConv?.id ?? null, subAgents.panel.view?.conversation_id ?? null);
  // The approval is a bar in the page, under any sheet that is open, so a
  // sheet gives way to the run's own approval. A sub-agent's waits while its
  // panel is open: the question is in the panel's footer then.
  const sheetOpen = subAgents.listOpen || subAgents.panel.view !== null || runReviews.sheetOpen;
  const shownApproval = pendingApproval ?? (sheetOpen ? null : (childApproval?.approval ?? null));
  const closeSubAgentPanel = subAgents.panel.close;
  const closeSubAgentList = subAgents.closeList;
  const closeReviewPanel = runReviews.panel.close;
  useEffect(() => {
    if (pendingApproval && sheetOpen) {
      closeSubAgentPanel();
      closeSubAgentList();
      closeReviewPanel();
    }
  }, [pendingApproval, sheetOpen, closeSubAgentPanel, closeSubAgentList, closeReviewPanel]);
  // A routine's chats exist only because a run made them, so there is never
  // a first send to carry choices on: every switch here is a PATCH.
  const mcp = useMcpSwitches(token, activeConv?.id ?? null, 'routine');
  // Puts an unsent message back in the message box (a no-room refusal).
  const [composerSeed, setComposerSeed] = useState<ComposerSeed | null>(null);

  // The routine's model, and only it: the server serves every send in one of
  // these conversations on the routine's model whatever the client names, so
  // offering a picker here would be a control that does nothing.
  const model = routine?.model ?? activeConv?.model ?? '';
  const modelName = model ? (isKnown(model) ? getName(model) : model) : 'No model';
  const context = useContextUsage(activeConv?.msgs, model ? getWindow(model) : null);

  // Rewind and Retry — see chat.tsx. A retry here is answered on the
  // routine's model, which the server enforces whatever is named.
  const rewind = useRewindRetry({
    conversationId: activeConv?.id ?? null,
    messages: activeConv?.msgs,
    olderUnloaded: history?.hasOlder ?? false,
    enabled: !showsDisconnected(connection),
    retry: () => handleRetry(model),
    continueRun: () => handleRetry(model, { continue: true }),
    applyLocalRewind,
    onSeed: setComposerSeed,
  });

  /** The schedule in words, or null when `humanizeCron` had none to give and
   * handed back the raw expression. */
  const schedule = (() => {
    if (!routine) return null;
    const human = humanizeCron(routine.cron);
    return human === routine.cron ? null : human;
  })();

  // What the run is doing or waiting for, and each call's card — the same
  // decision chat makes (lib/runPhase.ts).
  const runView = useMemo(
    () =>
      threadRunView({
        msgs: activeConv?.msgs ?? [],
        live: streaming,
        stopping,
        reachable,
        approval: shownApproval,
        approvalFromSubAgent: !pendingApproval && shownApproval !== null,
        location: pendingDevice
          ? locationAction === 'prompt'
            ? 'ask'
            : locationAction === 'waitingForOther'
              ? 'other'
              : null
          : null,
        restoring,
        checking,
        queuePosition,
        loadingModel,
        reviewPaused: reviewing === 'paused',
        subagentsRunning: subAgents.running,
      }),
    [activeConv?.msgs, streaming, stopping, reachable, shownApproval, pendingApproval, pendingDevice, locationAction, restoring, checking, queuePosition, loadingModel, reviewing, subAgents.running],
  );
  const approvalReason = pendingApproval
    ? activeConv?.msgs.find((m) => m.tools?.some((t) => t.callId === pendingApproval.callId))?.text
    : undefined;

  const startRun = useCallback(async () => {
    setStarting(true);
    try {
      const run = await runRoutineNow(routineId);
      await refreshList();
      // The server answers non-2xx when no run was created, so this should
      // always hold — but an older server said `200 {ok: true}` for that, and
      // `setActiveId(undefined)` then blanked a screen `refreshList` had just
      // filled, showing "hasn't run yet" over a full history with nothing
      // saying the run never started.
      if (!run.conversationId) {
        showToast('The run could not be started. Try again.', 4000);
        return;
      }
      // Straight into the run that was just started — that is what pressing
      // it meant.
      setActiveId(run.conversationId);
      setThreadListOpen(false);
    } catch (err) {
      showToast(`Could not run: ${describeRequestError(err, 'something went wrong')}`, 4000);
    } finally {
      setStarting(false);
    }
  }, [routineId, refreshList, setActiveId, showToast]);

  const handleRunCommand = useCallback(
    (name: string, args: string) => {
      const cmd = skills.find((s) => s.name === name);
      // `/compact` earns its place here: a routine that runs every hour and is
      // then talked to builds exactly the long conversation it is for.
      if (cmd?.requiresConversation && !activeId) {
        showToast('Run this routine first — there is no chat to act on yet');
        return;
      }
      handleCommand(name, args, model);
    },
    [activeId, model, handleCommand, showToast, skills],
  );

  // A row's recorded status is read when the list is fetched, so one fetched
  // during a run says "running" after it ends. When a live badge goes away the
  // list is fetched again, and asked again (a few times, a second apart) while
  // the record still lags: the run's terminal status is written just after
  // the run lets go of the conversation, so the first fetch can miss it. Until
  // the record catches up the row shows no recorded status, never a false
  // "Running" (#282).
  const [endingRuns, setEndingRuns] = useState<ReadonlySet<string>>(new Set());
  const liveRowsRef = useRef<string[]>([]);
  const recheckRef = useRef(0);
  // `runStatus` is a new object every render; the effects key on which rows
  // are live, or a streamed token would restart the recheck timer each time.
  const runStatusRef = useRef(runStatus);
  runStatusRef.current = runStatus;
  const liveKey = Object.keys(runStatus).sort().join(',');
  useEffect(() => {
    const live = runStatusRef.current;
    const ended = rowsNoLongerLive(liveRowsRef.current, live);
    liveRowsRef.current = Object.keys(live);
    if (ended.length === 0) return;
    setEndingRuns((prev) => new Set([...prev, ...ended]));
    recheckRef.current = 0;
    void refreshList();
  }, [liveKey, refreshList]);
  useEffect(() => {
    if (endingRuns.size === 0) return;
    const { settled, stale } = routineRecordCheck(endingRuns, runMeta, runStatusRef.current);
    if (settled.length > 0) {
      setEndingRuns((prev) => new Set([...prev].filter((id) => !settled.includes(id))));
      return;
    }
    if (stale.length === 0 || recheckRef.current >= 5) return;
    const timer = setTimeout(() => {
      recheckRef.current++;
      void refreshList();
    }, 1000);
    return () => { clearTimeout(timer); };
  }, [endingRuns, runMeta, liveKey, refreshList]);

  const rowMeta = useCallback(
    (c: Conversation) => {
      const meta = runMeta[c.id];
      if (!meta) return null;
      const stale = meta.status === 'running' && endingRuns.has(c.id);
      // Every chat here is named after the routine, which is also this
      // panel's heading — so the run itself is what distinguishes one row
      // from the next, and it leads.
      return {
        title: `Run · ${runTimeLabel(meta.startedAt)}`,
        badge: stale ? null : runStatusLabel(meta.status),
        danger: runStatusIsError(meta.status),
        time: '',
      };
    },
    [runMeta, endingRuns],
  );

  const threadList = (
    <ThreadList
      title={routine?.name ?? 'Routine'}
      conversations={conversations}
      activeId={activeId}
      onSelect={(id) => {
        setActiveId(id);
        setThreadListOpen(false);
      }}
      newAction={{
        icon: Play,
        testID: 'threadList.runNow',
        label: 'Run now',
        disabled: starting || !reachable,
        onPress: () => { void startRun(); },
      }}
      // No fork and no rename: a forked run belongs to no routine, and these
      // chats are named after the routine rather than by their owner.
      onDelete={(id) => { setDeletingId(id); }}
      rowMeta={rowMeta}
      // The live run state outranks the recorded one while a run is going;
      // the record is fetched again when it ends (above) (#282).
      runStatus={runStatus}
    />
  );

  const deletingConv = conversations.find((c) => c.id === deletingId) ?? null;

  if (routineLoaded && !routine && !routineUnknown) {
    return (
      <VStack className="h-full flex-1">
        <MainHeader
          title="Routine"
          onBack={() => { router.replace('/routines'); }}
          backTestID="routineChat.back"
        />
        <Box testID="routineChat.notFound" className="flex-1 items-center justify-center p-6">
          <Text className="mb-2 text-center text-foreground">This routine is gone</Text>
          <Text size="sm" className="mb-4 text-center text-muted-foreground">
            It was deleted, along with its chats.
          </Text>
          <Button size="sm" className="bg-primary" onPress={() => { router.replace('/routines'); }}>
            <ButtonText className="text-primary-foreground">Back to routines</ButtonText>
          </Button>
        </Box>
      </VStack>
    );
  }

  return (
    <HStack className="h-full flex-1">
      {breakpoint === 'wide' && threadList}

      {/* No "choose a model": a routine's chats run on the routine's model. */}
      <RewindModal dialog={rewind.dialog} onConfirm={rewind.confirm} onCancel={rewind.cancel} />

      <NoRoomModal
        notice={noRoom}
        isAdmin={isAdmin}
        onClose={() => {
          if (noRoom?.text) setComposerSeed({ token: Date.now(), text: noRoom.text });
          dismissNoRoom();
        }}
        onManage={() => { shell.openSettings('hostModels'); }}
      />
      <DeleteConversationModal
        title={deletingConv?.title ?? null}
        area="chat"
        retentionDays={config ? config.deletedChatRetentionDays : undefined}
        onCancel={() => { setDeletingId(null); }}
        onConfirm={() => {
          const id = deletingId;
          setDeletingId(null);
          if (id) void handleDelete(id);
        }}
      />

      <VStack className="h-full flex-1">
        <MainHeader
          title={routine?.name ?? 'Routine'}
          subtitle={routine ? [schedule, modelName].filter(Boolean).join(' · ') : undefined}
          // Back rather than the sidebar menu: this screen was arrived at from
          // the routines list, and going back there is what the issue asks for
          // ("go back to the routines list, and select that routine").
          onBack={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/routines');
          }}
          backTestID="routineChat.back"
          right={
            <HStack space="xs" className="items-center">
              {/* This chat's run, as a chat's switch: the routine's own mode
                  (its editor) is what each scheduled run starts in. Only
                  for someone who can send here, as on a chat. */}
              {activeConv && canEdit(activeConv) && (
                <ModeSwitch modes={ROUTINE_CHAT_MODES} testIDBase="routineChat.mode" mode={mode} onChange={(next) => { handleModeChange(next); }} />
              )}
              {breakpoint !== 'wide' && (
                <Pressable
                  testID="routineChat.threadList.toggle"
                  onPress={() => { setThreadListOpen(true); }}
                  className="rounded-sm p-1.5 web:hover:bg-muted/50"
                >
                  <Icon as={MessagesSquare} size="sm" className="text-foreground" />
                </Pressable>
              )}
              {/* The ⋮ here holds one thing: this chat's sub-agents. Deleting
                  a routine's chat stays where it was, in its history list. */}
              {activeConv && (
                <ConversationMenu
                  area="routineChat"
                  subAgents={{ open: subAgents.openList, running: subAgents.running }}
                />
              )}
            </HStack>
          }
        />
        <KeyboardAvoidingView
          style={{ flex: 1 }}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
        >
          {activeConv ? (
            <SubAgentContext.Provider value={subAgents.ui}>
            <RunReviewContext.Provider value={runReviews.ui}>
            <ToolCardStatesContext.Provider value={runView.cards}>
              <MessageList
                conversation={activeConv}
                responseStartedAt={responseStartedAt}
                loadingModel={loadingModel}
                promptStats={promptStats}
                promptCache={promptCache}
                queuePosition={queuePosition}
                model={model ? modelName : undefined}
                history={history}
                actions={rewind.actions}
                reviews={runReviews.list}
                statusText={runView.phase?.text}
              />
            </ToolCardStatesContext.Provider>
            </RunReviewContext.Provider>
            </SubAgentContext.Provider>
          ) : !listLoaded ? (
            <Box className="flex-1 items-center justify-center">
              <Spinner />
            </Box>
          ) : (
            // Never run. There is no conversation to show and none to create
            // by typing, so the only thing on offer is the thing that makes
            // one.
            <Box testID="routineChat.empty" className="flex-1 items-center justify-center p-6">
              <Text className="mb-2 text-center text-foreground">This routine hasn&apos;t run yet</Text>
              <Text size="sm" className="mb-4 text-center text-muted-foreground">
                {/* `humanizeCron` returns the raw expression for anything it
                    does not recognise, and "It runs 0 4 1 1 *" is worse than
                    not mentioning the schedule at all — so the sentence is
                    only offered when there is a human one to offer. */}
                {schedule ? `Its schedule is ${schedule}. ` : ''}
                Each run starts its own chat, which you can read and carry on here.
              </Text>
              <Button
                testID="routineChat.empty.runNow"
                size="sm"
                className="bg-primary"
                isDisabled={starting || !reachable}
                onPress={() => { void startRun(); }}
              >
                <ButtonIcon as={Play} className="text-primary-foreground" />
                <ButtonText className="text-primary-foreground">Run now</ButtonText>
              </Button>
            </Box>
          )}
          <ReviewStatus mode={reviewLineMode(reviewing, runReviews.list)} />
          {/* What the run is doing or waiting for, for as long as it goes. */}
          <RunStatusLine view={runView.phase} />
          {/* The run's own question, or a sub-agent's, saying which asks. */}
          {shownApproval ? (
            <PermissionBar
              key={approvalKey(shownApproval)}
              testIDBase="chat.approval"
              ids={CHAT_APPROVAL_IDS}
              denyLabel="Reject"
              tool={shownApproval.tool}
              args={shownApproval.args}
              deadline={shownApproval.deadline}
              source={pendingApproval ? undefined : childApproval?.description}
              reason={pendingApproval ? approvalReason : childApproval ? `Sub-agent task: ${childApproval.description}` : undefined}
              mode={shownApproval.mode}
              granterUserId={shownApproval.granterUserId}
              rules={shownApproval.rules}
              check={shownApproval.check}
              answering={shownApproval.answeringAt !== undefined}
              onAllow={() => {
                if (pendingApproval) handleApprove(pendingApproval.callId);
                else if (childApproval) subAgents.answer(childApproval.conversation_id, true);
              }}
              onAllowAlways={() => {
                if (pendingApproval) handleAllowAlways(pendingApproval.callId);
                else if (childApproval) subAgents.answer(childApproval.conversation_id, true, true);
              }}
              onDeny={() => {
                if (pendingApproval) handleDeny(pendingApproval.callId);
                else if (childApproval) subAgents.answer(childApproval.conversation_id, false);
              }}
            />
          ) : null}
          {/* A follow-up here is a chat run, which can ask for the location. */}
          {pendingDevice ? (
            <LocationPrompt key={deviceRequestKey(pendingDevice)} pending={pendingDevice} action={locationAction} onAnswer={answerLocation} />
          ) : null}
          {activeConv && (
            <Composer
              onSend={(text, attachments) => { handleSend(text, model, attachments); }}
              onStop={handleStop}
              stopping={stopping}
              streaming={streaming}
              modelName={modelName}
              context={context}
              // No picker: this conversation runs on the routine's model, and
              // the server enforces that regardless of what a client sends.
              // Changing it is done once, in the routine's own form.
              onOpenModelModal={() => {
                showToast('This chat runs on the routine’s model — change it by editing the routine');
              }}
              skills={skills}
              onSkillUsed={noteSkillUsed}
              onRunCommand={handleRunCommand}
              commandSeed={composerSeed}
              mcp={mcp}
              readOnlyReason={
                !showsDisconnected(connection)
                  ? null
                  : disconnectedCopy(connection).readOnly('conversation')
              }
            />
          )}
        </KeyboardAvoidingView>
      </VStack>

      {breakpoint !== 'wide' && threadListOpen && (
        <>
          <Pressable onPress={() => { setThreadListOpen(false); }} className="absolute inset-0 bg-black/40" />
          <Box className="absolute bottom-0 right-0 top-0 shadow-lg">{threadList}</Box>
        </>
      )}

      <SubAgentsList
        open={subAgents.listOpen}
        subAgents={subAgents.listed}
        unavailable={subAgents.listUnavailable}
        onRetry={subAgents.retryList}
        isStopping={subAgents.isStopping}
        onOpen={subAgents.openFromList}
        onClose={subAgents.closeList}
      />
      <SubAgentPanel
        view={subAgents.panel.view}
        transcript={subAgents.panel.transcript}
        stopping={subAgents.panel.stopping}
        canAct={subAgents.ui.canAct}
        onStop={subAgents.panel.stop}
        onAllow={subAgents.panel.allow}
        onDeny={subAgents.panel.deny}
        onClose={subAgents.panel.close}
        reviews={runReviews.childList}
      />
      <RunReviewPanel
        review={runReviews.panel.review}
        detail={runReviews.panel.detail}
        onRetry={runReviews.panel.retry}
        onClose={runReviews.panel.close}
      />
    </HStack>
  );
}
