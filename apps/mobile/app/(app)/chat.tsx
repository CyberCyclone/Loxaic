import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform } from 'react-native';
import { MessagesSquare } from 'lucide-react-native';
import type { McpOverrides, ThinkingLevel } from '@loxaic/types';
import { disconnectedCopy, requireServer, showsDisconnected, useConnection, useServerReachable } from '@/lib/connection';
import { Box } from '@/components/ui/box';
import { HStack } from '@/components/ui/hstack';
import { VStack } from '@/components/ui/vstack';
import { Pressable } from '@/components/ui/pressable';
import { Icon } from '@/components/ui/icon';
import { MainHeader } from '@/components/shell/MainHeader';
import { consumePendingOpen, onRequestOpen, useShell } from '@/components/shell/AppShell';
import { markReadOnServer, useUnread } from '@/hooks/useUnread';
import { ThreadList } from '@/components/chat/ThreadList';
import { MessageList } from '@/components/chat/MessageList';
import { FavouriteQuestions } from '@/components/chat/FavouriteQuestions';
import { LocationPrompt } from '@/components/chat/LocationPrompt';
import { deviceRequestKey } from '@/lib/deviceRequest';
import { CHAT_APPROVAL_IDS } from '@/components/agent/ToolApprovalSheet';
import { ModeSwitch } from '@/components/agent/ModeSwitch';
import { WaitBar } from '@/components/agent/WaitBar';
import { ChangeCheckSheet } from '@/components/agent/ChangeCheckSheet';
import { SubAgentPanel } from '@/components/subagents/SubAgentPanel';
import { usePermissionChecks } from '@/hooks/usePermissionChecks';
import { useSubAgents } from '@/hooks/useSubAgents';
import { RunStatusLine } from '@/components/chat/RunStatusLine';
import { ToolCardStatesContext } from '@/components/chat/ToolCardStates';
import { threadRunView } from '@/lib/runPhase';
import { ReviewStatus } from '@/components/chat/ReviewStatus';
import { useRunReviews } from '@/hooks/useRunReviews';
import { RunReviewContext } from '@/components/chat/RunReviewContext';
import { RunReviewPanel } from '@/components/chat/RunReviewPanel';
import { reviewLineMode } from '@/lib/progressReview';
import { Composer } from '@/components/composer/Composer';
import { ModelModal } from '@/components/settings/ModelModal';
import { useSkills } from '@/hooks/useSkills';
import { compactRequest } from '@/lib/skillPalette';
import { useChatSession } from '@/hooks/useChatSession';
import { useModels } from '@/hooks/useModels';
import { useRecentModels } from '@/hooks/useRecentModels';
import { pickSelectedModel } from '@/lib/selectModel';
import { useContextUsage } from '@/hooks/useContextUsage';
import { canEdit, isOwner } from '@/lib/types';
import { ShareModal } from '@/components/chat/ShareModal';
import { ConversationMenu } from '@/components/chat/ConversationMenu';
import { DeleteConversationModal } from '@/components/chat/DeleteConversationModal';
import { NoRoomModal } from '@/components/chat/NoRoomModal';
import { RenameConversationModal } from '@/components/chat/RenameConversationModal';
import { RewindModal } from '@/components/chat/RewindModal';
import { useRewindRetry, type ComposerSeed } from '@/hooks/useRewindRetry';
import { isServerConvId } from '@/lib/streamMessages';
import { usePromptCache } from '@/hooks/usePromptCache';
import { PromptCacheBanner } from '@/components/chat/PromptCacheBanner';
import { useServerConfig } from '@/hooks/useServerConfig';
import { useSession } from '@/lib/session';
import { useThinkingChoice } from '@/hooks/useThinkingChoice';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useToastHelper } from '@/hooks/useToastHelper';
import { useMcpSwitches } from '@/hooks/useMcpSwitches';
import { useRunLimits } from '@/hooks/useRunLimits';
import type { RunLimitsLink } from '@/lib/runLimits';
import { useContextStages } from '@/hooks/useContextStages';
import { ContextStageModal } from '@/components/context/ContextStageModal';
import { ContextSettingsSheet } from '@/components/context/ContextSettingsSheet';
import { formatWindow } from '@/lib/contextStages';

/** A chat's modes: no Planning, which is the agent's alone. */
const CHAT_MODES = ['manual', 'auto'] as const;

