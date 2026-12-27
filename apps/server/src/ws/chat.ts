import type { FastifyInstance } from "fastify";
import { resolveSessionFromToken } from "../auth/middleware";
import { isChatPermissionMode, isThinkingLevel, normalizeClientLocalTime, normalizeMcpOverrides, normalizeRunLimits, validateSendAttachments, type ClientMessage, type ServerMessage } from "@loxaic/types";
import { retryChatRun, startChatRun } from "../streams/runs/chatRun.ts";
import { startCompactRun } from "../streams/runs/compactRun.ts";
import { resolveCommandSkill } from "../skills/resolve.ts";
import { recordSkillUse } from "../skills/usage.ts";
import { createDelivery } from "./delivery.ts";
import { assertConversationAccess } from "../streams/authz.ts";
import { canShareLocation, capsFromQuery } from "../streams/device-presence.ts";
import { deviceIdFromQuery } from "../notifications/deviceId.ts";
import { answerApproval, answerDeviceRequest, changeRunMode, mayActOnRun, retryCheck } from "./run-actions.ts";
import { getRun } from "../streams/registry.ts";
import { clientRefOf } from "./client-ref.ts";
import { beginSendFor, sendErrorFor, sendOutcomeFor } from "./send-outcomes.ts";
import { normalizeContextStage } from "../streams/runs/stageRun.ts";

/** Minimal shape of the underlying `ws` socket we actually touch. `ws` ships
 * no type declarations of its own (and none are installed here), so without
 * this, everything @fastify/websocket hands us as `socket` resolves to `any`. */
interface WsConnection {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  pause(): void;
  resume(): void;
  close(code?: number, reason?: string): void;
  send(data: string): void;
  on(event: "message", listener: (data: Buffer) => void): void;
  on(event: "close", listener: () => void): void;
}

