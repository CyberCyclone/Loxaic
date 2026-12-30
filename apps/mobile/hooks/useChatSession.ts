import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createChatSocket,
  sendNotificationFocus,
  sendChatMessage,
  sendRetry,
  sendContinue,
  sendCommand,
  subscribeStreams,
  askSendStatus,
  stopStream,
  approveTool,
  denyTool,
  getConversation,
  setChatMode,
  retryCheck,
  deleteConversation,
  getConversations,
  getMessages,
  isUnreachableError,
  updateConversation,
  type ServerMessage,
  type AttachmentRef,
  type PromptCacheStatus,
  type PromptStats,
  type ReviewMode,
  type ChatPermissionMode,
  type Conversation as ApiConversation,
} from '@loxaic/api-client';
import type { McpOverrides, ThinkingLevel } from '@loxaic/types';
import { useEndpoint, useServerKey } from './useEndpoint';
import { deviceIdentifier } from '@/lib/deviceId';
import { NOT_SENT_RECONNECTING, describeRequestError, isOffline } from '@/lib/connection';
import { onReconnectRequest, trackSocket, untrackSocket } from '@/lib/connectionMonitor';
import { beginRename, endRename, failedRenameOutcome, noteRenameBroadcast, queueRenameForPromotion, takePendingRename, type PendingRename } from '@/lib/renameSync';
import { lastUserId, readCachedConversations, removeCachedConversation, writeCachedConversation, writeCachedList } from '@/lib/message-cache';
import type { RunLimitsLink } from '@/lib/runLimits';
import { useSession } from '@/lib/session';
import { useDeviceRequests } from './useDeviceRequests';
import type { LocationChoice } from '@/lib/deviceRequest';
import type { Conversation, Message } from '@/lib/types';
import { prependOlder, withNewestPage, type HistoryPaging } from '@/lib/historyPages';
import { applyRewound, restoreReportLine } from '@/lib/rewind';
import { useOlderMessages } from './useOlderMessages';
import { applyEventToMsgs, applySnapshotToMsgs, isServerConvId, reconstructMessages } from '@/lib/streamMessages';
import { useToastHelper } from './useToastHelper';
import {
  ANSWER_CONFIRM_MS,
  approvalStreamId,
  pendingAfterSnapshot,
  restoringApproval,
  settlesApproval,
  staleFor,
  toPendingApproval,
  withAnswering,
  withoutAnswering,
  type Answerable,
  type CheckingCall,
  type PendingApproval,
} from '@/lib/pendingWaits';
import { checkingAfterEvent, checkingFromSnapshot } from '@/lib/agentRunState';
import { chatModeOf, followSelector, ModeReads, ownStoredMode, type SelectorSource } from '@/lib/modeSelector';
import { reviewingAfterEvent } from '@/lib/progressReview';
import { useRunReviewState } from './useRunReviewState';
import { followsTurnStarted, isNoRoom, lostSendNote, newClientRef, noRoomNotice, PendingSends, retrySend, settledByTurnStarted, type NoRoomNotice } from '@/lib/noRoom';
import { foldPromptStats, loadingAfter } from '@/lib/promptStats';
import { foldPromptCache } from '@/lib/promptCache';
import { foldStageCard, isStageActive, shouldInstallStageSnapshot, type StageCard } from '@/lib/stageCard';
import type { Promotion } from '@/lib/mcpSwitches';
import { localRunStart, syncFollowsRun } from '@/lib/runStart';
import { ConversationWatches } from '@/lib/conversationWatch';
import { rowBadgesFor, useRunNotices } from './useRunNotices';
import { setOpenConversation, useNoticeState } from './useNoticeState';
import { setUnreadMarks } from './useUnread';
import { marksFromList } from '@/lib/unreadStore';
import { placeInLine, type RunNotice } from '@/lib/runWatch';
import { isSubAgentEvent } from '@/lib/subAgents';
import { openingOnLoad } from '@/lib/chatOpening';
import { useSubAgentState } from './useSubAgentState';

export type { PendingApproval };

/** Per-conversation in-flight stream state — keyed by conversation id so
 * switching threads mid-response can never show one conversation's stop
 * button, elapsed timer, or model label on another. Preserved across a
 * socket reconnect (not cleared on close): the seq cursor (tracked in a ref,
 * not here) is what makes resuming
 * exact, and clearing on every drop would also reset the elapsed timer for
 * no reason. It's only ever cleared by an authoritative terminal status —
 * `stream.sync.status !== "active"` (already finished by the time we
 * caught up) or a live `stream.end`. */
interface StreamState {
  streamId: string;
  loadingModel: boolean;
  /** Place in the inference queue while this run waits for a slot, else null.
   * Per-conversation like the rest of this state, so switching threads shows
   * the right one's status rather than the last event's. */
  queuePosition: number | null;
  /** What the in-flight model request is evaluating — size, reuse, ETA —
   * from just before it is sent until its first output. */
  promptStats: PromptStats | null;
  /** A saved KV cache going back in before the request (lib/promptCache.ts),
   * until the reply's first output. */
  promptCache?: PromptCacheStatus | null;
  responseStartedAt: number;
  /** When the run began, on the server's clock (`stream.sync`'s
   * `started_at`), to tell which of two runs is the newer (`syncFollowsRun`). */
  startedAt?: number;
  model: string;
}

/** Minimum spacing between resync requests for the same stream. */
const RESYNC_COOLDOWN_MS = 500;
/** How long the server's "awaiting approval" may go without a prompt here
 * before the run is asked for afresh: long enough for the prompt that is on
 * its way to land first. */
const RESTORE_DELAY_MS = 1_500;
/** At most this often per thread, so a notice that is itself out of date does
 * not have the device asking again and again. */
const RESTORE_COOLDOWN_MS = 15_000;
/** How long that fresh look has to bring the prompt before the notice is
 * taken to be out of date (`restoringApproval`). */
const RESTORE_ANSWER_MS = 5_000;

/** This hook's socket, as the connection monitor knows it. The routine chat
 * screen uses this hook too; only one of the two is ever mounted. */
const SOCKET_KEY = 'chat';

/**
 * Which set of conversations this session is over.
 *
 * Chat passes nothing and behaves exactly as it always has. A routine passes
 * its own scope: the same socket, the same event handling, the same streaming
 * and approval state — over its own list, with the things that only make sense
 * for the Chat surface switched off.
 *
 * A parameter rather than a second copy of the hook, because what a routine
 * chat needs is nine tenths of this file: ~300 lines of WebSocket event
 * handling, resync cursors, per-conversation approval and check-in state. The
 * codebase already has one copy of that in `useAgentSession`, and a third
 * would be a third place to fix the next stream bug.
 */
export interface ChatScope {
  /** The conversations this session lists. */
  list: () => Promise<Conversation[]>;
  /** Which `kind` belongs here — the cache and the list are filtered by it. */
  kind: Conversation['kind'];
  /**
   * False for a scope whose conversations are made by something other than
   * typing into the composer. A routine chat exists because a run created it;
   * a send with nothing open would otherwise silently open a *chat*
   * conversation on the routines screen.
   */
  allowCreate: boolean;
  /**
   * False for a scope with no offline cache. A routine's chats are not read
   * back offline: they would take eviction slots from the user's own threads,
   * and the chat surface's own list write prunes anything it does not
   * recognise.
   */
  cache: boolean;
  /** Opened instead of the newest, when present and still in the list. */
  initialActiveId?: string | null;
}

/** The Chat surface's own scope: every conversation of kind `chat`, cached,
 * created implicitly by sending. Module-level so its identity is stable across
 * renders — it is in effect dependencies. */
const CHAT_SCOPE: ChatScope = {
  list: async () => {
    const convs = await getConversations();
    // Each surface shows only its own kind: general chats here, coding
    // sessions under Agent, routine runs under Routines. See #117 — and note
    // the server now excludes routine conversations from this endpoint
    // outright, so this filter is the second of two.
    //
    // An empty `kind` is a chat: the column postdates some rows.
    const chats = convs.filter((c) => (c.kind || 'chat') === 'chat');
    // The list is where each row's dot comes from (lib/unreadStore.ts).
    setUnreadMarks(marksFromList(chats));
    return chats.map(toConversation);
  },
  kind: 'chat',
  allowCreate: true,
  cache: true,
};

/** An API row as the surfaces hold it. Shared so a scope's own `list` does not
 * have to restate the mapping. */
export function toConversation(c: ApiConversation): Conversation {
  return {
    id: c.id,
    title: c.title,
    kind: (c.kind || 'chat') as Conversation['kind'],
    time: 'recent',
    model: c.modelPref?.model ?? '',
    location: 'server' as const,
    msgs: [],
    updatedAt: c.updatedAt,
    role: c.role ?? 'owner',
    permissionMode: c.permissionMode ?? null,
  };
}

/** `pendingMcp`: as on `useAgentSession` — MCP choices for a conversation
 * that does not exist yet, carried by the send that creates it. */