export default function ChatScreen() {
  const connection = useConnection();
  const shell = useShell();
  const { token, isAdmin } = useSession();
  const breakpoint = useBreakpoint();
  const pendingMcpRef = useRef<McpOverrides | undefined>(undefined);
  const runLimitsRef = useRef<RunLimitsLink | null>(null);
  // The context stage chosen for a chat that does not exist yet; read by the
  // session at send time, like the MCP choices above.
  const pendingStageRef = useRef<number | undefined>(undefined);
  const thinkingRef = useRef<ThinkingLevel | undefined>(undefined);
  const {
    conversations,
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
    runReviews: runReviewState,
    handleSend,
    handleRetry,
    applyLocalRewind,
    handleStop,
    handleCommand,
    handleNewChat,
    handleApprove,
    handleDeny,
    handleAllowAlways,
    handleRetryCheck,
    subAgents: subAgentState,
    handleFork,
    handleDelete,
    handleRename,
    setConversationModel,
    history,
    noRoom,
    dismissNoRoom,
    returnedText,
    promotion,
    stageCard,
  } = useChatSession(token, () => { void refreshModels(); }, undefined, pendingMcpRef, pendingStageRef, thinkingRef, runLimitsRef, shell.newChatRequest !== null);
  // What the "/" palette offers here, most-used first (#283).
  // Which rows have activity this reader has not looked at (`hooks/useUnread.ts`).
  const unread = useUnread();
  const { skills, noteUsed: noteSkillUsed } = useSkills(activeId, streaming);
  // Read by the session at send time; see useChatSession's `pendingMcp`.
  const mcp = useMcpSwitches(token, activeId, 'chat', promotion);
  pendingMcpRef.current = mcp.pendingOverrides;
  const runLimits = useRunLimits(token, activeId, promotion, runLimitsRef);
  const { models, loading: modelsLoading, error: modelsError, refresh: refreshModels, defaultModel, getName, getChipLabel, getWindow, isKnown } =
    useModels(token);
  const { recentModels, refreshRecentModels, bumpRecentModel } = useRecentModels(token);
  const { showToast } = useToastHelper();

  const [pendingModel, setPendingModel] = useState<string | null>(null);
  const [modelModalOpen, setModelModalOpen] = useState(false);
  // Puts an unsent message back in the message box (a no-room refusal).
  const [composerSeed, setComposerSeed] = useState<ComposerSeed | null>(null);
  // A send the server never heard of comes back to the message box.
  useEffect(() => { if (returnedText) setComposerSeed(returnedText); }, [returnedText]);
  const [threadListOpen, setThreadListOpen] = useState(false);
  // The sidebar's New chat: taken whether this screen was already open or
  // has just mounted for it.
  const { newChatRequest, consumeNewChat } = shell;
  useEffect(() => {
    if (newChatRequest === null) return;
    handleNewChat();
    setThreadListOpen(false);
    consumeNewChat();
  }, [newChatRequest, consumeNewChat, handleNewChat]);
  // A notification's tap: the thread it named, whether this screen was already
  // open or has just mounted for it (`consumePendingOpen`, from AppShell).
  useEffect(
    () =>
      onRequestOpen((conversationId) => {
        setActiveId(conversationId);
        setThreadListOpen(false);
      }),
    [setActiveId],
  );
  useEffect(() => {
    const waiting = consumePendingOpen();
    if (waiting) setActiveId(waiting);
  }, [setActiveId]);
  const [sharingId, setSharingId] = useState<string | null>(null);
  // The row the rename dialog is open on, and the name it opened with. A
  // snapshot rather than a lookup on every render: a list refresh mid-edit
  // would otherwise rewrite what is being typed.
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  // Both entry points — the header's ⋮ and the thread list's Delete — set
  // this, so there is one dialog and one wording of what deleting does here.
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const { config } = useServerConfig();

  const prefModel = activeConv?.model;
  // See lib/selectModel.ts for the order, and for why "last used" applies only
  // to a conversation that does not exist yet.
  const selectedModel = pickSelectedModel({
    prefModel,
    hasConversation: Boolean(activeId),
    pendingModel,
    recentModels,
    modelsLoaded: models.length > 0,
    isKnown,
    defaultModelId: defaultModel?.id,
  });

  // The level every send carries, read by the session at send time.
  const thinking = useThinkingChoice({
    activeId,
    promotion,
    model: models.find((m) => m.id === selectedModel),
    modelsLoaded: models.length > 0,
  });
  thinkingRef.current = thinking.level;

  const context = useContextUsage(activeConv?.msgs, selectedModel ? getWindow(selectedModel) : null);

  // A reload that took this conversation's prompt cache, said before the
  // next message pays for it.
  const selectedInfo = models.find((m) => m.id === selectedModel);
  const cacheNotice = usePromptCache({
    conversationId: activeId && isServerConvId(activeId) ? activeId : null,
    model: selectedModel || undefined,
    modelName: selectedModel ? getName(selectedModel) : 'The model',
    running: streaming,
    modelKey: `${String(selectedInfo?.loaded)}|${String(selectedInfo?.loaded_context_tokens)}|${String(selectedInfo?.context_stage?.active)}`,
  });

  const readOnlyReason =
    activeConv && !canEdit(activeConv)
      ? 'This conversation is shared with you for viewing. You can read it as it happens, but not send.'
      : !showsDisconnected(connection)
        ? null
        : disconnectedCopy(connection).readOnly('conversation');

  // Rewind to a message, or answer the newest one again (#166): for someone
  // who can send here, while the server can be reached.
  const rewind = useRewindRetry({
    conversationId: activeId && isServerConvId(activeId) ? activeId : null,
    messages: activeConv?.msgs,
    olderUnloaded: history?.hasOlder ?? false,
    enabled: readOnlyReason === null,
    retry: () => {
      bumpRecentModel(selectedModel);
      return handleRetry(selectedModel);
    },
    continueRun: () => {
      bumpRecentModel(selectedModel);
      return handleRetry(selectedModel, { continue: true });
    },
    applyLocalRewind,
    onSeed: setComposerSeed,
  });

  // A host model with YaRN stages: the approaching-the-limit and step-down
  // modals, Context settings, and the stage chosen before a chat exists.
  const stages = useContextStages({
    token,
    model: selectedModel || undefined,
    models,
    conversationId: activeId,
    context,
    streaming,
    readOnly: readOnlyReason !== null,
    isAdmin,
    // The built-in compaction while /compact is still it; a person's own
    // /compact otherwise, as typing it would be (compactRequest).
    onCompact: () => {
      const request = compactRequest(skills);
      if (request.kind === 'command') handleRunCommand('compact', '');
      else handleSend(request.text, selectedModel);
    },
    refreshModels: () => { void refreshModels(); },
    stageCard,
    promotion,
  });
  pendingStageRef.current = stages.pendingStage;

  // The dialog's "reason" is whatever the model said alongside this call —
  // no separate protocol field for it, just the assistant message that owns
  // the pending tool_call.
  const approvalReason = pendingApproval
    ? activeConv?.msgs.find((m) => m.tools?.some((t) => t.callId === pendingApproval.callId))?.text
    : undefined;
  // A chat has no sub-agents, but its permission checks are kept as they are:
  // the panel one opens, and what can be done about the call it judges.
  const canAct = Boolean(activeConv && canEdit(activeConv));
  const subAgents = useSubAgents(subAgentState, activeId, canAct);
  const checks = usePermissionChecks({
    conversationId: activeId,
    subAgents,
    approval: pendingApproval,
    checking,
    canAct,
    approve: handleApprove,
    allowAlways: handleAllowAlways,
    deny: handleDeny,
    retry: handleRetryCheck,
  });
  // This chat's progress reviews: their cards in the thread and the panel
  // one opens. The panel is only for reading, so it gives way to an approval
  // rather than keeping one waiting behind it.
  const runReviews = useRunReviews(runReviewState, activeId);
  const closeReviewPanel = runReviews.panel.close;
  const reviewPanelOpen = runReviews.sheetOpen;
  useEffect(() => {
    if (pendingApproval && reviewPanelOpen) closeReviewPanel();
  }, [pendingApproval, reviewPanelOpen, closeReviewPanel]);
  // What the run is doing or waiting for, and each call's card: one decision
  // (lib/runPhase.ts) for the status line above the composer, the typing
  // indicator and the cards, so they never disagree. The approval is a bar in
  // the page, not a sheet that opens by itself: a sheet had to wait for every
  // other overlay to close, and on a phone back from the background one could
  // stay unseen while the run waited on it.
  const reachable = useServerReachable();
  const runView = useMemo(
    () =>
      threadRunView({
        msgs: activeConv?.msgs ?? [],
        live: streaming,
        stopping,
        reachable,
        approval: pendingApproval,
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
      }),
    [activeConv?.msgs, streaming, stopping, reachable, pendingApproval, pendingDevice, locationAction, restoring, checking, queuePosition, loadingModel, reviewing],
  );

  const handleRunCommand = useCallback(
    (name: string, args: string) => {
      const cmd = skills.find((s) => s.name === name);
      if (cmd?.requiresConversation && !activeId) {
        showToast('Start a conversation first');
        return;
      }
      handleCommand(name, args, selectedModel);
    },
    [activeId, selectedModel, handleCommand, showToast, skills],
  );

  const threadList = (
    <ThreadList
      title="Chats"
      conversations={conversations}
      activeId={activeId}
      onSelect={(id) => {
        // Marked read here rather than by the session: opening a thread is what
        // a read means, and the dot going immediately is the point.
        markReadOnServer(id);
        setActiveId(id);
        setThreadListOpen(false);
      }}
      unread={unread.marks}
      onNewChat={() => {
        handleNewChat();
        setThreadListOpen(false);
      }}
      onFork={handleFork}
      onRequestRename={(id, title) => { setRenaming({ id, title }); }}
      onDelete={(id) => { setDeletingId(id); }}
      onShare={(id) => { setSharingId(id); }}
      runStatus={runStatus}
    />
  );

  const deletingConv = conversations.find((c) => c.id === deletingId) ?? null;

  return (
    <HStack className="h-full flex-1">
      {breakpoint === 'wide' && threadList}

      <ShareModal
        open={!!sharingId}
        onClose={() => { setSharingId(null); }}
        conversationId={sharingId}
        title={conversations.find((c) => c.id === sharingId)?.title ?? ''}
      />

      <ContextStageModal stages={stages} />
      <ContextSettingsSheet stages={stages} />

      <RewindModal dialog={rewind.dialog} onConfirm={rewind.confirm} onCancel={rewind.cancel} />

      <NoRoomModal
        notice={noRoom}
        isAdmin={isAdmin}
        onClose={() => {
          if (noRoom?.text) setComposerSeed({ token: Date.now(), text: noRoom.text });
          dismissNoRoom();
        }}
        onChooseModel={() => { setModelModalOpen(true); }}
        onManage={() => { shell.openSettings('hostModels'); }}
      />

      <RenameConversationModal
        open={renaming !== null}
        current={renaming}
        onClose={() => { setRenaming(null); }}
        onSave={(title) => (renaming ? handleRename(renaming.id, title) : Promise.resolve())}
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
          title={activeConv?.title ?? 'Chat'}
          onOpenMenu={shell.overlaySidebar ? shell.openSidebar : undefined}
          right={
            <HStack space="xs" className="items-center">
              {/* Manual or Auto, as the agent's switch: the mode the next
                  message goes out in, and the run going here at once. Only
                  for someone who can send here. */}
              {(!activeConv || canEdit(activeConv)) && (
                <ModeSwitch modes={CHAT_MODES} testIDBase="chat.mode" mode={mode} onChange={(next) => { handleModeChange(next); }} />
              )}
              {breakpoint !== 'wide' && (
                <Pressable
                  testID="chat.threadList.toggle"
                  onPress={() => { setThreadListOpen(true); }}
                  className="rounded-sm p-1.5 web:hover:bg-muted/50"
                >
                  <Icon as={MessagesSquare} size="sm" className="text-foreground" />
                </Pressable>
              )}
              {/* Owner-only, and only with a conversation to act on: Rename
                  and Delete are what the server refuses for anyone else. */}
              {activeConv && isOwner(activeConv) && (
                <ConversationMenu
                  area="chat"
                  onRename={() => { setRenaming({ id: activeConv.id, title: activeConv.title }); }}
                  onDelete={() => { setDeletingId(activeConv.id); }}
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
          <RunReviewContext.Provider value={runReviews.ui}>
          <ToolCardStatesContext.Provider value={runView.cards}>
          <MessageList
            conversation={activeConv}
            responseStartedAt={responseStartedAt}
            loadingModel={loadingModel}
            promptStats={promptStats}
            queuePosition={queuePosition}
            model={selectedModel ? getName(selectedModel) : undefined}
            history={history}
            stageCard={stageCard}
            promptCache={promptCache}
            actions={rewind.actions}
            reviews={runReviews.list}
            statusText={runView.phase?.text}
          />
          </ToolCardStatesContext.Provider>
          </RunReviewContext.Provider>
        ) : (
          <FavouriteQuestions
            onPick={(text) => {
              if (!requireServer(showToast)) return;
              bumpRecentModel(selectedModel);
              handleSend(text, selectedModel);
            }}
          />
        )}
        {/* Above the composer, in the flow: a progress review of this run
            under way. Nothing to press — it decides on its own. */}
        <ReviewStatus mode={reviewLineMode(reviewing, runReviews.list)} />
        {/* What the run is doing or waiting for, for as long as it goes. */}
        <RunStatusLine view={runView.phase} />
        {/* The run waiting on the person's permission, or a call auto mode is
            checking: how to answer. */}
        <WaitBar view={checks.bar} testIDBase="chat.approval" ids={CHAT_APPROVAL_IDS} denyLabel="Reject" reason={approvalReason} />
        {/* The run asking for the person's location (get_location). */}
        {pendingDevice ? (
          <LocationPrompt key={deviceRequestKey(pendingDevice)} pending={pendingDevice} action={locationAction} onAnswer={answerLocation} />
        ) : null}
        {cacheNotice.banner && (
          <PromptCacheBanner banner={cacheNotice.banner} onDismiss={() => { if (cacheNotice.banner) cacheNotice.dismiss(cacheNotice.banner.key); }} />
        )}
        <Composer
          onSend={(text, attachments) => {
            // Reordered locally the moment the send happens, so reopening the
            // picker is already right rather than a turn behind. The server
            // records the same thing; the next fetch just confirms it.
            bumpRecentModel(selectedModel);
            handleSend(text, selectedModel, attachments);
          }}
          onStop={handleStop}
          stopping={stopping}
          streaming={streaming}
          modelName={selectedModel ? getChipLabel(selectedModel) : 'Select model'}
          context={context}
          onOpenModelModal={() => { setModelModalOpen(true); }}
          skills={skills}
          onSkillUsed={noteSkillUsed}
          onRunCommand={handleRunCommand}
          commandSeed={composerSeed}
          mcp={mcp}
          thinking={thinking.composer}
          runLimits={runLimits}
          contextStage={
            stages.staged
              ? {
                  controls: stages.controls,
                  onOpenSettings: () => { stages.open({ kind: 'settings' }); },
                  chip:
                    stages.pendingStage !== undefined && stages.pendingStage > 0 && stages.stage
                      ? `Context: ${formatWindow(stages.stage.windows[stages.pendingStage])}`
                      : null,
                  onClearChip: stages.clearChoice,
                }
              : null
          }
          readOnlyReason={readOnlyReason}
        />
        </KeyboardAvoidingView>
      </VStack>

      {breakpoint !== 'wide' && threadListOpen && (
        <>
          <Pressable onPress={() => { setThreadListOpen(false); }} className="absolute inset-0 bg-black/40" />
          <Box className="absolute bottom-0 right-0 top-0 shadow-lg">{threadList}</Box>
        </>
      )}

      <SubAgentPanel
        view={subAgents.panel.view}
        transcript={subAgents.panel.transcript}
        stopping={subAgents.panel.stopping}
        canAct={canAct}
        onStop={subAgents.panel.stop}
        wait={checks.panel}
        onClose={subAgents.panel.close}
      />
      <ChangeCheckSheet
        {...checks.change}
        models={models}
        modelsLoading={modelsLoading}
        modelsError={modelsError}
        onRefreshModels={() => { void refreshModels(); }}
        recentModels={recentModels}
      />
      <RunReviewPanel
        review={runReviews.panel.review}
        detail={runReviews.panel.detail}
        onRetry={runReviews.panel.retry}
        onClose={runReviews.panel.close}
      />

      <ModelModal
        open={modelModalOpen}
        onClose={() => { setModelModalOpen(false); }}
        models={models}
        loading={modelsLoading}
        error={modelsError}
        onRefresh={() => {
          void refreshModels();
          // Refetched with the list: another device may have used a model
          // since this screen loaded, and the section is meant to answer
          // "what was I using?" rather than "what did this tab see?".
          void refreshRecentModels();
        }}
        selectedModel={selectedModel}
        recentModels={recentModels}
        onSelect={(id) => {
          if (activeId) setConversationModel(activeId, id);
          else setPendingModel(id);
        }}
        onOpenSettings={() => {
          setModelModalOpen(false);
          shell.openSettings();
        }}
      />
    </HStack>
  );
}
