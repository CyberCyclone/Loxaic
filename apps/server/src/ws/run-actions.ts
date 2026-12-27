import { isChatPermissionMode, normalizeDeviceAnswer, type PermissionMode } from "@loxaic/types";
import { recordPermissionMode } from "../conversations/permission-mode.ts";
import { actingRole, atLeast, resolveAccess } from "../streams/authz.ts";
import {
  canAnswerCall,
  clearRunApproval,
  clearRunDeviceRequest,
  findRunsByApprovalCallId,
  getRun,
  getRunByConversation,
  listChildRuns,
  setRunMode,
  type RunHandle,
} from "../streams/registry.ts";
import { getStreamBroker } from "../streams/index.ts";

/** A run's id: every run is given a random UUID. */
const STREAM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether this user may stop a run or answer its approvals.
 *
 * Editor or better on the run's *conversation*, not "did you start it". A
 * conversation shared for editing has more than one legitimate participant,
 * and the run's starter may well have gone offline mid-run (runs deliberately
 * outlive the socket that began them). A viewer must never reach either path.
 *
 * For a sub-agent's run the conversation that counts is its parent: a child's
 * own conversation grants nobody more than `viewer` (see `AccessGrant.parent`).
 *
 * Returns false rather than throwing: every caller deliberately no-ops on
 * refusal, so an unauthorized stop is indistinguishable from a stop for a
 * stream that never existed.
 */
export async function mayActOnRun(userId: string, conversationId: string): Promise<boolean> {
  const grant = await resolveAccess(userId, conversationId);
  return !!grant && atLeast(actingRole(grant), "editor");
}

/** An action on a call that found nothing to act on, said only to someone who
 * could have acted. */
export interface StaleCall {
  stale: { callId: string; streamId: string; conversationId: string };
}

/**
 * Answers a pending tool approval, or a call auto mode is still checking,
 * which ends the check. Shared by both sockets, word for word: chat
 * is tool-capable, and the routine screen answers over the chat socket.
 *
 * Approvals are run-scoped (registry), so any of the user's sockets — either
 * surface, any device — can answer.
 *
 * `streamId`, when the client sent one, names the run. It is a claim off a
 * socket, so anything that is not a string is treated as absent. A named run
 * that holds no such approval is a no-op and **does not fall back** to the
 * plural lookup: the whole reason to name a run is that another one may hold
 * the same model-supplied call id — a parent and its sub-agent both waiting on
 * `call_0` — and answering that other one is the mistake being prevented.
 *
 * Without a stream id, several runs can hold the call id (see the registry):
 * the first one this user is allowed to act on is answered, not the first one
 * found. Only one that is asking: a call still being checked takes an answer
 * only by name, or an answer meant for one thread's `call_0` would allow
 * another's that nobody was shown.
 *
 * Otherwise it changes nothing. For an answer naming a run (`streamId`) that
 * no longer holds the call — answered elsewhere, withdrawn, timed out, or the
 * run over — it reports `stale`, but only to someone who may act on that
 * run's conversation, so the device can fetch a fresh snapshot instead of
 * waiting on an answer that did nothing. Anyone else, and an unnamed answer,
 * gets the silent no-op of `stream.stop` ("no existence oracle").
 */
export async function answerApproval(
  userId: string,
  callId: unknown,
  approved: boolean,
  streamId?: unknown,
  /** "Allow always". Passed on with who answered; the engine decides whether
   * that person may grant it. */
  always = false,
): Promise<StaleCall | null> {
  if (typeof callId !== "string") return null;
  const byName = typeof streamId === "string";
  let candidates: RunHandle[];
  if (byName) {
    const named = getRun(streamId);
    candidates = named && canAnswerCall(named, callId) ? [named] : [];
  } else {
    candidates = findRunsByApprovalCallId(callId);
  }
  for (const run of candidates) {
    if (!(await mayActOnRun(userId, run.conversationId))) continue;
    const resolve = run.approvals.get(callId);
    if (resolve) {
      // Through the registry: clearing the pending approval is what stops the
      // thread list saying "Awaiting approval" (#282), and the engine's own
      // settle clears the same entry — the delete is announced once, by
      // whichever of the two lands first, and is a no-op for the other.
      clearRunApproval(run, callId);
      resolve(approved, { userId, always: approved && always });
      return null;
    }
    // Still being checked: this one call is decided, and nothing is granted
    // by it ("Allow always" needs the rules only an approval proposes).
    const answer = byName ? run.checks?.get(callId)?.answer : undefined;
    if (answer) {
      answer(approved, { userId });
      return null;
    }
    break;
  }
  return staleCall(userId, streamId, callId, (run) => canAnswerCall(run, callId));
}

/**
 * Has a call's permission check done again: the one under way is dropped, or
 * the question a failed one left is withdrawn (engine.ts). From anyone who may
 * answer the call, and only for the run named. `stale` as for an answer.
 */
