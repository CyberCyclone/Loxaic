import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createAgentSocket,
  sendAgentMessage,
  sendNotificationFocus,
  sendRetry,
  sendContinue,
  sendCommand,
  subscribeStreams,
  askSendStatus,
  stopStream,
  setAgentMode,
  approveTool,
  denyTool,
  retryCheck,
  createConversation,
  deleteConversation,
  getConversation,
  getConversations,
  getMessages,
  updateConversation,
  type ServerMessage,
  type AttachmentRef,
  type StreamSnapshot,
  type PermissionMode,
  type PromptCacheStatus,
  type PromptStats,
  getExecutors,
  type ExecutorView,
} from '@loxaic/api-client';
import type { McpOverrides, ThinkingLevel } from '@loxaic/types';
import { useEndpoint, useServerKey } from './useEndpoint';
import { deviceIdentifier } from '@/lib/deviceId';
import { useLocalExecutor } from './useLocalExecutor';
import { defaultWorkspaceChoice } from '@/lib/defaultWorkspace';
import { NOT_SENT_RECONNECTING, connectionState, describeRequestError, disconnectedCopy, isOffline } from '@/lib/connection';
import { onReconnectRequest, trackSocket, untrackSocket } from '@/lib/connectionMonitor';
import { beginRename, endRename, failedRenameOutcome, noteRenameBroadcast, queueRenameForPromotion, takePendingRename, type PendingRename } from '@/lib/renameSync';
import type { RunLimitsLink } from '@/lib/runLimits';
import type { Conversation, Message, ChangedFile, Workspace, WorkspaceChoice } from '@/lib/types';
import { prependOlder, withNewestPage, type HistoryPaging } from '@/lib/historyPages';
import { applyRewound, rewindClearsLiveRun, restoreReportLine } from '@/lib/rewind';
import { useOlderMessages } from './useOlderMessages';
import { applyEventToMsgs, applySnapshotToMsgs, isServerConvId, reconstructMessages } from '@/lib/streamMessages';
import { todosInMessages } from '@/lib/todos';
import {
  ANSWER_CONFIRM_MS,
  approvalStreamId,
  pendingAfterSnapshot,
  restoringApproval,
  staleFor,
  withAnswering,
  withoutAnswering,
} from '@/lib/pendingWaits';
import {
  answeringKeyOf,
  withRunWaits,
  runLevelAfterEnd,
  runLevelAfterEvent,
  runLevelAfterRewind,
  runLevelFromSnapshot,
  runLevelOf,
  withPromotedRunLevel,
  withRunLevel,
  withoutRunLevel,
  type AgentRunLevel,
  type RunLevels,
  type RunState,
} from '@/lib/agentRunState';
import { followsTurnStarted, isNoRoom, lostSendNote, newClientRef, noRoomNotice, PendingSends, retrySend, settledByTurnStarted, type NoRoomNotice } from '@/lib/noRoom';
import { foldPromptStats, loadingAfter } from '@/lib/promptStats';
import { foldPromptCache } from '@/lib/promptCache';
import { foldStageCard, isStageActive, shouldInstallStageSnapshot, type StageCard } from '@/lib/stageCard';
import type { Promotion } from '@/lib/mcpSwitches';
import { useToastHelper } from './useToastHelper';
import { localRunStart, syncFollowsRun } from '@/lib/runStart';
import { ConversationWatches } from '@/lib/conversationWatch';
import { rowBadgesFor, useRunNotices } from './useRunNotices';
import { setOpenConversation, useNoticeState } from './useNoticeState';
import { setUnreadMarks } from './useUnread';
import { marksFromList } from '@/lib/unreadStore';
import { placeInLine, type RunNotice } from '@/lib/runWatch';
import { isSubAgentEvent } from '@/lib/subAgents';
import { useRunReviewState } from './useRunReviewState';
import { useSubAgentState } from './useSubAgentState';
import { followSelector, modeChangeNotice, ModeReads, ownStoredMode, type SelectorSource } from '@/lib/modeSelector';

export type { WorkspaceChoice } from '@/lib/types';

export type { RunState } from '@/lib/agentRunState';
export type { PendingApproval } from '@/lib/pendingWaits';

/** Per-conversation in-flight stream state — see useChatSession for why this
 * is preserved across a reconnect rather than cleared on close. */
interface StreamState {
  streamId: string;
  loadingModel: boolean;
  /** See useChatSession's StreamState. */
  promptStats: PromptStats | null;
  /** A saved KV cache going back in before the request (lib/promptCache.ts),
   * until the reply's first output. */
  promptCache?: PromptCacheStatus | null;
  responseStartedAt: number;
  /** See useChatSession's StreamState. */
  startedAt?: number;
  model: string;
}

/** Minimum spacing between resync requests for the same stream. */
const RESYNC_COOLDOWN_MS = 500;
/** As useChatSession's: how long "awaiting approval" may go without a prompt
 * here before the run is asked for afresh, and at most how often. */
const RESTORE_DELAY_MS = 1_500;
const RESTORE_COOLDOWN_MS = 15_000;
const RESTORE_ANSWER_MS = 5_000;

/** This hook's socket, as the connection monitor knows it. */
const SOCKET_KEY = 'agent';

/**
 * `pendingMcp` is read at send time: the MCP choices made for a conversation
 * that does not exist yet (`useMcpSwitches`' `pendingOverrides`), which the
 * send that creates it carries. A ref rather than a value because the
 * switches hook needs this hook's `activeId`, so it is created after it.
 */