export function useChatSession(
  token: string | null,
  onStreamEnd?: () => void,
  scope: ChatScope = CHAT_SCOPE,
  pendingMcp?: { readonly current: McpOverrides | undefined },
  /** The context stage chosen (Context settings) for a conversation that does
   * not exist yet; carried by the send that creates it. */
  pendingStage?: { readonly current: number | undefined },
  /** The thinking level from the composer's `+` menu, read at send time and
   * carried by every send. Absent (routines) leaves it to the server. */
  thinking?: { readonly current: ThinkingLevel | undefined },
  /** The conversation's run limits (`useRunLimits`). Absent on a routine's chat. */
  runLimits?: { readonly current: RunLimitsLink | null },
  /** A new chat is already asked for as the screen mounts (the sidebar's New
   * chat from another screen): nothing is opened from the first list, not
   * even for a frame. Read once, on mount. */
  startFresh = false,
) {
  // Re-run the socket effect when the API endpoint changes, so a desktop
  // mode switch or a Settings change reconnects to the new host instead of
  // silently holding the old one until the app restarts.
  const endpoint = useEndpoint();
  // The cache's scope, not the request address: a desktop client's requests
  // go to a sidecar port that changes on every launch.
  const serverKey = useServerKey();
  const { user } = useSession();

  /** Where this user's cache lives. Null until both parts are known — caching
   * under a guessed scope would leak one user's threads to the next. */
  const cacheScope = useCallback(() => {
    if (!serverKey) return null;
    // Falls back to the remembered id: offline, the session bootstrap can't
    // reach the server, so `user` is null — and that is precisely when the
    // cache needs to be readable.
    const userId = user?.id ?? lastUserId(serverKey);
    if (!userId) return null;
    return { endpoint: serverKey, userId };
  }, [serverKey, user?.id]);

  // The history loader is a stable callback (it must not re-create per render
  // — `loadedConvIdsRef` dedupes against it), so it reads the scope through a
  // ref rather than closing over one that would go stale.
  const cacheScopeRef = useRef(cacheScope());
  /** Conversation ids whose messages came from the cache rather than a live
   * run, and so must yield to the server's history when it arrives. */
  const fromCacheRef = useRef(new Set<string>());
  useEffect(() => { cacheScopeRef.current = cacheScope(); }, [cacheScope]);
  // Empty, not demo fixtures. Seeding them meant a signed-in user always saw
  // fake threads ("Debug WebSocket reconnect" and friends) mixed into their
  // real ones, permanently — and made an unreachable server indistinguishable
  // from a populated account.
  const [conversations, setConversations] = useState<Conversation[]>([]);
  /** The Manual/Auto switch: the mode the next message goes out in, and the
   * one a run going on screen is switched to. Auto for a new chat. */
  const [mode, setModeState] = useState<ChatPermissionMode>('auto');
  // Read at send time, so a send never goes out in a mode one render old.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  /** Each conversation's live run's mode, as the server says it is (`run.mode`,
   * a snapshot's `mode`); absent with no run going. */
  const [runModeByConv, setRunModeByConv] = useState<Partial<Record<string, ChatPermissionMode>>>({});
  /** Which reads of a chat's stored mode are older than a pick (ModeReads). */
  const modeReadsRef = useRef(new ModeReads());
  /** Whether the list has come back at least once — the difference between
   * "this routine has never run" and "we haven't asked yet", which are
   * different screens. */
  const [listLoaded, setListLoaded] = useState(false);
  const [activeId, setActiveIdState] = useState<string | null>(null);
  // The last placeholder swapped for a server id. `useMcpSwitches` reads it to
  // tell that apart from someone opening another thread, which moves
  // `activeId` from pending to a server id just the same.
  const [promotion, setPromotion] = useState<Promotion | null>(null);
  // Read through a ref by the stable callbacks below (`setActiveId` must not
  // re-create per render — `loadedConvIdsRef` dedupes against its identity).
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  /** The list as of the last render, for callbacks that must *decide* from it.
   * An updater passed to `setConversations` is not a place to read a result
   * back out of — see handleDelete. */
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  // A rename this device asked for, by the id its row had at the time: whether
  // the server confirmed it (lib/renameSync.ts), and, for a row with no server
  // id yet, the name owed to it when `turn.started` gives it one.
  const renameAttempts = useRef(new Map<string, PendingRename>());
  const renameCarry = useRef(new Map<string, string>());
  // Scroll-back through a thread's history, a page at a time (#213).
  const applyOlder = useCallback((convId: string, older: Message[]) => {
    setConversations((prev) => prev.map((c) => (c.id === convId ? { ...c, msgs: prependOlder(c.msgs, older) } : c)));
  }, []);
  const olderMessages = useOlderMessages(applyOlder);
  const recordPaging = olderMessages.record;
  const forgetRemovedCursor = olderMessages.forgetRemoved;
  const hasOlderHistory = olderMessages.hasOlder;
  const [streamingByConv, setStreamingByConvState] = useState<Partial<Record<string, StreamState>>>({});
  // Keyed by conversation, unlike the agent surface's flat pendingApproval
  // (GitHub issue #1) — a background chat send that hits an approval must
  // never show its dialog over whatever conversation the user has switched
  // to, and switching back to it should find the dialog still there.
  const [pendingApprovalByConv, setPendingApprovalByConv] = useState<Partial<Record<string, PendingApproval>>>({});
  // Read by Allow and Deny, which have to name the run that asked.
  const pendingApprovalByConvRef = useRef<Partial<Record<string, PendingApproval>>>({});
  pendingApprovalByConvRef.current = pendingApprovalByConv;
  /** The call auto mode's permission check is judging, per conversation:
   * the run is busy, and says nothing else while it lasts. */
  const [checkingByConv, setCheckingByConv] = useState<Partial<Record<string, CheckingCall>>>({});
  const checkingByConvRef = useRef<Partial<Record<string, CheckingCall>>>({});
  checkingByConvRef.current = checkingByConv;
  /** Changes whatever a person could answer in one conversation: its
   * approval, and its call under the permission check. */
  const updateWaits = useCallback((convId: string, update: <T extends PendingApproval | CheckingCall>(wait: T) => T | null) => {
    const apply = <T extends PendingApproval | CheckingCall>(prev: Partial<Record<string, T>>): Partial<Record<string, T>> => {
      const have = prev[convId];
      const next = have && update(have);
      return next && next !== have ? { ...prev, [convId]: next } : prev;
    };
    setPendingApprovalByConv(apply);
    setCheckingByConv(apply);
  }, []);
  /** When each conversation last asked for a run afresh because the server
   * said it waits on a person this device has no prompt for. */
  const restoreAskedAtRef = useRef<Partial<Record<string, number>>>({});
  /** Per conversation, the notice whose fresh look brought no prompt. */
  const [restoreSpent, setRestoreSpent] = useState<Partial<Record<string, RunNotice>>>({});
  /** A progress review under way, per conversation — keyed for the same
   * reason as the approvals above. Nobody answers it; it is only said. */
  const [reviewingByConv, setReviewingByConv] = useState<Partial<Record<string, ReviewMode>>>({});
  // Every review's card, a thread's and a sub-agent's alike — see the hook.
  const runReviews = useRunReviewState();
  const { loadFor: loadRunReviews, onSync: onReviewSync, onEvent: onReviewEvent, onEnd: onReviewEnd } = runReviews;
  // The latest step of a context-stage switch, per conversation. Client-only:
  // the server writes no message for it (see lib/stageCard.ts), and it is kept
  // after the switch ends so "extended to 512K" stays readable.
  const [stageCardByConv, setStageCardByConv] = useState<Partial<Record<string, StageCard>>>({});
  // Stage runs whose card the person has dismissed (sent again, or the run was
  // stopped before it said anything): a reconnect's catch-up must not bring them back.
  const droppedStageStreams = useRef(new Set<string>());
  /** Runs a rewind or retry removed (#166). Their logs are deleted, but a
   * snapshot or event already on its way would put their messages back. */
  const rewoundStreamsRef = useRef(new Set<string>());
  /** Threads a rewind emptied: cached as empty once, which the settle effect
   * below otherwise never does. */
  const rewoundEmptyRef = useRef(new Set<string>());
  /** The person is sending again: a finished switch's card has said its piece.
   * Done here, at the send, not on the run's own `message.start`: that event
   * is written before this client's subscription exists, so it reaches the
   * client inside the catch-up snapshot and never as a live event — the card
   * stayed above the newest reply. */
  const dismissStageCard = useCallback((convId: string) => {
    setStageCardByConv((prev) => {
      const card = prev[convId];
      if (!card || isStageActive(card)) return prev;
      droppedStageStreams.current.add(card.streamId);
      return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
    });
  }, []);
  /** Which conversation the user asked to stop — see useAgentSession for why
   * this is keyed by id and why it exists at all (#113). */
  const [stoppingConvId, setStoppingConvId] = useState<string | null>(null);
  const { showToast } = useToastHelper();

  const wsRef = useRef<WebSocket | null>(null);
  const loadingRef = useRef(false);
  /** What each stream's failed message said — see useAgentSession for why a
   * run-level error is only toasted when it differs. */
  const lastMessageErrorRef = useRef(new Map<string, string>());
  // Held in a ref rather than read from the WS effect's closure: the effect
  // only re-runs on [token], and adding an inline callback to its deps would
  // tear down and rebuild the socket on every render of the parent screen.
  const onStreamEndRef = useRef(onStreamEnd);
  onStreamEndRef.current = onStreamEnd;
  // A ref alongside the state: the WS effect's closure is only re-created on
  // [token], so reading `activeId` state directly inside it would be stale
  // the moment the user switches threads mid-stream. Route deltas by this
  // instead (falls back to the event's own conversation_id when unset).
  const activeIdRef = useRef<string | null>(null);
  // A new chat the user asked for, so a list that lands after it does not
  // open the newest thread over it. Cleared by choosing any conversation.
  const freshRef = useRef(startFresh);
  const streamingByConvRef = useRef<Partial<Record<string, StreamState>>>({});
  const pendingLocalIdRef = useRef<string | null>(null);
  const pendingModelRef = useRef<string | null>(null);
  // The optimistic user bubble pushed by handleSend has no server id yet;
  // the server's own `message.start` for that same message arrives moments
  // later with a real one. Without renaming the optimistic entry in place,
  // `message.start`'s id-based dedup never matches it and appends a second,
  // duplicate bubble for every single send.
  const pendingUserMsgIdRef = useRef<string | null>(null);
  // Sends not yet accepted, by the `client_ref` they went out with, so a
  // refusal arriving as a socket `error` (no room for the model behind pinned
  // ones — nothing was written server-side) takes back its own bubble and
  // returns its text, whatever else was sent meanwhile.
  const sendsRef = useRef(new PendingSends());
  const [noRoom, setNoRoom] = useState<NoRoomNotice | null>(null);
  /** A message given back to the message box: a send the server turned out
   * never to have heard of (`send.unknown`). The token makes the same text
   * twice still count as a change. */
  const [returnedText, setReturnedText] = useState<{ token: number; text: string } | null>(null);
  const rollBackSendRef = useRef<(msgId: string, localConvId: string | null) => void>(() => undefined);
  /** Last time we asked the server to resync a given stream — see the gap
   * handler below for why this needs a floor. */
  const lastResyncAtRef = useRef<Record<string, number>>({});
  /**
   * Last applied seq per stream, tracked here rather than in React state.
   * This has to update the instant an event is handled: several deltas
   * routinely arrive within a single tick, and a cursor that only advances
   * when React flushes would still read as stale for the rest of that batch,
   * making every event after the first look like a gap and get dropped.
   */
  const cursorsRef = useRef<Partial<Record<string, number>>>({});

  // A thread's sub-agents — see useAgentSession. Plain chat never spawns one
  // (the server does not offer it the tool), but a routine's run does, and its
  // chats are this hook's too.
  /** Asks for a conversation's run afresh: a subscribe naming it at cursor 0
   * is answered with a whole snapshot (delivery.ts), which says what the run
   * waits on now. */
  const resyncRun = useCallback((convId: string, streamId?: string) => {
    const ws = wsRef.current;
    if (!ws) return;
    const stream = streamId ?? streamingByConvRef.current[convId]?.streamId;
    subscribeStreams(ws, convId, stream ? { [stream]: 0 } : {});
  }, []);
  const subAgents = useSubAgentState({ wsRef, cursorsRef, showToast, resyncParent: resyncRun });
  // Location requests (`get_location`) waiting on this person's device.
  const device = useDeviceRequests({ wsRef, me: user?.id, showToast });
  const deviceRef = useRef(device);
  deviceRef.current = device;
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

  // Which of the listed conversations have a run going (#282). Rides this
  // surface's own socket; the rules are in lib/runWatch.ts.
  const {
    notices: runNotices,
    watch: watchRunRows,
    onSocketOpen: onRunSocketOpen,
    observe: observeRunNotice,
    forget: forgetRunNotice,
  } = useRunNotices(wsRef);

  // In-app notifications (components/shell/NoticeBanner.tsx). The same socket,
  // folded the same way: a notice is about a thread nobody has open, so it has
  // no branch in the switch below. Held here because this is the hook that owns
  // the socket; the shell renders it.
  const { observe: onNotice } = useNoticeState(activeId);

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

  const clearStream = useCallback(
    (id: string) => {
      setStreamingByConv((prev) => {
        if (!(id in prev)) return prev;
        return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id));
      });
      setStoppingConvId((prev) => (prev === id ? null : prev));
    },
    [setStreamingByConv],
  );

  // Threads whose history has been fetched (or is in flight). The mount-time
  // load below only ever covered the single most recent thread, so switching
  // to any older one left it permanently empty — nothing else backfills it
  // (stream.subscribe replays live runs, not cold history).
  const loadedConvIdsRef = useRef<Set<string>>(new Set());

  // Which conversations this socket has subscribed to, and so is told of new
  // runs on (lib/conversationWatch.ts). One subscribe per conversation per
  // socket is enough: the server keeps the watch for the socket's life.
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

  /** A chat's last mode, as the server stored it or a pick here set it. */
  const recordThreadMode = useCallback((convId: string, next: ChatPermissionMode | null) => {
    setConversations((prev) =>
      prev.some((c) => c.id === convId && (c.permissionMode ?? null) !== next)
        ? prev.map((c) => (c.id === convId ? { ...c, permissionMode: next } : c))
        : prev,
    );
  }, []);
  /** Read the chat's stored mode again — see useAgentSession. */
  const refreshThreadMode = useCallback((convId: string) => {
    const token = modeReadsRef.current.start(convId);
    getConversation(convId)
      .then((c) => {
        // A pick made while this read was out is newer than its reply.
        if (modeReadsRef.current.fresh(convId, token)) recordThreadMode(convId, chatModeOf(c.permissionMode));
      })
      .catch(() => undefined);
  }, [recordThreadMode]);

  const setActiveId = useCallback((id: string | null) => {
    activeIdRef.current = id;
    // Told to the shell's notification socket, which belongs to no screen and so
    // cannot work this out for itself (hooks/useNotificationSocket.ts).
    setOpenConversation(id);
    // And to the server, which suppresses a device already looking at the thread.
    // Only a real id: a local one names a thread the server has never heard of.
    sendNotificationFocus(wsRef.current, id && isServerConvId(id) ? id : null);
    if (id) freshRef.current = false;
    setActiveIdState(id);
    // Optimistic local ids (created before the server assigns a real
    // one — see handleSend below) aren't fetchable: the server has never
    // heard of them, and the id gets swapped for the real one as soon as
    // turn.started arrives, no fetch required.
    if (!id || !isServerConvId(id)) return;
    refreshThreadMode(id);
    // Its progress reviews so far: their cards, after a reload.
    loadRunReviews(id);
    // What a routine's runs spawned before this session. Not asked for a
    // plain chat, which has none to list.
    if (scopeRef.current.kind === 'routine') loadSubAgents(id);
    // Watch the conversation, so a run this client did not start reaches it:
    // a routine firing on a schedule, an automatic compaction after a turn,
    // another device's send. Sent *after* the history fetch settles, because a
    // snapshot landing first fills the thread and the history fill below only
    // applies to an empty one, so the older messages would be dropped.
    if (loadedConvIdsRef.current.has(id)) {
      watchConversation(id);
      return;
    }
    loadedConvIdsRef.current.add(id);
    getMessages(id)
      .then((page) => {
        const msgs = reconstructMessages(page.messages);
        if (msgs.length === 0) {
          watchConversation(id);
          return;
        }
        // A thread populated *from the cache* is overwritten by the server's
        // history — otherwise messages added from another device never appear
        // and the stale copy is written straight back to the cache. A thread
        // a live run (or a reconnect's snapshot) already started filling keeps
        // those messages, with the history merged in by position.
        const fromCache = fromCacheRef.current.has(id);
        fromCacheRef.current.delete(id);
        // The page is always applied — merged around whatever got there
        // first, never skipped — so its cursor always describes the
        // thread and can be recorded unconditionally (withNewestPage).
        recordPaging(id, page);
        setConversations((prev) => {
          const next = prev.map((c) => (c.id === id ? { ...c, msgs: withNewestPage(c.msgs, msgs, fromCache) } : c));
          // Cache the thread as it now stands, so it can be read back offline.
          const scope = scopeRef.current.cache ? cacheScopeRef.current : null;
          const conv = next.find((c) => c.id === id);
          if (scope && conv) writeCachedConversation(scope.endpoint, scope.userId, conv);
          return next;
        });
        watchConversation(id);
      })
      .catch(() => {
        loadedConvIdsRef.current.delete(id);
        // Still subscribe: a failed history read says nothing about whether a
        // run is going right now, and the live stream is the more urgent half.
        // Whether the host is gone is the connection monitor's to decide: the
        // request already reported what it learned (lib/connectionMonitor.ts).
        watchConversation(id);
      });
  }, [recordPaging, watchConversation, loadSubAgents, loadRunReviews, refreshThreadMode]);

  /** Renames the pending optimistic user bubble (if any) to its real
   * server-assigned id, in place — call this before any id-based upsert of
   * that same message, so it updates rather than duplicates. */
  const promotePendingUserMsg = useCallback((convId: string, realId: string) => {
    const pending = pendingUserMsgIdRef.current;
    if (!pending) return;
    pendingUserMsgIdRef.current = null;
    setConversations((prev) =>
      prev.map((c) =>
        c.id === convId ? { ...c, msgs: c.msgs.map((m) => (m.id === pending ? { ...m, id: realId } : m)) } : c,
      ),
    );
  }, []);

  /**
   * Re-read the scope's list from the server.
   *
   * Extracted from the mount effect so a routine screen can call it after
   * starting a run — that run's chat did not exist a moment ago, and nothing
   * else would bring it into the list.
   */
  const refreshList = useCallback(async () => {
    const active = scopeRef.current;
    const freshMode = modeReadsRef.current.startAll();
    try {
      const apiConversations = await active.list();
      // A row whose chat was picked a mode while the list was out keeps the
      // pick: the list's is from before it (ModeReads).
      const pickedSince = new Set(apiConversations.filter((c) => !freshMode(c.id)).map((c) => c.id));
      // Built outside the updater so the *merged* list — cached messages
      // kept — is what reaches the cache. Passing `apiConversations` (every
      // entry `msgs: []`) wrote an empty message list over every cached
      // thread on each online start, defeating the cache it was feeding.
      let merged: Conversation[] = apiConversations;
      setConversations((prev) => {
        const byId = new Map(prev.map((c) => [c.id, c]));
        merged = apiConversations.map((c) => {
          const had = byId.get(c.id);
          return { ...c, msgs: had?.msgs ?? [], ...(had && pickedSince.has(c.id) ? { permissionMode: had.permissionMode } : {}) };
        });
        // A conversation created optimistically while this fetch was in
        // flight (`c<timestamp>`) can't be in the server's list yet; a pure
        // rebuild from the server deleted it — and the message in it — from
        // under the user, then jumped them to an unrelated thread.
        const inFlight = prev.filter((c) => !isServerConvId(c.id));
        return [...inFlight, ...merged];
      });
      const scope = active.cache ? cacheScopeRef.current : null;
      if (scope) writeCachedList(scope.endpoint, scope.userId, merged);
      // From the *filtered* list, not the raw one. Selecting `convs[0]`
      // meant Chat could open — and then send into — an agent run: the list
      // hid it, but the active id still pointed at it, so a message typed
      // under Chat was written to an agent conversation. Worse than the
      // display leak it accompanied, because it misroutes user content
      // rather than just showing an extra row (#117).
      // A scope may ask for a particular conversation (a routine screen
      // opened on `?c=`), and falls back to the newest when that one is not
      // in the list — deleted, or belonging to another routine.
      const opening = openingOnLoad({
        activeId: activeIdRef.current,
        fresh: freshRef.current,
        listIds: merged.map((c) => c.id),
        wanted: active.initialActiveId,
      });
      if (opening) setActiveId(opening);
      setListLoaded(true);
    } catch {
      // Still "loaded": the screen has to be able to tell "no chats yet" from
      // "still asking", and a failure is neither — it says so through the
      // offline banner instead of leaving a permanent spinner.
      setListLoaded(true);
    }
  }, [setActiveId]);

  /**
   * A different scope is a different list, so start over.
   *
   * The mount effect below keys on `token`, which does not change when one
   * routine's screen is reused for another — expo-router may keep the `[id]`
   * component mounted across a param change, and the screen would then be
   * showing the previous routine's chats with `activeId` still pointing into
   * them. Chat never reaches this: `CHAT_SCOPE` is a module constant, so the
   * identity it compares against never moves.
   */
  const lastScopeRef = useRef(scope);
  useEffect(() => {
    if (lastScopeRef.current === scope) return;
    lastScopeRef.current = scope;
    loadedConvIdsRef.current.clear();
    activeIdRef.current = null;
    freshRef.current = false;
    setActiveIdState(null);
    setConversations([]);
    setListLoaded(false);
    loadingRef.current = true;
    void refreshList().finally(() => {
      loadingRef.current = false;
    });
  }, [scope, refreshList]);

  // Cached conversations first, then the server's list.
  //
  // The cache renders immediately so an unreachable host shows the user their
  // threads instead of an empty sidebar; the fetch then replaces it wholesale.
  // A failure is no longer swallowed: it marks the app offline, which is what
  // the banner and the disabled composer key on. Previously this
  // `.catch(() => undefined)` meant a dead server looked identical to a fresh
  // account with nothing in it.
  useEffect(() => {
    if (!token || loadingRef.current) return;
    loadingRef.current = true;

    const scope = scopeRef.current.cache ? cacheScope() : null;
    if (scope) {
      // Filtered on read as well as on fetch: the cache was written from the
      // same unfiltered list, so one already on disk holds agent runs. The
      // fetch rewrites it, but this render happens first — and on an offline
      // start there is no fetch to rewrite anything (#117).
      const cached = readCachedConversations(scope.endpoint, scope.userId)
        .filter((c) => c.kind === scopeRef.current.kind);
      if (cached.length > 0) {
        // Remembered so the history fetch knows these came from the cache and
        // may overwrite them — see loadHistory.
        for (const c of cached) fromCacheRef.current.add(c.id);
        setConversations((prev) => {
          const existing = new Set(prev.map((c) => c.id));
          return [...cached.filter((c) => !existing.has(c.id)), ...prev];
        });
        // Open the newest cached thread straight away. Selecting a
        // conversation was previously only done on the fetch's success path,
        // so an offline start left the list populated but nothing open — the
        // message view never mounted and the user saw an empty pane where
        // their conversation should be.
        const opening = openingOnLoad({
          activeId: activeIdRef.current,
          fresh: freshRef.current,
          listIds: cached.map((c) => c.id),
        });
        if (opening) setActiveId(opening);
      }
    }

    void refreshList().finally(() => {
      loadingRef.current = false;
    });
    // `setActiveId` is stable by construction (an empty dep list — see its
    // definition, where `loadedConvIdsRef` dedupes against its identity), but
    // the rule cannot see that across the ref it reads the scope through.
  }, [token, refreshList, cacheScope, setActiveId]);

  /**
   * Keep the cache in step with what is on screen.
   *
   * The list fetch alone is not enough: a conversation created *during* this
   * session — the common case, since you have to talk to it to have anything
   * worth caching — would only be written when the list is next fetched,
   * which may be after the server has already gone away.
   *
   * Written when a conversation *settles* rather than on a timer. A debounce
   * looked simpler but loses the write outright if the app reloads or quits
   * inside the window, which is exactly the moment that matters ("I closed it
   * right after reading the reply"). Skipping conversations that are still
   * streaming avoids a write per token without needing one.
   */
  const cachedIdentityRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const scope = scopeRef.current.cache ? cacheScope() : null;
    if (!scope) return;
    for (const conversation of conversations) {
      if (!isServerConvId(conversation.id)) continue;
      if (conversation.msgs.length === 0 && !rewoundEmptyRef.current.delete(conversation.id)) continue;
      if (streamingByConv[conversation.id]) continue;
      // A cheap identity covering what the cache actually stores. Length alone
      // missed every change that isn't a new message — a rename, a model
      // switch — so the cache kept the old value until the host went down and
      // the user saw the auto-generated title in the offline sidebar.
      const last = conversation.msgs.at(-1);
      const identity = `${String(conversation.msgs.length)}|${conversation.title}|${conversation.model}|${String(last?.id)}|${String(last?.text.length)}`;
      if (cachedIdentityRef.current[conversation.id] === identity) continue;
      cachedIdentityRef.current[conversation.id] = identity;
      writeCachedConversation(scope.endpoint, scope.userId, conversation);
    }
  }, [conversations, streamingByConv, cacheScope]);

  // Keep the liveness watch in step with the list (#282). Any change to the
  // rows — a refresh, a new thread, a placeholder promoted by `turn.started`,
  // a delete — goes through this array, so one effect on it is the whole
  // rule; `watch` itself dedupes an identical set.
  useEffect(() => {
    watchRunRows(conversations.map((c) => c.id));
  }, [conversations, watchRunRows]);

  // Live streaming socket. A dropped connection no longer needs a reconcile
  // poll: every event carries a monotonic per-stream `seq`, so reconnecting
  // is just re-sending `stream.subscribe` with the last-applied seq per
  // conversation — the server folds its durable log into one `stream.sync`
  // snapshot (covering both "still generating, catch me up" and "finished
  // while I was gone" in the same reply) and resumes live deltas from there.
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
      // The open sub-agent panel's own stream — see useAgentSession.
      resubscribeSubAgents();
    };

    const onEvent = (event: ServerMessage) => {
      // The thread list's liveness notices are consumed here and fall through
      // every branch of this switch (#282).
      observeRunNotice(event);
      // In-app notifications, the same way: a notice is about a thread nobody
      // has open, so it belongs to no branch of this switch. The shell renders
      // whatever this folds (components/shell/NoticeBanner.tsx).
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
        if (localId && localId !== realId) {
          setConversations((prev) =>
            prev.some((c) => c.id === localId)
              ? prev.map((c) => (c.id === localId ? { ...c, id: realId } : c))
              : prev,
          );
        }
        // A name chosen while this row had no id (renamed offline, or renamed
        // as a fork) is owed to the row the server just made. The local row's
        // title already travelled through the swap above; this writes it to the
        // real row, whose insert named it after the first message. Best-effort
        // like the model patch below: a list fetch that lands first shows the
        // auto-title for a moment, and the next fetch follows this.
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
        // A sub-agent's own stream — see useAgentSession.
        if (isSubAgentConv(convId)) {
          onSubAgentStreamSync(event, arrivedAt);
          return;
        }
        onSubAgentSync(convId, event.snapshot, event.server_now, arrivedAt);
        const userMsg = event.snapshot.messages.find((m) => m.author_type === 'user');
        if (userMsg) promotePendingUserMsg(convId, userMsg.message_id);
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? { ...c, msgs: applySnapshotToMsgs(c.msgs, event.snapshot, { olderUnloaded: hasOlderHistory(convId), serverNow: event.server_now, now: arrivedAt }) }
              : c,
          ),
        );
        // Same "is this sync for the run we're actually tracking" guard as
        // clearStream below — an older run's catch-up sync must not clobber a
        // still-active different run's approval state. A newer active run's
        // does count: it is the run followed from here on (tracking moves to
        // it below), and a stale tracked id — a `stream.end` lost with a
        // socket — used to drop its question for good (`syncFollowsRun`).
        const follows = syncFollowsRun(streamingByConvRef.current[convId], event);
        if (follows) {
          setPendingApprovalByConv((prev) => {
            const pa = event.snapshot.pending_approval;
            const next = pendingAfterSnapshot(prev[convId], pa ? toPendingApproval(pa, arrivedAt, event.server_now, event.stream_id) : null);
            if (!next) {
              if (!(convId in prev)) return prev;
              return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
            }
            return { ...prev, [convId]: next };
          });
          setCheckingByConv((prev) => {
            const next = pendingAfterSnapshot(prev[convId], checkingFromSnapshot(event.snapshot, event.status, event.stream_id));
            if (!next) {
              if (!(convId in prev)) return prev;
              return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
            }
            return { ...prev, [convId]: next };
          });
          deviceRef.current.onSync(convId, event.stream_id, event.snapshot, event.server_now, arrivedAt);
          setReviewingByConv((prev) => {
            const mode = event.status === 'active' ? event.snapshot.reviewing?.mode : undefined;
            if (!mode) {
              if (!(convId in prev)) return prev;
              return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
            }
            return prev[convId] === mode ? prev : { ...prev, [convId]: mode };
          });
        }
        const stageSnapshot = event.snapshot.context_stage;
        if (stageSnapshot) {
          setStageCardByConv((prev) => {
            const have = prev[convId];
            // An older finished run's catch-up must not replace a newer card,
            // nor bring back one that was dismissed.
            if (!shouldInstallStageSnapshot({ have, dropped: droppedStageStreams.current, streamId: event.stream_id, runActive: event.status === 'active' })) return prev;
            return { ...prev, [convId]: foldStageCard(have ?? null, event.stream_id, stageSnapshot, Date.now()) };
          });
        }
        // The run's mode now (#311), for the switch to follow.
        setRunModeByConv((prev) => {
          const tracked = streamingByConvRef.current[convId];
          if (tracked && tracked.streamId !== event.stream_id && event.status !== 'active') return prev;
          const next = event.status === 'active' ? chatModeOf(event.snapshot.mode) : null;
          if ((prev[convId] ?? null) === next) return prev;
          if (!next) return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
          return { ...prev, [convId]: next };
        });
        if (event.status !== 'active') {
          // A reconnect's catch-up re-syncs the conversation's last few
          // runs, not just the current one — an older, already-finished
          // run's sync arriving here must not wipe tracking for a
          // genuinely still-active *different* run in the same
          // conversation. Only clear if this sync is for the stream we're
          // actually tracking (or nothing is tracked, so there's nothing to
          // protect).
          const tracked = streamingByConvRef.current[convId];
          if (!tracked || tracked.streamId === event.stream_id) clearStream(convId);
        } else if (follows) {
          // Either updates a stream we already knew was in flight, or
          // discovers one we didn't (app restart mid-stream, another
          // device's send) — in the latter case there's no local record of
          // when it truly started or which model, so approximate from here
          // and the snapshot's own assistant message.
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
                    // `run.queued` is only re-emitted when the queue moves, so
                    // a client that (re)connects while its run sits at a stable
                    // position hears nothing further until the run ahead ends —
                    // the snapshot is its only source for the wait.
                    queuePosition: event.snapshot.queued?.position ?? null,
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
          // Gap — a delta was missed (backpressure drop, brief hiccup).
          // Re-subscribe from our last-known cursor to resync exactly rather
          // than silently rendering out-of-order/incomplete text.
          //
          // Rate-limited: a resync is not instantaneous, so without this every
          // event arriving in the meantime asks for another one. At streaming
          // rates that is hundreds of requests a second, and since each reply
          // carries a full snapshot it saturates the socket badly enough to
          // cause the very drops it is trying to repair.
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
        // A child's start, progress or end on this run's stream: nothing
        // about this run itself — see useAgentSession.
        if (isSubAgentEvent(event.event)) {
          onSubAgentEvent(convId, event.event, arrivedAt);
          return;
        }
        setStreamingByConv((prev) =>
          prev[convId]?.streamId === event.stream_id
            ? {
                ...prev,
                [convId]: {
                  ...prev[convId],
                  // `prompt.stats` follows `model.loading` before the first
                  // token, and must not end the "Loading model…" phase —
                  // unless it carries the backend's progress, which only a
                  // loaded model evaluating the prompt can report.
                  loadingModel: loadingAfter(prev[convId].loadingModel, event.event),
                  promptStats: foldPromptStats(prev[convId].promptStats, event.event),
                  promptCache: foldPromptCache(prev[convId].promptCache ?? null, event.event),
                  // Cleared by anything that is not itself a queue update:
                  // every other event means the run is past the queue, and a
                  // stale position would keep claiming otherwise.
                  queuePosition:
                    event.event.kind === 'run.queued' ? event.event.position : null,
                },
              }
            : prev,
        );
        if (event.event.kind === 'message.start' && event.event.author_type === 'user') {
          promotePendingUserMsg(convId, event.event.message_id);
        }
        setConversations((prev) =>
          prev.map((c) => (c.id === convId ? { ...c, msgs: applyEventToMsgs(c.msgs, event.event, arrivedAt) } : c)),
        );
        const inner = event.event;
        if (inner.kind === 'context.stage') {
          const { kind: _kind, ...status } = inner;
          setStageCardByConv((prev) => ({ ...prev, [convId]: foldStageCard(prev[convId] ?? null, event.stream_id, status, Date.now()) }));
        } else if (inner.kind === 'message.start' && inner.author_type === 'user') {
          // The person sent again: the last switch's card has said its piece.
          // Not when it came from this very run — a new conversation's card
          // arrives in the run that carries its first message.
          setStageCardByConv((prev) => {
            const have = prev[convId];
            if (!have || have.streamId === event.stream_id) return prev;
            droppedStageStreams.current.add(have.streamId);
            return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
          });
        }
        deviceRef.current.onEvent(convId, event.stream_id, inner, arrivedAt);
        if (inner.kind === 'run.mode') {
          const next = chatModeOf(inner.mode);
          if (next) setRunModeByConv((prev) => (prev[convId] === next ? prev : { ...prev, [convId]: next }));
        }
        if (inner.kind === 'check.start' || inner.kind === 'check.end' || inner.kind === 'tool.result') {
          setCheckingByConv((prev) => {
            const have = prev[convId] ?? null;
            const next = checkingAfterEvent(have, inner, event.stream_id);
            if (next === have) return prev;
            if (!next) return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
            return { ...prev, [convId]: next };
          });
        }
        if (inner.kind === 'approval.request') {
          setPendingApprovalByConv((prev) => ({
            ...prev,
            [convId]: toPendingApproval(inner, Date.now(), undefined, event.stream_id),
          }));
        } else if (inner.kind === 'tool.result' || inner.kind === 'approval.resolved' || inner.kind === 'check.start') {
          // Answered (here or elsewhere), being checked again, or over: the server's word, never
          // the send, is what takes the prompt away.
          setPendingApprovalByConv((prev) => {
            if (!settlesApproval(prev[convId], inner)) return prev;
            return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
          });
        } else if (inner.kind === 'run.review.start' || inner.kind === 'run.review.end') {
          setReviewingByConv((prev) => {
            const next = reviewingAfterEvent(prev[convId] ?? null, inner);
            if (next === (prev[convId] ?? null)) return prev;
            if (next === null) return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
            return { ...prev, [convId]: next };
          });
        }
        if (inner.kind === 'message.end' && inner.status === 'error' && inner.error) {
          // See useAgentSession: remembered so stream.end can tell whether its
          // run-level reason is something the bubble is not already saying.
          lastMessageErrorRef.current.set(event.stream_id, inner.error);
        }
      } else if (event.type === 'stream.end') {
        onReviewEnd(event.conversation_id, event.stream_id);
        // A sub-agent's stream ending is not this thread's — see
        // useAgentSession.
        if (isSubAgentConv(event.conversation_id)) {
          onSubAgentStreamEnd(event);
          return;
        }
        // The message's own final state (text/usage/status) already landed
        // via its `message.end` stream.event, which is guaranteed to have
        // arrived first — WS delivery is ordered, and the server only sends
        // stream.end after the producer's last flush completes. This just
        // clears the "something is streaming" UI state.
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
        // Safety net: a run that ends without an explicit tool.result for a
        // still-pending call (denied via timeout, aborted) must not leave a
        // dialog on screen for a call nothing will ever resolve.
        setPendingApprovalByConv((prev) => {
          const convId = event.conversation_id;
          if (!(convId in prev)) return prev;
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        // Nor a location request, nor a check, nor the run's mode.
        deviceRef.current.onStreamEnd(event.conversation_id);
        setRunModeByConv((prev) => {
          const convId = event.conversation_id;
          if (!(convId in prev)) return prev;
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        setCheckingByConv((prev) => {
          const convId = event.conversation_id;
          if (!(convId in prev)) return prev;
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        // A review cannot outlive its run.
        setReviewingByConv((prev) => {
          const convId = event.conversation_id;
          if (!(convId in prev)) return prev;
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        // The run-level reason, which no message row carries — the step limit
        // used to be exactly that and nothing showed it (#157). Only when the
        // failed message is not already saying the same thing in red.
        if (event.status === 'error' && event.error && isNoRoom(event) && event.conversation_id === activeIdRef.current) {
          // Mid-run: the message is in the thread already, failed in red. Only
          // for the thread on screen — the modal's "choose a model" acts on
          // that one, and a background thread's failure is in its own thread.
          setNoRoom({ message: event.error, text: null, hadAttachments: false });
        } else if (event.status === 'error' && event.error && lastMessageErrorRef.current.get(event.stream_id) !== event.error) {
          showToast(event.error, 6000);
        }
        lastMessageErrorRef.current.delete(event.stream_id);
        // A run may have JIT-loaded the model, which changes the context
        // window out from under a model list fetched at mount.
        onStreamEndRef.current?.();
      } else if (event.type === 'approval.stale') {
        // An answer that reached nothing: answered elsewhere, withdrawn, or
        // the run is over. The prompt is offered again and the run asked for
        // afresh, which removes it if it is really gone.
        const waiting: Partial<Record<string, Answerable>>[] = [pendingApprovalByConvRef.current, checkingByConvRef.current];
        for (const waits of waiting) {
          for (const [convId, wait] of Object.entries(waits)) {
            if (!staleFor(wait, event.call_id, event.stream_id)) continue;
            updateWaits(convId, withoutAnswering);
            resyncRun(convId, event.stream_id ?? wait?.streamId);
          }
        }
        // Or a sub-agent's question answered here.
        onSubAgentStale(event.call_id, event.stream_id);
      } else if (event.type === 'conversation.limits') {
        // Its owner flipped a switch, maybe on another device.
        runLimits?.current?.onChange(event.conversation_id, {
          progressReviewOff: event.progress_review_off,
        });
      } else if (event.type === 'conversation.mode') {
        // The owner picked or sent on another device (or this one).
        modeReadsRef.current.moved(event.conversation_id);
        recordThreadMode(event.conversation_id, chatModeOf(event.mode));
      } else if (event.type === 'conversation.renamed') {
        // Its owner renamed it, here or on another device: the sidebar row and
        // the open header both read the row's title, so one update moves both —
        // and the cache identity below includes the title, so a device that
        // loses its host next keeps the name rather than the auto-title.
        // A broadcast naming this device's in-flight attempt is its proof the
        // write landed, kept even for the echo of our own Save: if the PATCH's
        // response is the part that gets lost, the catch must not revert a
        // name the server has.
        noteRenameBroadcast(renameAttempts.current, event);
        setConversations((prev) =>
          prev.map((c) => (c.id === event.conversation_id && c.title !== event.title ? { ...c, title: event.title } : c)),
        );
      } else if (event.type === 'conversation.rewound') {
        // Here or on another device: messages left the end of a thread.
        const convId = event.conversation_id;
        const removedStreams = new Set(event.removed_stream_ids);
        for (const streamId of removedStreams) {
          rewoundStreamsRef.current.add(streamId);
          cursorsRef.current[streamId] = undefined;
          lastMessageErrorRef.current.delete(streamId);
        }
        const tracked = streamingByConvRef.current[convId];
        if (tracked && removedStreams.has(tracked.streamId)) {
          clearStream(convId);
          // Its review went with it.
          setReviewingByConv((prev) => {
            if (!(convId in prev)) return prev;
            return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
          });
        }
        setPendingApprovalByConv((prev) => {
          const pa = prev[convId];
          if (!pa?.streamId || !removedStreams.has(pa.streamId)) return prev;
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        deviceRef.current.onRewound(convId, removedStreams);
        setCheckingByConv((prev) => {
          const checking = prev[convId];
          if (!checking || !removedStreams.has(checking.streamId)) return prev;
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        setStageCardByConv((prev) => {
          const card = prev[convId];
          if (!card || !removedStreams.has(card.streamId)) return prev;
          droppedStageStreams.current.add(card.streamId);
          return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== convId));
        });
        forgetSpawnedBy(convId, event.removed_ids);
        // The reviews that followed the removed rows went with them: the
        // stored listing is asked again, and replaces what is held.
        loadRunReviews(convId);
        setConversations((prev) =>
          prev.map((c) => {
            if (c.id !== convId) return c;
            const msgs = applyRewound(c.msgs, event);
            if (msgs.length === 0) rewoundEmptyRef.current.add(convId);
            return msgs === c.msgs ? c : { ...c, msgs };
          }),
        );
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
          showToast(event.error || 'Chat error', 6000);
        }
      }
    };

    // The socket reports itself to the connection monitor, which decides for
    // the whole app whether the server is reachable (lib/connectionMonitor.ts).
    const connect = () => {
      reconnectTimer = null;
      // Named with the same install id its push tokens are registered under, so
      // the server can suppress a notification on the device already showing it
      // (apps/server/src/notifications/focus.ts). Read at connect time, and an
      // endpoint change reconnects this effect (`endpoint` is a dependency), so
      // a device that moves between servers names itself with the new host's id.
      const ws = createChatSocket(token, onEvent, deviceIdentifier(serverKey));
      trackSocket(SOCKET_KEY, 'connecting');
      ws.onopen = () => {
        attempt = 0;
        trackSocket(SOCKET_KEY, 'open');
        resubscribeKnown();
        // Whatever was picked on the open chat while this socket was away.
        const openId = activeIdRef.current;
        if (openId && isServerConvId(openId)) refreshThreadMode(openId);
        // This device's focus, re-sent: a dropped socket takes its focus with it
        // (ws/delivery.ts clears it on close), so without this a device that
        // reconnected while reading a thread would be woken about that same
        // thread — the one case a notification must never cover.
        sendNotificationFocus(ws, openId && isServerConvId(openId) ? openId : null);
        // A new socket has heard no liveness notices and the server does not
        // replay them: clear what the last one said, and ask again for the
        // list on screen (#282).
        onRunSocketOpen();
        deviceRef.current.onSocketOpen(ws);
      };
      ws.onclose = (ev: { code?: number }) => {
        if (cancelled) return;
        // Replaced on purpose (a resume, a Retry, a failed probe against a
        // socket that still claimed to be open). Not a drop: the replacement
        // reports itself as connecting.
        if (intentionalClose) {
          intentionalClose = false;
          reconnectTimer = setTimeout(connect, 0);
          return;
        }
        trackSocket(SOCKET_KEY, 'closed', ev.code);
        // The stream state itself is preserved (see StreamState comment) —
        // only the connection needs re-establishing.
        attempt += 1;
        const delay = Math.min(1000 * attempt, 5000);
        reconnectTimer = setTimeout(connect, delay);
      };
      wsRef.current = ws;
    };
    connect();

    // A short background spell (switching apps for a few seconds) rarely
    // closes the socket outright — mobile OSes give a grace period before
    // suspending network activity — but it does freeze the JS thread, so a
    // stream.event that arrives while backgrounded can be lost to the
    // native WebSocket bridge losing sync across the pause. Verified on a
    // real iOS Simulator: this can leave the connection a "zombie" — it
    // delivers whatever was already buffered when the app resumes, then
    // never receives another byte, with no close event on either end.
    // Force-closing on every foreground resume guarantees a fresh
    // connection; resubscribing with real cursors on the new connection is
    // exact regardless of how the old one died.
    //
    // The resume is noticed by the connection monitor, which asks for the
    // replacement — as it also does on Retry, when a failed probe says a socket
    // that claims to be open is dead, and when the server comes back (so the
    // wait is not this hook's own backoff).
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
  }, [token, endpoint, serverKey, setActiveId, showToast, clearStream, setStreamingByConv, promotePendingUserMsg, hasOlderHistory, isSubAgentConv, onSubAgentEvent, onSubAgentSync, onSubAgentStreamSync, onSubAgentStreamEvent, onSubAgentStreamEnd, resubscribeSubAgents, forgetSpawnedBy, forgetRemovedCursor, observeRunNotice, onRunSocketOpen, runLimits, loadRunReviews, onReviewSync, onReviewEvent, onReviewEnd, onNotice, resyncRun, onSubAgentStale, recordThreadMode, refreshThreadMode, updateWaits]);

  const handleSend = useCallback(
    (text: string, model: string, attachments?: AttachmentRef[]) => {
      if (!wsRef.current) return;
      // A send while the socket is down used to paint an optimistic bubble and
      // then vanish: trySend returned false and nothing looked at it, so the
      // message appeared sent and never got a reply. Refuse up front and say
      // so, rather than lying and then losing it.
      if (isOffline()) {
        showToast('Not connected — your message was not sent');
        return;
      }
      const localMsgId = newClientRef();
      pendingUserMsgIdRef.current = localMsgId;
      const hadAttachments = (attachments?.length ?? 0) > 0;
      sendsRef.current.remember(localMsgId, { text, localMsgId, localConvId: null, hadAttachments });
      // The optimistic bubble keeps the full refs so it can render a thumbnail
      // immediately; the wire only needs the ids.
      const refs = attachments?.map((a) => a.ref);
      if (!activeIdRef.current && !scopeRef.current.allowCreate) {
        // A routine's chats exist because a run created them. Sending with
        // nothing open would open a *chat* conversation from the routines
        // screen — a thread that then belongs to neither surface.
        showToast('Run this routine first — there is no chat to continue yet');
        return;
      }
      if (!activeIdRef.current) {
        const localId = `c${String(Date.now())}`;
        pendingLocalIdRef.current = localId;
        pendingModelRef.current = model;
        sendsRef.current.remember(localMsgId, { text, localMsgId, localConvId: localId, hadAttachments });
        const newConv: Conversation = {
          id: localId,
          title: text.slice(0, 40) || (attachments?.[0]?.name ?? 'Attachment'),
          kind: 'chat',
          time: 'now',
          model,
          location: 'server',
          msgs: [{ id: localMsgId, role: 'user', text, attachments }],
          // What it is sent in, and what the server stores as its mode: it
          // keeps it when the row gets its real id.
          permissionMode: modeRef.current,
        };
        setConversations((prev) => [newConv, ...prev]);
        setActiveId(newConv.id);
        if (!sendChatMessage(wsRef.current, text, model, undefined, undefined, refs, localMsgId, pendingMcp?.current, pendingStage?.current, thinking?.current, runLimits?.current?.pending, modeRef.current)) {
          // Undo, don't just toast. The bubble was already painted, and the
          // cache-on-settle effect would have persisted a message that was
          // never sent into the user's "saved copy" — replayed on every
          // offline start thereafter. A phantom empty conversation too.
          setConversations((prev) => prev.filter((c) => c.id !== localId));
          setActiveId(null);
          pendingLocalIdRef.current = null;
          pendingModelRef.current = null;
          pendingUserMsgIdRef.current = null;
          showToast('Not connected — your message was not sent');
        }
      } else {
        const id = activeIdRef.current;
        setConversations((prev) =>
          prev.map((c) =>
            c.id === id
              ? { ...c, msgs: [...c.msgs, { id: localMsgId, role: 'user', text, attachments }] }
              : c,
          ),
        );
        if (!sendChatMessage(wsRef.current, text, model, id, undefined, refs, localMsgId, undefined, undefined, thinking?.current, undefined, modeRef.current)) {
          setConversations((prev) =>
            prev.map((c) => (c.id === id ? { ...c, msgs: c.msgs.filter((m) => m.id !== localMsgId) } : c)),
          );
          pendingUserMsgIdRef.current = null;
          showToast('Not connected — your message was not sent');
        } else {
          dismissStageCard(id);
        }
      }
    },
    [setActiveId, showToast, pendingMcp, pendingStage, thinking, runLimits, dismissStageCard],
  );

  /**
   * Retries the thread's newest reply (#166), on `model` — the composer's
   * choice. The server decides what goes (its last step, or before any step
   * finished the whole reply), and what went leaves when it says so
   * (`conversation.rewound`), on every device at once. False when it could
   * not be sent, which has already been said.
   *
   * With `continue`, sent as `chat.continue` (lib/rewind.ts, retryAsContinue).
   */
  const handleRetry = useCallback(
    (model: string, opts: { continue?: boolean } = {}): boolean => {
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
        ? sendContinue(wsRef.current, 'chat', { conversationId: id, model, clientRef, thinkingLevel: thinking?.current, mode: modeRef.current })
        : sendRetry(wsRef.current, 'chat', { conversationId: id, model, clientRef, thinkingLevel: thinking?.current, mode: modeRef.current });
      if (!sent) showToast(NOT_SENT_RECONNECTING);
      else dismissStageCard(id);
      return sent;
    },
    [showToast, thinking, dismissStageCard],
  );

  /** What this device's own rewind removed, applied at once rather than when
   * the server's event arrives — which it does too, harmlessly. */
  const applyLocalRewind = useCallback((convId: string, messageId: string, removedIds: string[]) => {
    setConversations((prev) =>
      prev.map((c) =>
        c.id === convId
          ? {
              ...c,
              msgs: applyRewound(c.msgs, {
                type: 'conversation.rewound',
                conversation_id: convId,
                from_message_id: messageId,
                removed_ids: removedIds,
                removed_stream_ids: [],
                reason: 'rewind',
              }),
            }
          : c,
      ),
    );
    loadRunReviews(convId);
  }, [loadRunReviews]);

  /** Take back a send the server refused before writing anything: the bubble,
   * and the conversation it created locally, as the not-connected path does. */
  const rollBackSend = useCallback(
    (msgId: string, localConvId: string | null) => {
      if (pendingUserMsgIdRef.current === msgId) pendingUserMsgIdRef.current = null;
      if (localConvId && pendingLocalIdRef.current === localConvId) {
        setConversations((prev) => prev.filter((c) => c.id !== localConvId));
        // Only if it is still the one on screen: a refusal can land after the
        // user has opened another thread, which must not be closed for it.
        if (activeIdRef.current === localConvId) setActiveId(null);
        pendingLocalIdRef.current = null;
        pendingModelRef.current = null;
        return;
      }
      setConversations((prev) => prev.map((c) => ({ ...c, msgs: c.msgs.filter((m) => m.id !== msgId) })));
    },
    [setActiveId],
  );
  rollBackSendRef.current = rollBackSend;

  const dismissNoRoom = useCallback(() => { setNoRoom(null); }, []);

  const handleStop = useCallback(() => {
    const id = activeIdRef.current;
    const stream = id ? streamingByConvRef.current[id] : undefined;
    if (!wsRef.current || !id || !stream) {
      // See useAgentSession: silence here is indistinguishable from a broken
      // button, and the run carries on either way (#113).
      showToast('Not connected to this run — reload the page and try again', 4000);
      return;
    }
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

  /** An answer is on its way: the prompt stays, buttons held, until the
   * server says it landed (`approval.resolved`, the call's result, the run's
   * end) — or it turns out not to have, and the prompt comes back. */
  const markAnswering = useCallback((convId: string, callId: string) => {
    const now = Date.now();
    updateWaits(convId, (wait) => withAnswering(wait, callId, now));
  }, [updateWaits]);

  // An answer the server has not confirmed in time is not trusted: the prompt
  // comes back with its buttons, and the run is asked for afresh, which either
  // confirms the prompt or takes it away. Without this, an answer lost on a
  // socket that only looked open (Android, back from the background) left the
  // run waiting on someone who believed they had answered.
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const waiting: Partial<Record<string, Answerable>>[] = [pendingApprovalByConv, checkingByConv];
    for (const waits of waiting) {
      for (const [convId, pending] of Object.entries(waits)) {
        const sentAt = pending?.answeringAt;
        if (!pending || sentAt === undefined) continue;
        timers.push(
          setTimeout(() => {
            updateWaits(convId, (wait) =>
              wait.callId === pending.callId && wait.answeringAt === sentAt ? withoutAnswering(wait) : wait,
            );
            resyncRun(convId, pending.streamId);
          }, Math.max(0, sentAt + ANSWER_CONFIRM_MS - Date.now())),
        );
      }
    }
    return () => { timers.forEach(clearTimeout); };
  }, [pendingApprovalByConv, checkingByConv, updateWaits, resyncRun]);

  // The dialog closes only once the answer is on the wire. Every return from
  // the background replaces the socket, and someone coming back *because* a
  // run is waiting on them taps in exactly that gap: the answer used to be
  // dropped and the dialog closed anyway, so it looked approved while the run
  // sat waiting for the timeout (#231).
  // The run an answer is for — see `approvalStreamId`. Without it the server
  // gives the answer to whichever of this person's runs holds that call id,
  // which may be a sub-agent's in another thread.
  const approvalStream = useCallback((callId: string): string | undefined => {
    const id = activeIdRef.current;
    if (!id) return undefined;
    // The question on screen, else the call still being checked.
    const wait = pendingApprovalByConvRef.current[id] ?? checkingByConvRef.current[id];
    return approvalStreamId(wait, callId, streamingByConvRef.current[id]?.streamId);
  }, []);

  const handleApprove = useCallback(
    (callId: string) => {
      if (isOffline() || !wsRef.current || !approveTool(wsRef.current, callId, approvalStream(callId))) {
        showToast(NOT_SENT_RECONNECTING, 4000);
        return;
      }
      if (activeIdRef.current) markAnswering(activeIdRef.current, callId);
    },
    [approvalStream, markAnswering, showToast],
  );

  const handleDeny = useCallback(
    (callId: string) => {
      if (isOffline() || !wsRef.current || !denyTool(wsRef.current, callId, approvalStream(callId))) {
        showToast(NOT_SENT_RECONNECTING, 4000);
        return;
      }
      if (activeIdRef.current) markAnswering(activeIdRef.current, callId);
    },
    [approvalStream, markAnswering, showToast],
  );

  /** Has a call checked again — see useAgentSession. */
  const handleRetryCheck = useCallback(
    (callId: string) => {
      const stream = approvalStream(callId);
      if (isOffline() || !wsRef.current || !stream || !retryCheck(wsRef.current, stream, callId)) {
        showToast(NOT_SENT_RECONNECTING, 4000);
        return;
      }
      if (activeIdRef.current) markAnswering(activeIdRef.current, callId);
    },
    [approvalStream, markAnswering, showToast],
  );

  /** "Allow always": approves this call and asks the server to stop asking —
   * the tool's MCP policy, a builtin's place on the allowlist, or for `bash`
   * the command rules the approval proposed. The server records it, and only
   * for the person the approval names as its granter; it used to be a
   * read-modify-write of the whole allowlist from here, which raced another
   * device and could not express a command rule at all. */
  const handleAllowAlways = useCallback(
    (callId: string) => {
      if (isOffline() || !wsRef.current || !approveTool(wsRef.current, callId, approvalStream(callId), true)) {
        showToast(NOT_SENT_RECONNECTING, 4000);
        return;
      }
      if (activeIdRef.current) markAnswering(activeIdRef.current, callId);
    },
    [approvalStream, markAnswering, showToast],
  );

  /** Runs a built-in slash command (currently just "compact") against the
   * active conversation. Unlike handleSend, there's no optimistic bubble to
   * push — the command has no user-authored message, only its result. */
  const handleCommand = useCallback((name: string, args: string, model: string) => {
    const id = activeIdRef.current;
    if (!wsRef.current || !id) return;
    if (!sendCommand(wsRef.current, name, id, model, args || undefined)) showToast(NOT_SENT_RECONNECTING, 4000);
  }, [showToast]);

  const handleNewChat = useCallback(() => {
    setActiveId(null);
    freshRef.current = true;
  }, [setActiveId]);

  const handleFork = useCallback(
    (id: string) => {
      setConversations((prev) => {
        const conv = prev.find((c) => c.id === id);
        if (!conv) return prev;
        const forked: Conversation = {
          ...conv,
          id: `c${String(Date.now())}`,
          title: `${conv.title} (fork)`,
          time: 'now',
          msgs: conv.msgs.slice(0, Math.ceil(conv.msgs.length / 2)),
        };
        setActiveId(forked.id);
        return [forked, ...prev];
      });
      showToast('Conversation forked');
    },
    [setActiveId, showToast],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      // The server first, and only then the local state. This used to be
      // local-only: the row vanished from the sidebar, the server never heard
      // about it, and it came back on the next load — a delete that undid
      // itself. A conversation that never reached the server (created offline,
      // not yet round-tripped) has nothing to delete there, so it is removed
      // locally without one.
      if (isServerConvId(id)) {
        try {
          await deleteConversation(id);
        } catch (err) {
          showToast(
            isUnreachableError(err)
              ? 'Could not delete — the server is unreachable'
              : `Could not delete: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
      }
      // Decided from the ref, before the state update — never from inside the
      // updater. React runs an updater eagerly only when the fiber has nothing
      // pending; with another update already queued (a stream event from a
      // background run, the confirm dialog's own `setDeletingId(null)`) it is
      // deferred to the render, so a variable assigned inside it is still its
      // initialiser on the next line. That made "open the next chat along"
      // pick nothing, intermittently, in exactly the scope it was added for.
      const nextAlong = conversationsRef.current.find((c) => c.id !== id)?.id ?? null;
      setConversations((prev) => prev.filter((c) => c.id !== id));
      forgetRunNotice(id);
      // The cache has no other pruning path that works offline — without
      // this the deleted thread came straight back on the next offline start.
      const scope = scopeRef.current.cache ? cacheScopeRef.current : null;
      if (scope) removeCachedConversation(scope.endpoint, scope.userId, id);
      if (activeIdRef.current === id) {
        // In a scope that cannot create one, landing on nothing means an
        // empty screen with no way off it — open the next chat along instead.
        setActiveId(scopeRef.current.allowCreate ? null : nextAlong);
      }
      showToast('Conversation deleted');
    },
    [forgetRunNotice, setActiveId, showToast],
  );

  /** Renames a conversation: the server first, so the name is the row's and
   * not this device's.
   *
   * It used to patch local state and nothing else: the row kept the new name
   * until the list was next fetched, then came back named after its first
   * message, and no other device ever heard there had been a rename at all.
   * Shown at once and put back if the server refused it, as `setConversationModel`
   * below does — and the caller (the rename dialog) is left open with the
   * reason, because a name worth correcting is worth correcting there.
   *
   * A conversation that never reached the server — created offline, or a fork
   * that has not round-tripped — has no row to write yet, so its name is kept
   * and applied the moment the row exists: `turn.started` promotes the local id
   * to the real one, and the PATCH goes there. Without this, the first send
   * titles the row after its first message and the next fetch drops what was
   * chosen.
   *
   * Resolves when the server has the name — including when only its response
   * was lost and the rename broadcast proved the write; throws what to show
   * when it was not stored. */
  const handleRename = useCallback(
    async (id: string, name: string): Promise<void> => {
      const title = name.trim();
      setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c)));
      if (!isServerConvId(id)) {
        queueRenameForPromotion(renameCarry.current, id, title);
        return;
      }
      // Decided from the ref, before the update: React may defer an updater.
      const previous = conversationsRef.current.find((c) => c.id === id)?.title;
      const attempt = beginRename(renameAttempts.current, id, title);
      try {
        await updateConversation(id, { title });
      } catch (err) {
        // A broadcast naming this attempt means the write landed and only its
        // response was lost: the rename worked, so resolve rather than tell the
        // person nothing changed. Otherwise revert only what is ours: a later
        // Save owns the row now, and a rename from another device that landed
        // meanwhile is the row's truth (the title check below).
        const outcome = failedRenameOutcome(renameAttempts.current, attempt);
        if (outcome === 'stored') return;
        if (outcome === 'revert' && previous !== undefined) {
          setConversations((prev) =>
            prev.map((c) => (c.id === id && c.title === title ? { ...c, title: previous } : c)),
          );
        }
        throw new Error(describeRequestError(err, 'Could not rename this conversation'));
      } finally {
        endRename(renameAttempts.current, attempt);
      }
    },
    [],
  );

  /** Shown at once, and put back if the server did not take it: a silent
   * catch here left the picker naming a model the conversation was not using. */
  const setConversationModel = useCallback((id: string, modelId: string) => {
    const previous = conversationsRef.current.find((c) => c.id === id)?.model;
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, model: modelId } : c)));
    updateConversation(id, { model_pref: { model: modelId } }).catch(() => {
      if (previous === undefined) return;
      setConversations((prev) => prev.map((c) => (c.id === id && c.model === modelId ? { ...c, model: previous } : c)));
      showToast('Couldn’t save that model choice — this conversation keeps its model', 4000);
    });
  }, [showToast]);

  const activeConv = conversations.find((c) => c.id === activeId) ?? null;
  // Scoped to the active conversation on purpose — a background thread that's
  // still streaming must never light up the stop button, elapsed timer, or
  // typing indicator for whichever conversation the user has switched to.
  const activeStream = activeId ? streamingByConv[activeId] : undefined;

  // Absent for a thread whose history was never fetched — the record type
  // does not say so, hence the cast.
  // The switch follows the chat on screen (#311): its last mode, else its live
  // run's, on opening it, on a load and on a reconnect; and the run's mode
  // whenever that changes, from any device. See followSelector.
  const activeRunMode = activeId ? (runModeByConv[activeId] ?? null) : null;
  const activeStoredMode = chatModeOf(ownStoredMode(conversations.find((c) => c.id === activeId)));
  // A chat that exists with no mode of this person's opens in Manual: chat
  // was Manual before it had a switch, and the server takes an absent mode
  // as Manual too. Only a chat not yet sent keeps the switch's Auto.
  const activeFallback: ChatPermissionMode | undefined = activeId && isServerConvId(activeId) ? 'manual' : undefined;
  const followedRef = useRef<SelectorSource<ChatPermissionMode> | null>(null);
  useEffect(() => {
    const next: SelectorSource<ChatPermissionMode> = { convId: activeId, runMode: activeRunMode, storedMode: activeStoredMode, fallback: activeFallback };
    const prev = followedRef.current;
    followedRef.current = next;
    setModeState((selector) => followSelector(selector, prev, next));
  }, [activeId, activeRunMode, activeStoredMode, activeFallback]);

  /** The switch moves only if the server heard it — see useAgentSession. On
   * a chat the server knows, the pick is that chat's, and switches a run
   * going there at once. */
  const handleModeChange = useCallback((next: ChatPermissionMode): boolean => {
    const convId = activeIdRef.current;
    const serverConvId = convId && isServerConvId(convId) ? convId : undefined;
    if (isOffline() || !wsRef.current || !setChatMode(wsRef.current, next, serverConvId)) {
      showToast(NOT_SENT_RECONNECTING, 4000);
      return false;
    }
    setModeState(next);
    if (serverConvId) {
      modeReadsRef.current.moved(serverConvId);
      recordThreadMode(serverConvId, next);
    }
    return true;
  }, [showToast, recordThreadMode]);

  // The server says the open thread's run waits on a person, and this device
  // has no prompt for it: an approval lost with a socket, or a snapshot that
  // never came. Ask for the run afresh, once in a while, rather than leave
  // a run that looks idle; `restoring` meanwhile keeps a card from claiming
  // its call runs. One look per notice: nothing else corrects a notice whose
  // successor was lost.
  const activeNotice = activeId ? runNotices[activeId] : undefined;
  const restoring =
    activeId !== null &&
    restoringApproval(activeNotice, restoreSpent[activeId], pendingApprovalByConv[activeId], device.pendingByConv[activeId]);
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

  const activePaging = activeId ? (olderMessages.paging[activeId] as HistoryPaging | undefined) : undefined;
  return {
    conversations,
    listLoaded,
    refreshList,
    activeId,
    activeConv,
    setActiveId,
    promotion,
    streaming: !!activeStream,
    /** Per-row running badges for the thread list (#282), keyed by
     * conversation id. Empty map when nothing is running. */
    runStatus: rowBadgesFor(runNotices, stoppingConvId),

    // Overlaid on the live stream state, not replacing it: the run is still
    // streaming until it actually ends.
    stopping: activeId !== null && stoppingConvId === activeId,
    loadingModel: activeStream?.loadingModel ?? false,
    promptStats: activeStream?.promptStats ?? null,
    promptCache: activeStream?.promptCache ?? null,
    queuePosition: placeInLine(activeStream?.queuePosition ?? null, activeNotice),
    responseStartedAt: activeStream?.responseStartedAt ?? null,
    pendingApproval: activeId ? (pendingApprovalByConv[activeId] ?? null) : null,
    /** The open thread's call under auto mode's permission check, or null. */
    checking: activeId ? (checkingByConv[activeId] ?? null) : null,
    /** The Manual/Auto switch, and moving it. */
    mode,
    handleModeChange,
    /** The server says the open thread waits on a person this device has no
     * prompt for yet; the run has been asked for afresh. */
    restoring,
    /** A location request of the open thread's run, and what this device does
     * about it (lib/deviceRequest.ts `locationAction`). */
    pendingDevice: activeId ? (device.pendingByConv[activeId] ?? null) : null,
    locationAction: device.actionFor(activeId),
    answerLocation: (choice: LocationChoice) => (activeId ? device.answer(activeId, choice) : Promise.resolve()),
    /** How a progress review of the open thread's run is going, or null. */
    reviewing: activeId ? (reviewingByConv[activeId] ?? null) : null,
    /** Every conversation's progress-review cards — see useRunReviews. */
    runReviews,
    /** The open thread's latest context-stage step, or null. */
    stageCard: activeId ? (stageCardByConv[activeId] ?? null) : null,
    handleSend,
    handleRetry,
    applyLocalRewind,
    handleStop,
    handleCommand,
    handleNewChat,
    handleApprove,
    handleDeny,
    handleRetryCheck,
    handleAllowAlways,
    /** Every thread's sub-agents, and the open panel's transcript. */
    subAgents,
    handleFork,
    handleDelete,
    handleRename,
    setConversationModel,
    /** A send refused for lack of room behind pinned host models — shown as a
     * modal (components/chat/NoRoomModal). */
    noRoom,
    dismissNoRoom,
    returnedText,
    /** Scroll-back for the open thread; see useOlderMessages. */
    history: activeId
      ? {
          hasOlder: Boolean(activePaging?.before),
          loadingOlder: activePaging?.loading ?? false,
          loadOlder: () => { olderMessages.loadOlder(activeId); },
        }
      : null,
  };
}