export async function retryCheck(userId: string, msg: unknown): Promise<StaleCall | null> {
  if (!msg || typeof msg !== "object") return null;
  const { stream_id: streamId, call_id: callId } = msg as { stream_id?: unknown; call_id?: unknown };
  if (typeof streamId !== "string" || typeof callId !== "string") return null;
  const before = getRun(streamId);
  if (before?.checks?.has(callId)) {
    if (!(await mayActOnRun(userId, before.conversationId))) return null;
    // Read again after the await: it may have been decided meanwhile.
    const check = getRun(streamId)?.checks?.get(callId);
    if (check) {
      check.retry();
      return null;
    }
  }
  return staleCall(userId, streamId, callId, (run) => run.checks?.has(callId) === true);
}

/** What to say of an action on `callId` that reached nothing: that it is
 * stale, to someone who may act on the run named, and nothing otherwise. */
async function staleCall(
  userId: string,
  streamId: unknown,
  callId: string,
  waitsAfterAll: (run: RunHandle) => boolean,
): Promise<StaleCall | null> {
  // Only a run id can name a run: anything else is not read for at all, so a
  // junk id costs no lookup. A real id takes longer to refuse than a made-up
  // one, as a live run's always has; the id is a random UUID, known only to
  // someone who was shown the run.
  if (typeof streamId !== "string" || !STREAM_ID.test(streamId)) return null;
  // A named run that held no such call. Its conversation from the live run,
  // else from the log's meta (a run that has ended), and said only to someone
  // who could have answered it.
  const conversationId = getRun(streamId)?.conversationId ?? (await getStreamBroker().getMeta(streamId))?.conversationId;
  if (!conversationId || !(await mayActOnRun(userId, conversationId))) return null;
  // Re-read after the awaits: the call may have been asked again meanwhile
  // (a mode switch re-gates it), and then the answer is not stale, only late.
  const run = getRun(streamId);
  if (run && waitsAfterAll(run)) return null;
  return { stale: { callId, streamId, conversationId } };
}

/**
 * The sender's device answering a `get_location` request (streams/runs/
 * location.ts). Unlike an approval, only the run's sender may answer — it is
 * their position — and only for the run named: call ids repeat across runs.
 * Every refusal is silent, as for approvals.
 */
export async function answerDeviceRequest(userId: string, msg: unknown): Promise<void> {
  if (!msg || typeof msg !== "object") return;
  const { stream_id: streamId, call_id: callId } = msg as { stream_id?: unknown; call_id?: unknown };
  if (typeof streamId !== "string" || typeof callId !== "string") return;
  const answer = normalizeDeviceAnswer(msg);
  if (!answer) return;
  const before = getRun(streamId);
  if (!before?.deviceRequests?.has(callId) || before.userId !== userId) return;
  // A share revoked or the conversation deleted meanwhile: no answer.
  if (!(await mayActOnRun(userId, before.conversationId))) return;
  // Read again after the await: answered, timed out or stopped meanwhile.
  const run = getRun(streamId);
  const request = run?.deviceRequests?.get(callId);
  if (!run || !request || run.userId !== userId) return;
  clearRunDeviceRequest(run, callId);
  request.resolve(answer);
}

/** Whether a mode off a socket is one of the three words. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "planning" || value === "manual" || value === "auto";
}

/**
 * Someone moved the mode selector on an agent thread (#311), or the Manual /
 * Auto switch on a chat or a routine's chat.
 *
 * - **The run.** Only the run's sender switches the run going there, and its
 *   sub-agents with it, between Manual and Auto (`liveModeAfter`; Planning,
 *   in or out, waits for the next message). Auto lets the sender's tools run
 *   unasked under the sender's identity, so it is a standing grant, and like
 *   "Allow always" only the sender may give it: an editor answers calls one
 *   at a time, or stops the run. A switch has every approval the runs are
 *   waiting on decided again (engine.ts, `regate`), and each run's log says
 *   so, which is how every device following it hears.
 * - **The thread's mode.** Only the owner's pick is remembered, for the same
 *   reason (`recordPermissionMode`).
 *
 * Only an agent thread, a chat or a routine's chat: never a sub-agent's
 * conversation (its mode is its parent's), and never Planning for a chat,
 * which has none. A silent no-op otherwise, and for a conversation that does
 * not exist — the same "no existence oracle" rule as `stream.stop`.
 */
export async function changeRunMode(userId: string, conversationId: unknown, mode: unknown): Promise<void> {
  if (typeof conversationId !== "string" || !isPermissionMode(mode)) return;
  const grant = await resolveAccess(userId, conversationId);
  if (!grant || !atLeast(grant.role, "editor")) return;
  const chat = grant.kind === "chat" || grant.kind === "routine";
  if (grant.kind !== "agent" && !chat) return;
  if (chat && !isChatPermissionMode(mode)) return;
  // Read after the await: the run may have started or ended meanwhile.
  const run = getRunByConversation(conversationId);
  if (run?.userId === userId) {
    setRunMode(run, mode);
    for (const child of listChildRuns(conversationId)) setRunMode(child, mode);
  }
  if (grant.role === "owner") await recordPermissionMode(conversationId, mode);
}