export function useAgentSession(
  token: string | null,
  onStreamEnd?: () => void,
  pendingMcp?: { readonly current: McpOverrides | undefined },
  /** The context stage chosen (Context settings) for a run that does not
   * exist yet; carried by the send that creates it. */
  pendingStage?: { readonly current: number | undefined },
  /** As on `useChatSession`. */
  thinking?: { readonly current: ThinkingLevel | undefined },
  /** As on `useChatSession`. */
  runLimits?: { readonly current: RunLimitsLink | null },
) {
  // Re-run the socket effect when the API endpoint changes, so a desktop
  // mode switch or a Settings change reconnects to the new host instead of
  // silently holding the old one until the app restarts.
  const endpoint = useEndpoint();
  const serverKey = useServerKey();
  const [runs, setRuns] = useState<Conversation[]>([]);
  const runsRef = useRef(runs);
  runsRef.current = runs;
  // A rename this device asked for, by the id its row had at the time: whether
  // the server confirmed it (lib/renameSync.ts), and, for a row with no server
  // id yet, the name owed to it when `turn.started` gives it one.
  const renameAttempts = useRef(new Map<string, PendingRename>());
  const renameCarry = useRef(new Map<string, string>());
  // Scroll-back through a run's history, a page at a time (#213).
  const applyOlder = useCallback((convId: string, older: Message[]) => {
    setRuns((prev) => prev.map((r) => (r.id === convId ? { ...r, msgs: prependOlder(r.msgs, older) } : r)));
  }, []);
  const olderMessages = useOlderMessages(applyOlder);
  const recordPaging = olderMessages.record;
  const forgetRemovedCursor = olderMessages.forgetRemoved;
  const hasOlderHistory = olderMessages.hasOlder;
  const [activeId, setActiveIdState] = useState<string | null>(null);
  // The last placeholder swapped for a server id. `useMcpSwitches` reads it to
  // tell that apart from someone opening another thread, which moves
  // `activeId` from pending to a server id just the same.
  const [promotion, setPromotion] = useState<Promotion | null>(null);
  // The selector: the next message's mode, and the one a run going on screen
  // is switched to. Manual only until a thread says otherwise — see the
  // effect that follows the thread on screen, below.
  const [mode, setModeState] = useState<PermissionMode>('manual');
  // Each conversation's run — what it is doing and what it is asking — kept
  // for every conversation, not only the one on screen (lib/agentRunState.ts).
  // The ref is read by Allow and Deny, which have to name the run that asked.
  const [runLevels, setRunLevelsState] = useState<RunLevels>({});
  const runLevelsRef = useRef<RunLevels>({});
  const setRunLevels = useCallback((updater: (prev: RunLevels) => RunLevels) => {
    setRunLevelsState((prev) => {
      const next = updater(prev);
      runLevelsRef.current = next;
      return next;
    });
  }, []);
  const updateRunLevel = useCallback(
    (convId: string, update: (prev: AgentRunLevel) => AgentRunLevel) => {
      setRunLevels((prev) => withRunLevel(prev, convId, update));
    },
    [setRunLevels],
  );
  // The latest step of a context-stage switch, per run — see useChatSession.
  const [stageCardByConv, setStageCardByConv] = useState<Partial<Record<string, StageCard>>>({});
  // Stage runs whose card the person has dismissed (sent again, or the run was
  // stopped before it said anything): a reconnect's catch-up must not bring them back.
  const droppedStageStreams = useRef(new Set<string>());
  /** Runs a rewind or retry removed — see useChatSession. */
  const rewoundStreamsRef = useRef(new Set<string>());
  /** See useChatSession's `dismissStageCard`: the send is where a finished
   * switch's card is dismissed, because the run's own `message.start` reaches
   * the client in a snapshot, not as a live event. */
  const dismissStageCard = useCallback((convId: string) => {
    setStageCardByConv((prev) => {
      const card = prev[convId];
      if (!card || isStageActive(card)) return prev;
      droppedStageStreams.current.add(card.streamId);
      return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
    });
  }, []);
  /**
   * Which conversation the user has asked to stop, keyed by id rather than a
   * bare boolean so switching away and back keeps showing it — the run being
   * stopped is a fact about that conversation, not about what is on screen.
   * Cleared by `clearStream`, i.e. when the run's stream actually ends.
   */
  const [stoppingConvId, setStoppingConvId] = useState<string | null>(null);
  /**
   * The workspace the *next* run will be created with. Only meaningful while
   * no run is active — once a conversation exists its workspace is fixed, and
   * the chooser is not offered. A ref alongside the state because handleSend
   * reads it from inside a callback that must not re-bind on every choice.
   */
  const [pendingWorkspace, setPendingWorkspaceState] = useState<WorkspaceChoice>({ kind: 'scratch' });
  const pendingWorkspaceRef = useRef<WorkspaceChoice>({ kind: 'scratch' });
  const placePendingWorkspace = useCallback((ws: WorkspaceChoice) => {
    pendingWorkspaceRef.current = ws;
    setPendingWorkspaceState(ws);
  }, []);
  // Until the person picks one, the next run's workspace follows the default
  // (lib/defaultWorkspace.ts), which on the desktop can only be known once its
  // executor has connected and the server lists it.
  const workspaceChosenRef = useRef(false);
  const setPendingWorkspace = useCallback((ws: WorkspaceChoice) => {
    workspaceChosenRef.current = true;
    placePendingWorkspace(ws);
  }, [placePendingWorkspace]);
  const local = useLocalExecutor();
  const [serverExecutors, setServerExecutors] = useState<ExecutorView[] | null>(null);
  useEffect(() => {
    if (!token || !local.available || local.state !== 'online') {
      // What the server listed is stale once this machine drops off.
      setServerExecutors(null);
      return;
    }
    let current = true;
    getExecutors()
      .then((list) => { if (current) setServerExecutors(list); })
      .catch(() => undefined);
    return () => { current = false; };
  }, [token, local.available, local.state, local.defaultFolder]);
  const defaultWorkspace = useMemo(
    () =>
      defaultWorkspaceChoice({
        desktop: local.available,
        executorId: local.executorId,
        executorOnline: local.state === 'online',
        newAgentsHere: local.newAgentsHere,
        defaultFolder: local.defaultFolder,
        serverExecutors,
      }),
    [local.available, local.executorId, local.state, local.newAgentsHere, local.defaultFolder, serverExecutors],
  );
  useEffect(() => {
    if (!workspaceChosenRef.current) placePendingWorkspace(defaultWorkspace);
  }, [defaultWorkspace, placePendingWorkspace]);
  const [streamingByConv, setStreamingByConvState] = useState<Partial<Record<string, StreamState>>>({});
  // Rewinds seen per conversation: a rewind can remove the loaded todo list,
  // and the screen asks the server again for what is left (useServerTodos).
  const [rewindsByConv, setRewindsByConv] = useState<Partial<Record<string, number>>>({});
  const { showToast } = useToastHelper();

  const wsRef = useRef<WebSocket | null>(null);
  const loadingRef = useRef(false);
  // See useChatSession: a ref, not a dependency — the WS effect only re-runs
  // on [token], and an unstable callback in its deps would rebuild the socket
  // on every parent render.
  const onStreamEndRef = useRef(onStreamEnd);
  onStreamEndRef.current = onStreamEnd;
  const activeIdRef = useRef<string | null>(null);
  const streamingByConvRef = useRef<Partial<Record<string, StreamState>>>({});
  const pendingLocalIdRef = useRef<string | null>(null);
  const pendingModelRef = useRef<string | null>(null);
  // See useChatSession: the optimistic user bubble has no server id yet, so
  // it must be renamed in place once the real `message.start` arrives, or
  // the id-based dedup below never matches it and duplicates the bubble.
  const pendingUserMsgIdRef = useRef<string | null>(null);
  // See useChatSession: sends not yet accepted, by `client_ref`, so a no-room
  // refusal takes back its own bubble and returns its own text.
  const sendsRef = useRef(new PendingSends());
  const [noRoom, setNoRoom] = useState<NoRoomNotice | null>(null);
  /** A message given back to the message box: a send the server turned out
   * never to have heard of (`send.unknown`). The token makes the same text
   * twice still count as a change. */
  const [returnedText, setReturnedText] = useState<{ token: number; text: string } | null>(null);
  const rollBackSendRef = useRef<(msgId: string, localConvId: string | null) => void>(() => undefined);
  /** Last time we asked the server to resync a given stream. */
  const lastResyncAtRef = useRef<Record<string, number>>({});
  /**
   * The error each stream's failed *message* carried, keyed by stream id.
   *
   * `stream.end` carries a run-level reason that no message row holds — the
   * step limit used to be exactly that, and nothing rendered it, so a run
   * simply went red with no explanation (#157). Surfacing it unconditionally
   * would double-report every ordinary backend failure, which already shows
   * under the reply in red. So this remembers what the bubble said, and the
   * toast speaks only when the run-level reason is something else.
   */
  const lastMessageErrorRef = useRef(new Map<string, string>());
  /**
   * Last applied seq per stream, tracked here rather than in React state so
   * it advances the instant an event is handled — see useChatSession: a
   * cursor that only advances on React flush reads as stale for the rest of
   * the tick, so every batched event after the first looks like a gap.
   */
  const cursorsRef = useRef<Partial<Record<string, number>>>({});

  // This thread's sub-agents, and the transcript of whichever one's panel is
  // open. A child's own stream arrives on this socket under a conversation id
  // that is not a run's, so the handler below asks this first — see the hook.
  /** Asks for a thread's run afresh — see useChatSession. */
  const resyncRun = useCallback((convId: string, streamId?: string) => {
    const ws = wsRef.current;
    if (!ws) return;
    const stream = streamId ?? streamingByConvRef.current[convId]?.streamId;
    subscribeStreams(ws, convId, stream ? { [stream]: 0 } : {});
  }, []);
  const subAgents = useSubAgentState({ wsRef, cursorsRef, showToast, resyncParent: resyncRun });
  // Every review's card, a thread's and a sub-agent's alike — see the hook.
  const runReviews = useRunReviewState();
  const { loadFor: loadRunReviews, onSync: onReviewSync, onEvent: onReviewEvent, onEnd: onReviewEnd } = runReviews;

  // Which of the listed runs have a run going (#282). Rides this surface's
  // own socket; the rules are in lib/runWatch.ts.
  const {
    notices: runNotices,
    watch: watchRunRows,
    onSocketOpen: onRunSocketOpen,
    observe: observeRunNotice,
    forget: forgetRunNotice,
  } = useRunNotices(wsRef);

  // In-app notifications, the same socket and the same fold as useChatSession:
  // the shell holds the one notice, whichever surface raised it. `activeIdRef` is
  // what stops a banner being raised over the thread the answer is already on.
  // The ref, not its contents at call time: the socket effect's closure is only
  // rebuilt on [token], and a value captured once would go stale on every navigation.
  const { observe: onNotice } = useNoticeState(activeIdRef);

  const {
    isChild: isSubAgentConv,
    onParentEvent: onSubAgentEvent,
    onParentSync: onSubAgentSync,
    onChildSync: onSubAgentStreamSync,
    onChildEvent: onSubAgentStreamEvent,
    onChildEnd: onSubAgentStreamEnd,
    loadFor: loadSubAgents,
    resubscribe: resubscribeSubAgents,
    forgetSpawnedBy,
    onStale: onSubAgentStale,
  } = subAgents;

  const setStreamingByConv = useCallback(
    (
      updater: (
        prev: Partial<Record<string, StreamState>>,
      ) => Partial<Record<string, StreamState>>,
    ) => {
      setStreamingByConvState((prev) => {
        const next = updater(prev);
        streamingByConvRef.current = next;
        return next;
      });
    },
    [],
  );

  /** When each thread last asked for its run afresh (`restoring`). */
  const restoreAskedAtRef = useRef<Partial<Record<string, number>>>({});
  /** Per conversation, the notice whose fresh look brought no prompt. */
  const [restoreSpent, setRestoreSpent] = useState<Partial<Record<string, RunNotice>>>({});

  const clearStream = useCallback(
    (id: string) => {
      setStreamingByConv((prev) => {
        if (!(id in prev)) return prev;
        return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id));
      });
      // The stream ending is the only honest end of "stopping": it covers a
      // stop that landed, a run that finished on its own first, and an error.
      setStoppingConvId((prev) => (prev === id ? null : prev));
    },
    [setStreamingByConv],
  );

  // Runs whose history has been fetched (or is in flight). The mount-time
  // load below only ever covered the single most recent run, so selecting any
  // older one left it permanently empty — nothing else backfills it
  // (stream.subscribe replays live runs, not cold history).
  const loadedConvIdsRef = useRef<Set<string>>(new Set());
  // Runs whose newest page has arrived, and runs whose fetch has finished
  // either way. Until the page is in, a thread may hold only what a reconnect
  // replayed — a planning run without the answer to its plan — so the plan
  // panel opens by itself only once it is (useReview's `loaded`), and the bar
  // waits for the fetch to finish (`settled`). A failed fetch therefore never
  // opens the panel on a plan it cannot judge; the bar still offers it, which
  // is a tap on a thread the person can read.
  const [historyLoadedIds, setHistoryLoadedIds] = useState<ReadonlySet<string>>(new Set());
  const [historySettledIds, setHistorySettledIds] = useState<ReadonlySet<string>>(new Set());

  // Which conversations this socket has subscribed to, and so is told of new
  // runs on (lib/conversationWatch.ts) — an automatic compaction the server
  // starts after a turn, another device's send.
  const watchesRef = useRef(new ConversationWatches());
  const watchConversation = useCallback((convId: string) => {
    const ws = wsRef.current;
    // A socket still connecting subscribes, on open, whatever is on screen
    // then (resubscribeKnown). A thread opened and left while it connected is
    // watched again the next time it is opened, which is when its runs matter.
    if (ws?.readyState !== WebSocket.OPEN || !watchesRef.current.claim(convId)) return;
    const tracked = streamingByConvRef.current[convId];
    subscribeStreams(ws, convId, tracked ? { [tracked.streamId]: cursorsRef.current[tracked.streamId] ?? 0 } : undefined);
  }, []);

  /** Which reads of a thread's stored mode are older than a pick (ModeReads). */
  const modeReadsRef = useRef(new ModeReads());
  /** A thread's last mode (#311), as the server stored it or a pick here set it. */
  const recordThreadMode = useCallback((convId: string, next: PermissionMode | null) => {
    setRuns((prev) =>
      prev.some((r) => r.id === convId && (r.permissionMode ?? null) !== next)
        ? prev.map((r) => (r.id === convId ? { ...r, permissionMode: next } : r))
        : prev,
    );
  }, []);
  /** Read the thread's stored mode again. Picks on an idle thread are told
   * only to sockets watching it, so a device that was not, or was offline,
   * holds an old one; opening the thread, or reconnecting on it, asks. */
  const refreshThreadMode = useCallback((convId: string) => {
    const token = modeReadsRef.current.start(convId);
    getConversation(convId)
      .then((c) => {
        // A pick made while this read was out is newer than its reply.
        if (modeReadsRef.current.fresh(convId, token)) recordThreadMode(convId, c.permissionMode ?? null);
      })
      .catch(() => undefined);
  }, [recordThreadMode]);

  const setActiveId = useCallback((id: string | null) => {
    activeIdRef.current = id;
    // Told to the shell's notification socket, which belongs to no screen and so
    // cannot work this out for itself (hooks/useNotificationSocket.ts).
    setOpenConversation(id);
    // And to the server, which suppresses a device that is already looking at the
    // thread. Only a real id: a local one names a thread the server has never
    // heard of, and storing it would suppress a notification about the run this
    // very send is starting.
    sendNotificationFocus(wsRef.current, id && isServerConvId(id) ? id : null);
    setActiveIdState(id);
    // Optimistic local ids (created before the server assigns a real
    // one — see handleSend below) aren't fetchable: the server has never
    // heard of them, and the id gets swapped for the real one as soon as
    // turn.started arrives, no fetch required.
    if (!id || !isServerConvId(id)) return;
    refreshThreadMode(id);
    // What its runs spawned before this session — once per thread.
    loadSubAgents(id);
    // Its progress reviews so far: their cards, after a reload.
    loadRunReviews(id);
    // Watched only after the history fetch settles, as the chat hook does. A
    // snapshot can still land first (a socket opening now resubscribes the
    // active thread), and the page is then merged in by position
    // (withNewestPage), so an older run's snapshot stays above it.
    if (loadedConvIdsRef.current.has(id)) {
      watchConversation(id);
      return;
    }
    loadedConvIdsRef.current.add(id);
    getMessages(id)
      .then((page) => {
        const msgs = reconstructMessages(page.messages);
        if (msgs.length > 0) {
          // Always applied — merged around a run already streaming, never
          // instead of it — so the cursor is always true (see withNewestPage).
          recordPaging(id, page);
          setRuns((prev) => prev.map((r) => (r.id === id ? { ...r, msgs: withNewestPage(r.msgs, msgs, false) } : r)));
        }
        setHistoryLoadedIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
      })
      .catch(() => {
        // Fetched again on the next select, as the chat hook does. Nothing else
        // would ever fetch this page, and without it the thread can hold only
        // what the socket replayed (found in review).
        loadedConvIdsRef.current.delete(id);
      })
      .finally(() => {
        setHistorySettledIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
        watchConversation(id);
      });
  }, [recordPaging, watchConversation, loadSubAgents, refreshThreadMode, loadRunReviews]);

  const updateRunMsgs = useCallback((convId: string, updater: (msgs: Message[]) => Message[]) => {
    setRuns((prev) => prev.map((r) => (r.id === convId ? { ...r, msgs: updater(r.msgs) } : r)));
  }, []);

  const promotePendingUserMsg = useCallback(
    (convId: string, realId: string) => {
      const pending = pendingUserMsgIdRef.current;
      if (!pending) return;
      pendingUserMsgIdRef.current = null;
      updateRunMsgs(convId, (msgs) => msgs.map((m) => (m.id === pending ? { ...m, id: realId } : m)));
    },
    [updateRunMsgs],
  );

  // A thread switch changes only which conversation is on screen: each one's
  // run state is its own, and switching back shows it as it now is.
  const selectRun = useCallback((id: string) => { setActiveId(id); }, [setActiveId]);

  const handleNewRun = useCallback(() => {
    setActiveId(null);
    // Each new run starts from the default: a repo chosen for the last one
    // must not silently carry over to a conversation the user thinks is fresh.
    workspaceChosenRef.current = false;
    placePendingWorkspace(defaultWorkspace);
  }, [setActiveId, placePendingWorkspace, defaultWorkspace]);

  // Load real runs + latest run's history on mount / token change.
  useEffect(() => {
    if (!token || loadingRef.current) return;
    loadingRef.current = true;
    const freshMode = modeReadsRef.current.startAll();
    getConversations()
      .then((convs) => {
        const agentConvs = convs.filter((c) => c.kind === 'agent');
        // The list is where each row's dot comes from (lib/unreadStore.ts).
        setUnreadMarks(marksFromList(agentConvs));
        // A thread picked a mode while the list was out keeps the pick: the
        // list's is from before it (ModeReads).
        const pickedSince = new Set(agentConvs.filter((c) => !freshMode(c.id)).map((c) => c.id));
        if (agentConvs.length === 0) return;
        const apiRuns: Conversation[] = agentConvs.map((c) => ({
          id: c.id,
          title: c.title,
          kind: 'agent',
          time: 'recent',
          model: c.modelPref?.model ?? '',
          location: 'server' as const,
          msgs: [],
          role: c.role ?? 'owner',
          workspace: c.workspace ?? null,
          permissionMode: c.permissionMode ?? null,
        }));
        setRuns((prev) => {
          const existing = new Set(prev.map((r) => r.id));
          const fresh = apiRuns.filter((r) => !existing.has(r.id));
          // A thread already here keeps its messages, and takes the stored
          // mode as the server has it now (#311).
          const stored = new Map(apiRuns.filter((r) => !pickedSince.has(r.id)).map((r) => [r.id, r.permissionMode ?? null]));
          const kept = prev.map((r) => (stored.has(r.id) && stored.get(r.id) !== (r.permissionMode ?? null) ? { ...r, permissionMode: stored.get(r.id) } : r));
          return [...fresh, ...kept];
        });

        // History for this run — and any other the user selects — is fetched
        // lazily by setActiveId.
        setActiveId(agentConvs[0].id);
      })
      .catch(() => undefined)
      .finally(() => {
        loadingRef.current = false;
      });
  }, [token, setActiveId]);

  // Live agent socket — see useChatSession for the full rationale (shared
  // between both hooks): resumable via per-stream seq + stream.subscribe
  // instead of a reconcile poll, stream state preserved across reconnect,
  // socket force-closed on foreground resume to dodge the "zombie socket"
  // failure mode.
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let intentionalClose = false;

    const resubscribeKnown = () => {
      const ws = wsRef.current;
      if (!ws) return;
      const targets = new Set(Object.keys(streamingByConvRef.current));
      if (activeIdRef.current) targets.add(activeIdRef.current);
      // A new socket watches nothing until it subscribes; these are what it
      // subscribes to now.
      watchesRef.current.reset();
      watchesRef.current.note(targets);
      // A conversation still waiting for its real id has nothing on the server
      // to subscribe to — sending its local id is what put
      // `invalid input syntax for type uuid` on screen. Ask instead what
      // became of the send that created it: its `turn.started` went to the
      // socket this one replaces, and may never have arrived.
      const localId = pendingLocalIdRef.current;
      const lostRef = localId ? sendsRef.current.refFor(localId) : undefined;
      if (lostRef) askSendStatus(ws, lostRef);
      for (const convId of targets) {
        if (!isServerConvId(convId)) continue;
        const tracked = streamingByConvRef.current[convId];
        subscribeStreams(
          ws,
          convId,
          tracked ? { [tracked.streamId]: cursorsRef.current[tracked.streamId] ?? 0 } : undefined,
        );
      }
      // The open sub-agent panel's own stream, which this socket has not
      // subscribed to yet either.
      resubscribeSubAgents();
    };

    const applyRunLevelState = (
      convId: string,
      streamId: string,
      snapshot: StreamSnapshot,
      status: 'active' | 'complete' | 'error' | 'cancelled',
      serverNow?: number,
    ) => {
      // A reconnect's catch-up re-syncs the conversation's last few runs,
      // not just the current one — an older run's sync must not overwrite
      // the state of a genuinely still-active *different* run. Applied only
      // where the sync follows the run (`syncFollowsRun`; the caller checks),
      // which a newer active run's does — see useChatSession.
      const fresh = runLevelFromSnapshot(snapshot, status, streamId, Date.now(), serverNow);
      // A resync is not an answer: a question this device already answered
      // stays "answering" (lib/pendingWaits.ts).
      setRunLevels((prev) => ({
        ...prev,
        [convId]: {
          ...fresh,
          pendingApproval: pendingAfterSnapshot(runLevelOf(prev, convId).pendingApproval, fresh.pendingApproval),
          checking: pendingAfterSnapshot(runLevelOf(prev, convId).checking, fresh.checking),
        },
      }));
    };

    const onEvent = (event: ServerMessage) => {
      // The thread list's liveness notices are consumed here and fall through
      // every branch of this switch (#282).
      observeRunNotice(event);
      // In-app notifications, the same way: a notice is about a thread nobody
      // has open, so it belongs to no branch of this switch.
      onNotice(event);
      // When this message arrived, read once, before anything else. Every fold
      // below that times a message is handed this rather than reading the
      // clock itself: those folds run inside state updaters, which React may
      // defer to a render or run twice, and a backgrounded tab's clamped timers
      // can put that render a second later. Same rule as `useStoredState`.
      const arrivedAt = Date.now();
      if (event.type === 'turn.started') {
        const realId = event.conversation_id;
        // A retry that put files back says what it did.
        const restored = restoreReportLine(event.restored_files);
        if (restored) showToast(restored, 8000);
        const settled = settledByTurnStarted(event.client_ref, sendsRef.current, pendingLocalIdRef.current);
        const { localId, isPending } = settled;
        const modelForPatch = isPending ? pendingModelRef.current : null;
        if (isPending) {
          pendingLocalIdRef.current = null;
          pendingModelRef.current = null;
        }
        if (localId) setRunLevels((prev) => withPromotedRunLevel(prev, localId, realId));
        setRuns((prev) => {
          if (localId && localId !== realId && prev.some((r) => r.id === localId)) {
            // The optimistic run already carries the chosen workspace; only
            // the id changes.
            return prev.map((r) => (r.id === localId ? { ...r, id: realId } : r));
          }
          if (prev.some((r) => r.id === realId)) return prev;
          return [
            { id: realId, title: 'New run', kind: 'agent', time: 'now', model: modelForPatch ?? 'default', location: 'server', msgs: [] },
            ...prev,
          ];
        });
        // A name chosen while this row had no id (renamed offline) is owed to
        // the row the server just made, whose insert named it after the first
        // message. Best-effort like the model patch below: see useChatSession.
        const owed = localId ? takePendingRename(renameCarry.current, localId) : null;
        if (owed) updateConversation(realId, { title: owed }).catch(() => undefined);
        // The send made this socket watch the conversation (ws/delivery.ts's
        // autoSubscribe), so an automatic compaction after this turn reaches
        // it; opening the thread below must not subscribe a second time, which
        // would tear down the run's tap for a redundant resync.
        watchesRef.current.note([realId]);
        // Follow it unless it is a thread the person has since left.
        if (followsTurnStarted(settled, activeIdRef.current)) {
          if (localId && localId !== realId) setPromotion({ localId, realId });
          setActiveId(realId);
        }
        if (modelForPatch) {
          updateConversation(realId, { model_pref: { model: modelForPatch } }).catch(() => undefined);
        }
      } else if (event.type === 'stream.sync') {
        const convId = event.conversation_id;
        if (rewoundStreamsRef.current.has(event.stream_id)) return;
        // A review's card belongs to whichever conversation its run is in.
        onReviewSync(convId, event.stream_id, event.snapshot, event.status);
        // A sub-agent's own stream: its transcript, not a run's. Before
        // anything below, all of which is about a thread.
        if (isSubAgentConv(convId)) {
          onSubAgentStreamSync(event, arrivedAt);
          return;
        }
        onSubAgentSync(convId, event.snapshot, event.server_now, arrivedAt);
        const userMsg = event.snapshot.messages.find((m) => m.author_type === 'user');
        if (userMsg) promotePendingUserMsg(convId, userMsg.message_id);
        updateRunMsgs(convId, (msgs) =>
          applySnapshotToMsgs(msgs, event.snapshot, { olderUnloaded: hasOlderHistory(convId), serverNow: event.server_now, now: arrivedAt }),
        );
        const follows = syncFollowsRun(streamingByConvRef.current[convId], event);
        if (follows) applyRunLevelState(convId, event.stream_id, event.snapshot, event.status, event.server_now);
        const stageSnapshot = event.snapshot.context_stage;
        if (stageSnapshot) {
          setStageCardByConv((prev) => {
            const have = prev[convId];
            if (!shouldInstallStageSnapshot({ have, dropped: droppedStageStreams.current, streamId: event.stream_id, runActive: event.status === 'active' })) return prev;
            return { ...prev, [convId]: foldStageCard(have ?? null, event.stream_id, stageSnapshot, Date.now()) };
          });
        }
        if (event.status !== 'active') {
          const tracked = streamingByConvRef.current[convId];
          if (!tracked || tracked.streamId === event.stream_id) clearStream(convId);
        } else if (follows) {
          // Synchronously, before any further event can be handled.
          cursorsRef.current[event.stream_id] = event.seq;
          // A compaction's model is on its summary message.
          const assistantMsg = event.snapshot.messages.find((m) => m.author_type === 'assistant' || m.author_type === 'summary');
          setStreamingByConv((prev) => ({
            ...prev,
            [convId]:
              prev[convId]?.streamId === event.stream_id
                ? { ...prev[convId], promptStats: event.snapshot.prompt_stats ?? null, promptCache: event.snapshot.prompt_cache ?? null }
                : {
                    streamId: event.stream_id,
                    loadingModel: false,
                    promptStats: event.snapshot.prompt_stats ?? null,
                    promptCache: event.snapshot.prompt_cache ?? null,
                    // From the run's real start — see lib/runStart.ts.
                    responseStartedAt: localRunStart(event.started_at, event.server_now),
                    ...(event.started_at !== undefined ? { startedAt: event.started_at } : {}),
                    model: assistantMsg?.model ?? '',
                  },
          }));
        }
      } else if (event.type === 'stream.event') {
        const convId = event.conversation_id;
        if (rewoundStreamsRef.current.has(event.stream_id)) return;
        const lastSeq = cursorsRef.current[event.stream_id];
        if (lastSeq !== undefined && event.seq !== lastSeq + 1) {
          // Gap — resync, but rate-limited: see useChatSession for why an
          // unthrottled request-per-event turns one dropped delta into a
          // socket-saturating storm.
          const now = Date.now();
          const lastAsk = lastResyncAtRef.current[event.stream_id] ?? 0;
          const ws = wsRef.current;
          if (ws && now - lastAsk > RESYNC_COOLDOWN_MS) {
            lastResyncAtRef.current[event.stream_id] = now;
            subscribeStreams(ws, convId, { [event.stream_id]: lastSeq });
          }
          return;
        }
        // Synchronously, before the next event in this same tick is handled.
        cursorsRef.current[event.stream_id] = event.seq;
        onReviewEvent(convId, event.event);
        if (isSubAgentConv(convId)) {
          onSubAgentStreamEvent(event, arrivedAt);
          return;
        }
        // A child's start, progress or end, on this run's stream. It says
        // nothing about where this run is — it must not end "Queued", clear a
        // prompt line or touch the thread's messages — so it stops here.
        if (isSubAgentEvent(event.event)) {
          onSubAgentEvent(convId, event.event, arrivedAt);
          return;
        }
        if (event.event.kind === 'message.start' && event.event.author_type === 'user') {
          promotePendingUserMsg(convId, event.event.message_id);
        }
        updateRunMsgs(convId, (msgs) => applyEventToMsgs(msgs, event.event, arrivedAt));
        setStreamingByConv((prev) => {
          const current = prev[convId];
          if (current?.streamId !== event.stream_id) return prev;
          const promptStats = foldPromptStats(current.promptStats, event.event);
          const promptCache = foldPromptCache(current.promptCache ?? null, event.event);
          // The same rule chat uses. This used to be a hand-kept list of clear
          // points (iteration, deltas, measured progress), so a request that
          // loaded the model and answered with tool calls alone left "Loading
          // model…" up for the whole approval wait that followed.
          const loadingModel = loadingAfter(current.loadingModel, event.event);
          return promptStats === current.promptStats && loadingModel === current.loadingModel && promptCache === (current.promptCache ?? null)
            ? prev
            : { ...prev, [convId]: { ...current, promptStats, loadingModel, promptCache } };
        });

        const inner = event.event;
        if (inner.kind === 'context.stage') {
          const { kind: _kind, ...status } = inner;
          setStageCardByConv((prev) => ({ ...prev, [convId]: foldStageCard(prev[convId] ?? null, event.stream_id, status, Date.now()) }));
        } else if (inner.kind === 'message.start' && inner.author_type === 'user') {
          // See useChatSession: sending again clears the last switch's card,
          // unless it came from this very run.
          setStageCardByConv((prev) => {
            const have = prev[convId];
            if (!have || have.streamId === event.stream_id) return prev;
            droppedStageStreams.current.add(have.streamId);
            return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
          });
        }
        // What the failed *message* said, if anything, so stream.end can tell
        // whether it would be repeating a bubble the user can already read.
        if (inner.kind === 'message.end' && inner.status === 'error' && inner.error) {
          lastMessageErrorRef.current.set(event.stream_id, inner.error);
        }
        // For every conversation, not only the one on screen: an approval
        // asked while its thread is in the background is still waiting when
        // the person comes back to it.
        updateRunLevel(convId, (prev) => runLevelAfterEvent(prev, inner, event.stream_id, Date.now()));
      } else if (event.type === 'stream.end') {
        onReviewEnd(event.conversation_id, event.stream_id);
        // A sub-agent's stream ending is not this thread's run ending: no
        // error toast here, no model refetch, and the run state stays put.
        if (isSubAgentConv(event.conversation_id)) {
          onSubAgentStreamEnd(event);
          return;
        }
        // A switch whose run ended before it applied or failed — withdrawn
        // ("Cancel switch") or stopped — leaves nothing to say: its pill would
        // otherwise read "waiting" for ever.
        setStageCardByConv((prev) => {
          const card = prev[event.conversation_id];
          if (card?.streamId !== event.stream_id || !isStageActive(card)) return prev;
          droppedStageStreams.current.add(card.streamId);
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== event.conversation_id));
        });
        clearStream(event.conversation_id);
        updateRunLevel(event.conversation_id, (prev) => runLevelAfterEnd(prev, event.status));
        // The run-level reason, which no message carries. Most failures also
        // mark their message, and the bubble says it better — so this speaks
        // only when nothing else will (#157).
        if (event.status === 'error' && event.error && isNoRoom(event) && event.conversation_id === activeIdRef.current) {
          // Only for the run on screen, as in useChatSession.
          setNoRoom({ message: event.error, text: null, hadAttachments: false });
        } else if (event.status === 'error' && event.error && lastMessageErrorRef.current.get(event.stream_id) !== event.error) {
          showToast(event.error, 6000);
        }
        lastMessageErrorRef.current.delete(event.stream_id);
        // A run may have JIT-loaded the model, changing the context window.
        onStreamEndRef.current?.();
      } else if (event.type === 'agent.mode_changed') {
        // For clients older than #311, which moved their selector on it. It
        // names no thread and can land after the person has opened another,
        // so it is ignored: the selector is this device's, the run's mode
        // comes through its log, and the thread's through `conversation.mode`.
      } else if (event.type === 'conversation.mode') {
        // The owner picked or sent on another device (or this one).
        modeReadsRef.current.moved(event.conversation_id);
        recordThreadMode(event.conversation_id, event.mode);
      } else if (event.type === 'approval.stale') {
        // An answer that reached nothing — see useChatSession.
        for (const [convId, level] of Object.entries(runLevelsRef.current)) {
          const wait = [level?.pendingApproval, level?.checking].find((w) => staleFor(w, event.call_id, event.stream_id));
          if (!wait) continue;
          updateRunLevel(convId, (prev) => withRunWaits(prev, withoutAnswering));
          resyncRun(convId, event.stream_id ?? wait.streamId);
        }
        // Or a sub-agent's question answered here.
        onSubAgentStale(event.call_id, event.stream_id);
      } else if (event.type === 'conversation.limits') {
        // See useChatSession.
        runLimits?.current?.onChange(event.conversation_id, {
          progressReviewOff: event.progress_review_off,
        });
      } else if (event.type === 'conversation.workspace') {
        // Its owner moved it to another image (#253), maybe on another
        // device: the pill and the Inspector follow.
        const { conversation_id: convId, workspace } = event;
        setRuns((prev) => prev.map((r) => (r.id === convId ? { ...r, workspace } : r)));
      } else if (event.type === 'conversation.renamed') {
        // Its owner renamed it, here or on another device: the list row and the
        // open run's header both read the row's title, so one update moves both.
        // A broadcast naming this device's in-flight attempt is its proof the
        // write landed, kept even for the echo of our own Save: if the PATCH's
        // response is the part that gets lost, the catch must not revert a
        // name the server has.
        noteRenameBroadcast(renameAttempts.current, event);
        setRuns((prev) =>
          prev.map((r) => (r.id === event.conversation_id && r.title !== event.title ? { ...r, title: event.title } : r)),
        );
      } else if (event.type === 'conversation.rewound') {
        // See useChatSession. Run-level state is cleared when it belongs to a
        // removed run, never when a retry's new run is already the one being
        // followed.
        const convId = event.conversation_id;
        const removedStreams = new Set(event.removed_stream_ids);
        for (const streamId of removedStreams) {
          rewoundStreamsRef.current.add(streamId);
          cursorsRef.current[streamId] = undefined;
          lastMessageErrorRef.current.delete(streamId);
        }
        const tracked = streamingByConvRef.current[convId];
        if (tracked && removedStreams.has(tracked.streamId)) clearStream(convId);
        const clearsLiveRun = rewindClearsLiveRun(tracked?.streamId, event.removed_stream_ids);
        updateRunLevel(convId, (prev) => runLevelAfterRewind(prev, removedStreams, clearsLiveRun));
        setStageCardByConv((prev) => {
          const card = prev[convId];
          if (!card || !removedStreams.has(card.streamId)) return prev;
          droppedStageStreams.current.add(card.streamId);
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        forgetSpawnedBy(convId, event.removed_ids);
        // See useChatSession: the removed rows' reviews went with them.
        loadRunReviews(convId);
        updateRunMsgs(convId, (msgs) => applyRewound(msgs, event));
        setRewindsByConv((prev) => ({ ...prev, [convId]: (prev[convId] ?? 0) + 1 }));
        if (forgetRemovedCursor(convId, event.removed_ids)) {
          loadedConvIdsRef.current.delete(convId);
          if (activeIdRef.current === convId) setActiveId(convId);
        }
      } else if (event.type === 'send.unknown') {
        // The server has no record of the send that created the conversation
        // still waiting for its id. Only while it is still waiting: a
        // `turn.started` that arrived after all has already settled it.
        const localId = pendingLocalIdRef.current;
        if (!localId || sendsRef.current.refFor(localId) !== event.client_ref) return;
        const sent = sendsRef.current.take(event.client_ref);
        if (!sent) return;
        rollBackSendRef.current(sent.localMsgId, sent.localConvId);
        if (sent.text.trim()) setReturnedText({ token: Date.now(), text: sent.text });
        showToast(lostSendNote(sent), 8000);
      } else if (event.type === 'error') {
        // A refusal naming a send (any refusal replayed for `send.status`, and a
        // live no-room one) takes that send back: nothing was written for it,
        // and leaving it would leave a thread waiting for an id forever.
        const sent = sendsRef.current.take(event.client_ref);
        if (sent) rollBackSendRef.current(sent.localMsgId, sent.localConvId);
        if (isNoRoom(event)) {
          setNoRoom(noRoomNotice(event.error, sent));
        } else {
          if (sent?.text.trim()) setReturnedText({ token: Date.now(), text: sent.text });
          showToast(`Agent error: ${event.error}`, 6000);
        }
      }
    };

    // Reports itself to the connection monitor — see useChatSession.
    const connect = () => {
      reconnectTimer = null;
      // Named with this install's id, so the server can suppress a notice on
      // the device already showing it — see useChatSession.
      const ws = createAgentSocket(token, onEvent, deviceIdentifier(serverKey));
      trackSocket(SOCKET_KEY, 'connecting');
      ws.onopen = () => {
        attempt = 0;
        trackSocket(SOCKET_KEY, 'open');
        resubscribeKnown();
        // Whatever was picked on the open thread while this socket was away.
        const openId = activeIdRef.current;
        if (openId && isServerConvId(openId)) refreshThreadMode(openId);
        // This device's focus, re-sent: a socket that dropped takes its focus
        // with it (ws/delivery.ts clears it on close), so without this a device
        // that reconnected while reading a thread would be woken about that same
        // thread — the one case a notification must never cover.
        sendNotificationFocus(ws, openId && isServerConvId(openId) ? openId : null);
        // A new socket has heard no liveness notices and the server does not
        // replay them: clear what the last one said, and ask again for the
        // list on screen (#282).
        onRunSocketOpen();
      };
      ws.onclose = (ev: { code?: number }) => {
        if (cancelled) return;
        // Replaced on purpose — see the identical handling in useChatSession.
        if (intentionalClose) {
          intentionalClose = false;
          reconnectTimer = setTimeout(connect, 0);
          return;
        }
        trackSocket(SOCKET_KEY, 'closed', ev.code);
        attempt += 1;
        const delay = Math.min(1000 * attempt, 5000);
        reconnectTimer = setTimeout(connect, delay);
      };
      wsRef.current = ws;
    };
    connect();

    // Replaced on a resume, a Retry, a dead-socket probe, or the server
    // coming back — see useChatSession.
    const reconnectSub = onReconnectRequest(() => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        connect();
        return;
      }
      intentionalClose = true;
      wsRef.current?.close();
    });

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectSub();
      untrackSocket(SOCKET_KEY);
      wsRef.current?.close();
    };
  }, [token, endpoint, serverKey, updateRunMsgs, setActiveId, setRunLevels, updateRunLevel, showToast, clearStream, setStreamingByConv, promotePendingUserMsg, hasOlderHistory, isSubAgentConv, onSubAgentEvent, onSubAgentSync, onSubAgentStreamSync, onSubAgentStreamEvent, onSubAgentStreamEnd, resubscribeSubAgents, forgetSpawnedBy, forgetRemovedCursor, observeRunNotice, onRunSocketOpen, recordThreadMode, refreshThreadMode, runLimits, loadRunReviews, onReviewSync, onReviewEvent, onReviewEnd, onNotice, resyncRun, onSubAgentStale]);

  // The selector follows the thread on screen (#311): its live run's mode,
  // else its last one, on opening it, on a load and on a reconnect; and the
  // run's mode whenever that changes, from any device. See followSelector.
  const activeRunMode = runLevelOf(runLevels, activeId).runMode;
  const activeStoredMode = ownStoredMode(runs.find((r) => r.id === activeId));
  const followedRef = useRef<SelectorSource | null>(null);
  useEffect(() => {
    const next: SelectorSource = { convId: activeId, runMode: activeRunMode, storedMode: activeStoredMode };
    const prev = followedRef.current;
    followedRef.current = next;
    setModeState((selector) => followSelector(selector, prev, next));
  }, [activeId, activeRunMode, activeStoredMode]);

  /** The selector moves only if the server heard it: a chip that switched
   * on screen while the frame went nowhere left the run in the old mode with
   * the selector saying otherwise. On a thread the server knows, the pick is
   * that thread's, and switches a run going there between Manual and Auto. */
  const handleModeChange = useCallback((next: PermissionMode): boolean => {
    const convId = activeIdRef.current;
    const serverConvId = convId && isServerConvId(convId) ? convId : undefined;
    if (isOffline() || !wsRef.current || !setAgentMode(wsRef.current, next, serverConvId)) {
      showToast(disconnectedCopy(connectionState()).notSent, 4000);
      return false;
    }
    setModeState(next);
    if (serverConvId) {
      modeReadsRef.current.moved(serverConvId);
      recordThreadMode(serverConvId, next);
      const notice = modeChangeNotice(runLevelOf(runLevelsRef.current, serverConvId).runMode, next);
      if (notice) showToast(notice, 5000);
    }
    return true;
  }, [showToast, recordThreadMode]);

  /**
   * `modeOverride` sends in a mode other than the selector's, and moves the
   * selector to it: a plan decision carries its own mode (accepting leaves
   * planning; a suggestion or a rejection stays in it), and the selector must
   * then say what the run is actually doing (#199).
   */
  /**
   * Returns whether the message went out (or, for a workspace that has to be
   * created first, whether it was started — that path rolls back and says so
   * by itself). A plan decision acts on this: it closes its panel and switches
   * the model only once the decision is really on its way (#199).
   */
  const handleSend = useCallback(
    (text: string, model: string, attachments?: AttachmentRef[], modeOverride?: PermissionMode): boolean => {
      // Every branch below used to ignore sendAgentMessage's result, leaving an
      // optimistic bubble (or a `pending-*` run) on screen for a message that
      // never left. Refuse up front, and undo if the send still fails.
      if (isOffline() || !wsRef.current) {
        showToast(disconnectedCopy(connectionState()).notSent, 4000);
        return false;
      }
      const sendMode = modeOverride ?? mode;
      if (modeOverride && modeOverride !== mode && !handleModeChange(modeOverride)) return false;

      const convId = activeIdRef.current;
      const localMsgId = newClientRef();
      pendingUserMsgIdRef.current = localMsgId;
      const hadAttachments = (attachments?.length ?? 0) > 0;
      sendsRef.current.remember(localMsgId, { text, localMsgId, localConvId: null, hadAttachments });
      // The optimistic bubble keeps the full refs so it can render a thumbnail
      // immediately; the wire only needs the ids.
      const refs = attachments?.map((a) => a.ref);
      if (!convId) {
        const localId = `pending-${Math.random().toString(36).slice(2)}`;
        pendingLocalIdRef.current = localId;
        pendingModelRef.current = model;
        const chosen = pendingWorkspaceRef.current;
        // Only a plain scratch workspace takes the implicit path; one with a
        // custom image (#253) is created first, like any other choice.
        const implicit = chosen.kind === 'scratch' && !chosen.image;
        // A workspace's conversation is created over REST before the message
        // goes out, so until then there is nothing for the server to know.
        sendsRef.current.remember(localMsgId, {
          text,
          localMsgId,
          localConvId: localId,
          hadAttachments,
          dispatched: implicit,
        });
        const newRun: Conversation = {
          id: localId,
          title: text.slice(0, 40) || (attachments?.[0]?.name ?? 'Attachment'),
          kind: 'agent',
          time: 'now',
          model,
          location: 'server',
          msgs: [{ id: localMsgId, role: 'user', text, attachments }],
          workspace: implicit ? null : chosen,
        };
        setRuns((prev) => [newRun, ...prev]);
        setActiveId(localId);
        if (implicit) {
          // The implicit path: the server opens a scratch conversation on the
          // first send. Unchanged from before workspaces existed.
          if (
            !sendAgentMessage(wsRef.current, text, sendMode, undefined, undefined, model, refs, localMsgId, pendingMcp?.current, pendingStage?.current, thinking?.current, runLimits?.current?.pending)
          ) {
            setRuns((prev) => prev.filter((r) => r.id !== localId));
            setActiveId(null);
            pendingLocalIdRef.current = null;
            pendingModelRef.current = null;
            pendingUserMsgIdRef.current = null;
            showToast(NOT_SENT_RECONNECTING, 4000);
            return false;
          }
        } else {
          // Anything else is created first, so the server can validate the
          // choice (does the repo exist under your token?) and refuse it
          // before a message is persisted against a conversation that cannot
          // do what it claims. `turn.started` then swaps the optimistic id for
          // the real one exactly as it does on the implicit path.
          // The socket is read *after* the round-trip, not captured before
          // it: creation includes a GitHub lookup (seconds), and a reconnect
          // in that window left the send on a closed socket — silently, since
          // trySend's false was discarded — with the optimistic run pending
          // forever. A lost socket is now the error the rollback below shows.
          createConversation({ kind: 'agent', workspace: chosen, mcp_overrides: pendingMcp?.current, run_limits: runLimits?.current?.pending })
            .then((created) => {
              const ws = wsRef.current;
              // The ninth slot (MCP choices) is empty here on purpose: they rode
              // `createConversation` above. The tenth, the stage, is read only by
              // the send that opens a conversation — which this one is. Both sit
              // in a positional list no type would catch a reorder in; an options
              // object is the fix when it next grows.
              const sent = ws !== null && sendAgentMessage(ws, text, sendMode, created.id, undefined, model, refs, localMsgId, undefined, pendingStage?.current, thinking?.current);
              if (!sent) throw new Error('Lost the connection before the message could be sent — try again');
              sendsRef.current.markDispatched(localMsgId);
            })
            .catch((err: unknown) => {
              setRuns((prev) => prev.filter((r) => r.id !== localId));
              setActiveId(null);
              pendingLocalIdRef.current = null;
              showToast(err instanceof Error ? err.message : 'Could not start the conversation', 5000);
            });
        }
      } else {
        setRuns((prev) =>
          prev.map((r) =>
            r.id === convId
              ? { ...r, msgs: [...r.msgs, { id: localMsgId, role: 'user', text, attachments }] }
              : r,
          ),
        );
        if (!sendAgentMessage(wsRef.current, text, sendMode, convId, undefined, model, refs, localMsgId, undefined, undefined, thinking?.current)) {
          setRuns((prev) =>
            prev.map((r) => (r.id === convId ? { ...r, msgs: r.msgs.filter((m) => m.id !== localMsgId) } : r)),
          );
          pendingUserMsgIdRef.current = null;
          showToast(NOT_SENT_RECONNECTING, 4000);
          return false;
        }
        dismissStageCard(convId);
      }
      return true;
    },
    [mode, handleModeChange, setActiveId, showToast, pendingMcp, pendingStage, thinking, runLimits, dismissStageCard],
  );

  /** Retries the run's newest reply (#166), with `continue` as
   * `agent.continue` — see useChatSession. In `sendMode`, on `model`: the
   * composer's current choices. */
  const handleRetry = useCallback(
    (model: string, sendMode: PermissionMode, opts: { continue?: boolean } = {}): boolean => {
      const id = activeIdRef.current;
      if (!wsRef.current || !id || !isServerConvId(id)) return false;
      if (isOffline()) {
        showToast(NOT_SENT_RECONNECTING);
        return false;
      }
      // Remembered like a send, so its turn.started is placed: it must not
      // pull the person back here if they have moved to another thread.
      const clientRef = newClientRef();
      sendsRef.current.remember(clientRef, retrySend(clientRef));
      const sent = opts.continue
        ? sendContinue(wsRef.current, 'agent', { conversationId: id, model, mode: sendMode, clientRef, thinkingLevel: thinking?.current })
        : sendRetry(wsRef.current, 'agent', { conversationId: id, model, mode: sendMode, clientRef, thinkingLevel: thinking?.current });
      if (!sent) showToast(NOT_SENT_RECONNECTING);
      else dismissStageCard(id);
      return sent;
    },
    [showToast, thinking, dismissStageCard],
  );

  /** See useChatSession. */
  const applyLocalRewind = useCallback(
    (convId: string, messageId: string, removedIds: string[]) => {
      updateRunMsgs(convId, (msgs) =>
        applyRewound(msgs, {
          type: 'conversation.rewound',
          conversation_id: convId,
          from_message_id: messageId,
          removed_ids: removedIds,
          removed_stream_ids: [],
          reason: 'rewind',
        }),
      );
      loadRunReviews(convId);
    },
    [updateRunMsgs, loadRunReviews],
  );

  /** Take back a send the server refused before writing anything. */
  const rollBackSend = useCallback(
    (msgId: string, localConvId: string | null) => {
      if (pendingUserMsgIdRef.current === msgId) pendingUserMsgIdRef.current = null;
      if (localConvId && pendingLocalIdRef.current === localConvId) {
        setRuns((prev) => prev.filter((r) => r.id !== localConvId));
        // Only if it is still the one on screen, as in useChatSession.
        if (activeIdRef.current === localConvId) setActiveId(null);
        pendingLocalIdRef.current = null;
        pendingModelRef.current = null;
        return;
      }
      setRuns((prev) => prev.map((r) => ({ ...r, msgs: r.msgs.filter((m) => m.id !== msgId) })));
    },
    [setActiveId],
  );
  rollBackSendRef.current = rollBackSend;

  const dismissNoRoom = useCallback(() => { setNoRoom(null); }, []);

  const handleStop = useCallback(() => {
    const id = activeIdRef.current;
    const stream = id ? streamingByConvRef.current[id] : undefined;
    if (!wsRef.current || !id || !stream) {
      // This used to return silently, which is indistinguishable from a
      // broken button: no tracked stream means the socket dropped or this
      // client never subscribed, and the run carries on regardless. Say so
      // rather than swallow the press (#113).
      showToast('Not connected to this run — reload the page and try again', 4000);
      return;
    }
    // Set before the frame goes out, so the acknowledgement is immediate
    // rather than waiting on a round trip the run may take a while to answer.
    // `wsRef.current` is never nulled on close (a reconnect just re-assigns
    // it), so the guard above passes with a CLOSED socket in hand during a
    // reconnect. stopStream refuses to send on one and says so; without
    // reading that, the header showed "Stopping…" with the button disabled
    // until the run ended on its own — the shape of #113 again.
    if (!stopStream(wsRef.current, stream.streamId)) {
      showToast(NOT_SENT_RECONNECTING, 4000);
      return;
    }
    setStoppingConvId(id);
  }, [showToast]);

  /** See useChatSession's handleCommand: no optimistic bubble, since a
   * command has no user-authored message of its own. */
  const handleCommand = useCallback((name: string, args: string, model: string) => {
    const id = activeIdRef.current;
    if (!wsRef.current || !id) return;
    if (!sendCommand(wsRef.current, name, id, model, args || undefined)) showToast(NOT_SENT_RECONNECTING, 4000);
  }, [showToast]);

  // The run an answer is for — see `approvalStreamId`. Without it the server
  // gives the answer to whichever of this person's runs holds that call id.
  const approvalStream = useCallback((callId: string): string | undefined => {
    const id = activeIdRef.current;
    const level = runLevelOf(runLevelsRef.current, id);
    // The question on screen, else the call still being checked.
    const wait = level.pendingApproval ?? level.checking;
    return approvalStreamId(wait, callId, id ? streamingByConvRef.current[id]?.streamId : undefined);
  }, []);

  // The answered prompt stays on the thread it was on, buttons held, until the
  // server says the answer landed — see useChatSession.
  const markAnswering = useCallback((callId: string) => {
    const id = activeIdRef.current;
    if (!id) return;
    const now = Date.now();
    updateRunLevel(id, (prev) => withRunWaits(prev, (wait) => withAnswering(wait, callId, now)));
  }, [updateRunLevel]);

  // An answer unconfirmed in time brings the prompt back and asks for the run
  // afresh — see useChatSession. Timed again only when the set of answers on
  // their way changes, not on every streamed event: read from the ref.
  const answeringKey = useMemo(() => answeringKeyOf(runLevels), [runLevels]);
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const [convId, level] of Object.entries(runLevelsRef.current)) {
      for (const pending of [level?.pendingApproval, level?.checking]) {
        const sentAt = pending?.answeringAt;
        if (!pending || sentAt === undefined) continue;
        timers.push(
          setTimeout(() => {
            updateRunLevel(convId, (prev) =>
              withRunWaits(prev, (wait) =>
                wait.callId === pending.callId && wait.answeringAt === sentAt ? withoutAnswering(wait) : wait,
              ),
            );
            resyncRun(convId, pending.streamId);
          }, Math.max(0, sentAt + ANSWER_CONFIRM_MS - Date.now())),
        );
      }
    }
    return () => { timers.forEach(clearTimeout); };
  }, [answeringKey, updateRunLevel, resyncRun]);

  // Closes only once the server confirms the answer — see useChatSession (#231).
  const handleApprove = useCallback((callId: string) => {
    if (isOffline() || !wsRef.current || !approveTool(wsRef.current, callId, approvalStream(callId))) {
      showToast(NOT_SENT_RECONNECTING, 4000);
      return;
    }
    markAnswering(callId);
  }, [approvalStream, markAnswering, showToast]);

  const handleDeny = useCallback((callId: string) => {
    if (isOffline() || !wsRef.current || !denyTool(wsRef.current, callId, approvalStream(callId))) {
      showToast(NOT_SENT_RECONNECTING, 4000);
      return;
    }
    markAnswering(callId);
  }, [approvalStream, markAnswering, showToast]);

  /** Has a call checked again: the check under way is dropped, or the question
   * a failed one left is withdrawn. Confirmed as an answer is. */
  const handleRetryCheck = useCallback((callId: string) => {
    const stream = approvalStream(callId);
    if (isOffline() || !wsRef.current || !stream || !retryCheck(wsRef.current, stream, callId)) {
      showToast(NOT_SENT_RECONNECTING, 4000);
      return;
    }
    markAnswering(callId);
  }, [approvalStream, markAnswering, showToast]);

  /** "Allow always" (#266): the same answer as Allow, with the request that
   * the tool stop asking. The server records it, for this run and later ones,
   * and only from the person the tools belong to, which is why the bar offers
   * it to nobody else. One frame, so nothing is awaited between the tap and
   * the answer, and there is no saved-but-not-approved state to explain. */
  const handleAllowAlways = useCallback((callId: string) => {
    if (isOffline() || !wsRef.current || !approveTool(wsRef.current, callId, approvalStream(callId), true)) {
      showToast(NOT_SENT_RECONNECTING, 4000);
      return;
    }
    markAnswering(callId);
  }, [approvalStream, markAnswering, showToast]);

  const handleFork = useCallback(
    (id: string) => {
      setRuns((prev) => {
        const run = prev.find((r) => r.id === id);
        if (!run) return prev;
        const forked: Conversation = {
          ...run,
          id: `fork-${Math.random().toString(36).slice(2)}`,
          title: `${run.title} (fork)`,
          time: 'now',
          msgs: run.msgs.slice(0, Math.ceil(run.msgs.length / 2)),
        };
        setActiveId(forked.id);
        return [forked, ...prev];
      });
      showToast('Run forked');
    },
    [setActiveId, showToast],
  );

  const handleDelete = useCallback(
    async (id: string, opts?: { removeFolder?: boolean }) => {
      // Same as chat's: the server first, or the row comes back on the next
      // load. An agent conversation also has a workspace, which the server
      // destroys as part of the delete — so a failure here must not leave the
      // sidebar claiming the run is gone while its container is still running.
      if (isServerConvId(id)) {
        try {
          await deleteConversation(id, opts);
        } catch (err) {
          showToast(`Could not delete: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
      }
      setRuns((prev) => prev.filter((r) => r.id !== id));
      setRunLevels((prev) => withoutRunLevel(prev, id));
      forgetRunNotice(id);
      if (activeIdRef.current === id) handleNewRun();
      showToast('Run deleted');
    },
    [forgetRunNotice, handleNewRun, setRunLevels, showToast],
  );

  /** Renames a run: the server first, so the name is the row's and not this
   * device's. See `useChatSession`'s `handleRename` — same bug, same shape:
   * shown at once, put back if the server refused and only while nothing has
   * confirmed the write, thrown what to show, and resolved when a broadcast
   * proved a write whose response was lost. A run that never reached the
   * server keeps the local name and has it written to the real row once
   * `turn.started` promotes the id. */
  const handleRename = useCallback(async (id: string, name: string): Promise<void> => {
    const title = name.trim();
    setRuns((prev) => prev.map((r) => (r.id === id ? { ...r, title } : r)));
    if (!isServerConvId(id)) {
      queueRenameForPromotion(renameCarry.current, id, title);
      return;
    }
    const previous = runsRef.current.find((r) => r.id === id)?.title;
    const attempt = beginRename(renameAttempts.current, id, title);
    try {
      await updateConversation(id, { title });
    } catch (err) {
      // A broadcast naming this attempt proves the write landed and only its
      // response was lost: resolve. Otherwise revert only ours: not a row a
      // later Save owns, nor a name another device set meanwhile.
      const outcome = failedRenameOutcome(renameAttempts.current, attempt);
      if (outcome === 'stored') return;
      if (outcome === 'revert' && previous !== undefined) {
        setRuns((prev) => prev.map((r) => (r.id === id && r.title === title ? { ...r, title: previous } : r)));
      }
      throw new Error(describeRequestError(err, 'Could not rename this run'));
    } finally {
      endRename(renameAttempts.current, attempt);
    }
  }, []);

  /** Shown at once, and put back if the server did not take it — see
   * useChatSession's setConversationModel. */
  /** A conversation's workspace as the server now has it: after its image
   * changed, here or on another device. */
  const setRunWorkspace = useCallback((id: string, workspace: Workspace | null) => {
    setRuns((prev) => prev.map((r) => (r.id === id ? { ...r, workspace } : r)));
  }, []);

  const setRunModel = useCallback((id: string, modelId: string) => {
    const previous = runsRef.current.find((r) => r.id === id)?.model;
    setRuns((prev) => prev.map((r) => (r.id === id ? { ...r, model: modelId } : r)));
    updateConversation(id, { model_pref: { model: modelId } }).catch(() => {
      if (previous === undefined) return;
      setRuns((prev) => prev.map((r) => (r.id === id && r.model === modelId ? { ...r, model: previous } : r)));
      showToast('Couldn’t save that model choice — this run keeps its model', 4000);
    });
  }, [showToast]);

  // Keep the liveness watch in step with the list (#282). Any change to the
  // rows — the mount load, a new run, a placeholder promoted by
  // `turn.started`, a delete — goes through this array, so one effect on it
  // is the whole rule; `watch` itself dedupes an identical set.
  useEffect(() => {
    watchRunRows(runs.map((r) => r.id));
  }, [runs, watchRunRows]);

  const activeRun = runs.find((r) => r.id === activeId) ?? null;
  const changedFiles = useMemo(() => (activeRun ? computeChangedFiles(activeRun.msgs) : []), [activeRun]);
  const todos = useMemo(() => (activeRun ? todosInMessages(activeRun.msgs) : null), [activeRun]);
  const activeStream = activeId ? streamingByConv[activeId] : undefined;
  const { pendingApproval, reviewing, iteration, checking, ...level } = runLevelOf(runLevels, activeId);
  // The server says the open thread's run waits on a person, and this device
  // has no prompt for it, one fresh look per notice — see useChatSession.
  const activeNotice = activeId ? runNotices[activeId] : undefined;
  const queuePosition = placeInLine(level.queuePosition, activeNotice);
  const runState: RunState = level.runState === 'queued' && queuePosition === null ? 'running' : level.runState;
  const restoring = activeId !== null && restoringApproval(activeNotice, restoreSpent[activeId], pendingApproval, null);
  useEffect(() => {
    if (!restoring || !activeId || !activeNotice) return;
    const convId = activeId;
    const notice = activeNotice;
    const ask = setTimeout(() => {
      const now = Date.now();
      if (now - (restoreAskedAtRef.current[convId] ?? 0) < RESTORE_COOLDOWN_MS) return;
      restoreAskedAtRef.current[convId] = now;
      resyncRun(convId);
    }, RESTORE_DELAY_MS);
    const giveUp = setTimeout(() => {
      setRestoreSpent((prev) => (prev[convId] === notice ? prev : { ...prev, [convId]: notice }));
    }, RESTORE_DELAY_MS + RESTORE_ANSWER_MS);
    return () => {
      clearTimeout(ask);
      clearTimeout(giveUp);
    };
  }, [restoring, activeId, activeNotice, resyncRun]);
  // Overlaid on whatever the server last said, rather than replacing it: the
  // run genuinely is still running until its stream ends, and the events that
  // keep arriving until then would otherwise overwrite this the moment the
  // next one lands.
  const stopping = activeId !== null && stoppingConvId === activeId;
  const effectiveRunState: RunState = stopping && runState !== 'done' && runState !== 'error'
    ? 'stopping'
    : runState;
  // Queued counts as busy: the composer must offer Stop, not Send — the run
  // is real, it simply has not started. Stopping counts too: it has not ended
  // yet, and offering Send again would let a second turn race the first.
  const busy = effectiveRunState === 'queued' || effectiveRunState === 'running'
    || effectiveRunState === 'awaiting_approval' || effectiveRunState === 'stopping';

  // Absent for a thread whose history was never fetched — the record type
  // does not say so, hence the cast.
  const activePaging = activeId ? (olderMessages.paging[activeId] as HistoryPaging | undefined) : undefined;
  return {
    runs,
    activeId,
    promotion,
    activeRun,
    /** Whether the open run's newest page of history has been fetched (or
     * failed to be). A run with no server id yet has none to wait for. */
    historySettled: !activeId || !isServerConvId(activeId) || historySettledIds.has(activeId),
    /** Whether that page actually arrived — false after a failed fetch. */
    historyLoaded: !activeId || !isServerConvId(activeId) || historyLoadedIds.has(activeId),
    selectRun,
    /** Per-row running badges for the thread list (#282), keyed by run id. */
    runStatus: rowBadgesFor(runNotices, stoppingConvId),
    /** The open thread's call under auto mode's permission check, or null. */
    checking,
    /** The server says the open thread waits on a person this device has no
     * prompt for yet; the run has been asked for afresh. */
    restoring,
    mode,
    runState: effectiveRunState,
    busy,
    stopping,
    loadingModel: activeStream?.loadingModel ?? false,
    promptStats: activeStream?.promptStats ?? null,
    promptCache: activeStream?.promptCache ?? null,
    responseStartedAt: activeStream?.responseStartedAt ?? null,
    pendingApproval,
    /** How a progress review of the open run is going, or null. */
    reviewing,
    /** Every conversation's progress-review cards — see useRunReviews. */
    runReviews,
    /** The open run's latest context-stage step, or null. */
    stageCard: activeId ? (stageCardByConv[activeId] ?? null) : null,
    iteration,
    queuePosition,
    pendingWorkspace,
    setPendingWorkspace,
    // The newest list in the loaded messages (lib/todos.ts); the screen falls
    // back to the server's when none is loaded and there is history to load.
    todos,
    /** Whether the open thread's whole history is loaded. False when it was
     * never fetched (offline, optimistic): nothing says there is no more. */
    historyComplete: activePaging ? activePaging.before === null : false,
    /** Rewinds seen in the open thread; see `rewindsByConv`. */
    rewinds: activeId ? (rewindsByConv[activeId] ?? 0) : 0,
    changedFiles,
    handleSend,
    handleRetry,
    applyLocalRewind,
    handleStop,
    handleCommand,
    handleNewRun,
    handleModeChange,
    handleApprove,
    handleAllowAlways,
    handleDeny,
    handleRetryCheck,
    handleFork,
    handleDelete,
    handleRename,
    setRunModel,
    setRunWorkspace,
    /** A send refused for lack of room behind pinned host models. */
    noRoom,
    dismissNoRoom,
    returnedText,
    /** Every thread's sub-agents, and the open panel's transcript. */
    subAgents,
    /** Scroll-back for the open run; see useOlderMessages. */
    history: activeId
      ? {
          hasOlder: Boolean(activePaging?.before),
          loadingOlder: activePaging?.loading ?? false,
          loadOlder: () => { olderMessages.loadOlder(activeId); },
        }
      : null,
  };
}

/** Aggregates every file diff seen in the run into a per-path add/del summary. */
function computeChangedFiles(msgs: Message[]): ChangedFile[] {
  const byPath = new Map<string, { adds: number; dels: number }>();
  for (const msg of msgs) {
    for (const tool of msg.tools ?? []) {
      if (!tool.diff) continue;
      let path: string | null = null;
      for (const line of tool.diff) {
        if (line.type === 'meta') {
          const match = /^(?:\+\+\+|---(?: \/ \+\+\+)?) (.+?)(?: \(new file\))?$/.exec(line.text);
          path = match ? match[1] : null;
          if (path && !byPath.has(path)) byPath.set(path, { adds: 0, dels: 0 });
          continue;
        }
        if (!path) continue;
        const entry = byPath.get(path);
        if (!entry) continue;
        if (line.type === 'add') entry.adds++;
        else if (line.type === 'del') entry.dels++;
      }
    }
  }
  return [...byPath.entries()].map(([path, counts]) => ({ path, ...counts }));
}