export function chatWsHandler(app: FastifyInstance) {
  app.get("/ws/chat", { websocket: true }, async (socket: WsConnection, request) => {
    // Pause the socket immediately: auth below is async, and a client that
    // sends its first message right after `open` can otherwise have that
    // frame parsed and emitted (to zero listeners) before we've attached
    // ours further down — silently dropping it. Resumed once we're ready.
    socket.pause();

    const url = new URL(request.url, `http://${request.headers.host ?? ""}`);
    const token = url.searchParams.get("token");
    if (!token) {
      socket.close(4001, "Missing token");
      return;
    }

    const session = await resolveSessionFromToken(token);
    if (!session) {
      socket.close(4001, "Invalid session");
      return;
    }
    let userId = session.user.id;

    const safeSend = (msg: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };
    // A device that can share its location says so in `caps`: a get_location
    // call waits only for one following its run (streams/device-presence.ts).
    const delivery = createDelivery(
      userId,
      safeSend,
      () => socket.bufferedAmount,
      canShareLocation(capsFromQuery(url.searchParams.get("caps"))),
      deviceIdFromQuery(url.searchParams.get("device_id")),
    );
    // Notifications go to every socket of this person, not only to one that
    // watches a thread: a finished run in a thread nobody has open is the case
    // they exist for.
    delivery.ensureNotificationTap();
    socket.on("close", () => {
      delivery.close();
    });

    const handleMessage = async (raw: Buffer): Promise<void> => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        safeSend({ type: "error", error: "Invalid JSON" });
        return;
      }
      // A send is remembered from the moment it is read, before any await, so
      // a socket replacing this one finds it pending (see send-outcomes.ts).
      // Every way out of the send below settles it.
      const pendingSend = beginSendFor(userId, msg, "chat");
      const refuseSend = (error: string) => {
        pendingSend?.failed(new Error(error));
        safeSend({ type: "error", error });
      };

      // Re-validate the session on every command, not just at connect — a
      // socket can live far longer than a token's lifetime. A revoked or
      // expired session then loses the connection at the next command
      // instead of staying authenticated for as long as the socket happens
      // to stay open.
      let fresh: Awaited<ReturnType<typeof resolveSessionFromToken>>;
      try {
        fresh = await resolveSessionFromToken(token);
      } catch (err) {
        // Settled here too, or an ask about this send would wait forever. Not
        // rethrown: this handler is called as `void`, and nothing handles an
        // unhandled rejection, which takes the whole server down with it.
        pendingSend?.failed(err);
        safeSend({ type: "error", error: "Could not check your session — try again" });
        return;
      }
      if (!fresh) {
        pendingSend?.failed(new Error("Session expired"));
        socket.close(4001, "Session expired");
        return;
      }
      userId = fresh.user.id;

      try {
        if (msg.type === "chat.send") {
          // Incognito was removed in #74, but a native build installed before
          // that still has the toggle. Refuse rather than silently persist: a
          // user who turned Incognito on and got a Postgres row for it has been
          // told the opposite of what happened. Checked as `=== true`, not
          // `"incognito" in msg` — every pre-#74 client sends the key with
          // `false` on ordinary sends, so a presence check would reject all of
          // them.
          if ((msg as { incognito?: unknown }).incognito === true) {
            refuseSend("Incognito chat is no longer available — please update your app.");
            return;
          }
          const sendError = validateSendAttachments(msg.content, msg.attachments);
          if (sendError) {
            refuseSend(sendError);
            return;
          }
          const ref = clientRefOf(msg);
          const run = startChatRun({
            userId,
            content: msg.content,
            model: msg.model ?? "default",
            conversationId: msg.conversation_id,
            parentId: msg.parent_id,
            attachments: msg.attachments ?? [],
            // A claim off the socket like any other field: normalised here,
            // and only ever applied to a conversation this send creates.
            mcpOverrides: normalizeMcpOverrides(msg.mcp_overrides),
            runLimits: normalizeRunLimits(msg.run_limits),
            contextStage: normalizeContextStage(msg.context_stage),
            // Anything that is not one of the four words is dropped, not
            // forwarded: it becomes a request field on the model's backend.
            thinkingLevel: isThinkingLevel(msg.thinking_level) ? msg.thinking_level : undefined,
            // The device's zone, for the model to be told when this was sent.
            localTime: normalizeClientLocalTime(msg.local_time),
            // Manual or Auto; anything else (Planning, or nothing from an
            // older client) is Manual.
            mode: isChatPermissionMode(msg.mode) ? msg.mode : undefined,
          });
          pendingSend?.started(run);
          const result = await run;
          safeSend({
            type: "turn.started",
            stream_id: result.streamId,
            conversation_id: result.conversationId,
            user_message_id: result.userMessageId,
            ...(ref ? { client_ref: ref } : {}),
          });
          await delivery.autoSubscribe(result.streamId, result.conversationId);
        } else if (msg.type === "chat.retry") {
          const ref = clientRefOf(msg);
          const run = retryChatRun({
            userId,
            conversationId: msg.conversation_id,
            model: msg.model ?? "default",
            thinkingLevel: isThinkingLevel(msg.thinking_level) ? msg.thinking_level : undefined,
            restoreFiles: msg.restore_files === true,
            mode: isChatPermissionMode(msg.mode) ? msg.mode : undefined,
          });
          pendingSend?.started(run);
          const result = await run;
          safeSend({
            type: "turn.started",
            stream_id: result.streamId,
            conversation_id: result.conversationId,
            user_message_id: result.userMessageId,
            ...(ref ? { client_ref: ref } : {}),
            ...(result.restoredFiles ? { restored_files: result.restoredFiles } : {}),
          });
          await delivery.autoSubscribe(result.streamId, result.conversationId);
        } else if (msg.type === "chat.continue") {
          const ref = clientRefOf(msg);
          // What an older client sends for Continue: a retry, which keeps the
          // reply's finished steps, with no files to put back.
          const run = retryChatRun({
            userId,
            conversationId: msg.conversation_id,
            model: msg.model ?? "default",
            thinkingLevel: isThinkingLevel(msg.thinking_level) ? msg.thinking_level : undefined,
            mode: isChatPermissionMode(msg.mode) ? msg.mode : undefined,
          });
          pendingSend?.started(run);
          const result = await run;
          safeSend({
            type: "turn.started",
            stream_id: result.streamId,
            conversation_id: result.conversationId,
            user_message_id: result.userMessageId,
            ...(ref ? { client_ref: ref } : {}),
          });
          await delivery.autoSubscribe(result.streamId, result.conversationId);
        } else if (msg.type === "chat.mode") {
          // A chat's switch: the run's sender switches the run going there,
          // the owner's pick is remembered — see changeRunMode.
          if (isChatPermissionMode(msg.mode)) await changeRunMode(userId, msg.conversation_id, msg.mode);
        } else if (msg.type === "command.run") {
          // A skill the harness performs itself. The skills are the
          // authority — the same list the client's palette renders — and the
          // only such skill is the built-in compaction (skills/resolve.ts).
          // Anything else here is a hand-rolled client, or a "/compact" a
          // person has replaced with their own skill, which their client
          // sends as a message; an explicit error beats silence.
          if (!msg.conversation_id) {
            safeSend({ type: "error", error: "Nothing to compact — start a conversation first" });
            return;
          }
          const skill = await resolveCommandSkill(userId, msg.conversation_id, msg.command);
          if (skill?.action !== "compact") {
            safeSend({
              type: "error",
              error: skill
                ? `/${skill.name} is a skill, not a command — send it as a message`
                : `Unknown command: ${msg.command}`,
            });
            return;
          }
          const result = await startCompactRun({
            userId,
            conversationId: msg.conversation_id,
            model: msg.model ?? "default",
            args: msg.args,
            surface: "chat",
          });
          await recordSkillUse(userId, skill.name);
          safeSend({
            type: "turn.started",
            stream_id: result.streamId,
            conversation_id: result.conversationId,
            // No user message exists for a command — the summary message is
            // the run's root, and the client only uses this for correlation.
            user_message_id: result.summaryMessageId,
          });
          await delivery.autoSubscribe(result.streamId, result.conversationId);
        } else if (msg.type === "stream.subscribe") {
          await delivery.handleSubscribe(msg.conversation_id, msg.cursors);
        } else if (msg.type === "conversations.watch") {
          await delivery.handleConversationsWatch(msg.conversation_ids);
        } else if (msg.type === "send.status") {
          // The answer to a send whose socket was replaced before it heard.
          // Only ever this user's own sends, by the ref they chose.
          const ref = clientRefOf(msg);
          if (!ref) return;
          const outcome = await sendOutcomeFor(userId, ref);
          if (!outcome) {
            safeSend({ type: "send.unknown", client_ref: ref });
            return;
          }
          // Re-authorized like every other command: the grant this send ran on
          // may be a day old, and a revoked share must not re-tap the run.
          // Refused as not found, as every other command refuses it.
          if (outcome.type === "turn.started") {
            await assertConversationAccess(userId, outcome.conversation_id);
            safeSend(outcome);
            await delivery.autoSubscribe(outcome.stream_id, outcome.conversation_id);
          } else {
            safeSend(outcome);
          }
        } else if (msg.type === "stream.stop") {
          // Silently no-op for an unknown/foreign/already-finished stream —
          // matches "no existence oracle": a wrong-owner stop must look
          // identical to a stop for a stream that never existed.
          const run = getRun(msg.stream_id);
          if (run && (await mayActOnRun(userId, run.conversationId))) run.abort.abort();
        } else if (msg.type === "agent.approve" || msg.type === "agent.deny" || msg.type === "check.retry") {
          // See answerApproval: run-scoped, and a named stream is the only run
          // answered.
          const answered =
            msg.type === "check.retry"
              ? await retryCheck(userId, msg)
              : await answerApproval(
                  userId,
                  msg.call_id,
                  msg.type === "agent.approve",
                  msg.stream_id,
                  msg.type === "agent.approve" && msg.always === true,
                );
          // The answer reached nothing: the device fetches the run afresh
          // rather than keep waiting on it.
          if (answered) {
            safeSend({
              type: "approval.stale",
              conversation_id: answered.stale.conversationId,
              call_id: answered.stale.callId,
              stream_id: answered.stale.streamId,
            });
          }
        } else if (msg.type === "device.answer") {
          // The sender's own device only; see answerDeviceRequest.
          await answerDeviceRequest(userId, msg);
        } else if (msg.type === "notifications.focus") {
          // What this device is looking at, which is the only input to
          // notification suppression (notifications/focus.ts).
          await delivery.handleNotificationsFocus(msg.conversation_id);
        }
      } catch (err) {
        // A no-op when the run already settled it: only the first counts.
        pendingSend?.failed(err);
        // A code the client handles itself (a modal, for a host model with no
        // room behind pinned ones) rides beside the sentence, with the send's
        // own ref: the refusal of one send can land after a later one, and the
        // client must take back the bubble of the right send.
        // And a refused `send.status` names the send it answers, so the client
        // can take that send back.
        const error = sendErrorFor(err, undefined);
        const ref = error.code || msg.type === "send.status" ? clientRefOf(msg) : undefined;
        safeSend(ref ? { ...error, client_ref: ref } : error);
      }
    };

    socket.on("message", (raw: Buffer) => { void handleMessage(raw); });

    socket.resume();
  });
}
