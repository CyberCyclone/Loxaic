import { EventEmitter } from "node:events";
import {
  foldSubAgentEvent,
  withRunReview,
  type StreamEventKind,
  type StreamSnapshot,
  type StreamSnapshotMessage,
  type StreamErrorCode,
  type SubAgentLive,
  type TurnUsage,
} from "@loxaic/types";
import type { StreamLogDriver, StreamMeta, StreamRecord } from "./types.ts";

export type StreamProducerMeta = Omit<StreamMeta, "lastSeq" | "status" | "updatedAt" | "createdAt">;

export interface StreamEndInfo { usage?: TurnUsage; error?: string; errorCode?: StreamErrorCode }

export interface StreamProducer {
  emit(event: StreamEventKind): void;
  end(status: "complete" | "error" | "cancelled", info?: StreamEndInfo): Promise<void>;
}

const isDeltaEvent = (e: StreamEventKind) => e.kind === "text.delta" || e.kind === "thinking.delta";

/**
 * Wraps a StreamLogDriver with producer-side coalescing and in-process live
 * fan-out. The server is a single process, so "pub/sub" here is just an
 * EventEmitter — Redis is used for durability and catch-up (readFrom), never
 * for delivery. If this ever needs to run as more than one process, fan-out
 * moves into the Redis driver behind this exact same public API.
 */
export class StreamBroker {
  private emitter = new EventEmitter();

  constructor(
    public readonly driver: StreamLogDriver,
    private coalesceMs: number,
  ) {
    this.emitter.setMaxListeners(0);
  }

  async openProducer(meta: StreamProducerMeta): Promise<StreamProducer> {
    await this.driver.createStream({ ...meta, createdAt: Date.now() });
    const streamId = meta.streamId;

    let buffer: StreamEventKind[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let ended = false;

    const flush = async () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (buffer.length === 0) return;
      const toAppend = buffer;
      buffer = [];
      const records = await this.driver.append(streamId, toAppend);
      // Subscribers only ever see events that are already durable — append
      // completes before any live emit.
      for (const record of records) this.emitter.emit(streamId, record);
    };

    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        void flush();
      }, this.coalesceMs);
    };

    return {
      emit: (event: StreamEventKind) => {
        if (ended) return;
        buffer.push(event);
        if (isDeltaEvent(event)) {
          scheduleFlush();
        } else {
          // Structural events (tool calls, message boundaries, …) must never
          // land out of order relative to already-buffered deltas — force a
          // flush of everything accumulated so far, right now.
          void flush();
        }
      },
      end: async (status, info) => {
        if (ended) return;
        ended = true;
        await flush();
        await this.driver.finalize(streamId, status);
        // A distinct event name from the record channel (which uses the bare
        // streamId) — delivery taps this separately to know when to send the
        // client a `stream.end` (as opposed to another `stream.event`).
        this.emitter.emit(`${streamId}:end`, { status, usage: info?.usage, error: info?.error, errorCode: info?.errorCode });
      },
    };
  }

  /** Live tap: fires for every record appended after subscription. Does NOT
   * replay history — pair with `readFrom`/`foldSnapshot` for catch-up. */
  onRecord(streamId: string, cb: (record: StreamRecord) => void): () => void {
    this.emitter.on(streamId, cb);
    return () => this.emitter.off(streamId, cb);
  }

  /** Fires once, when the run finalizes (any terminal status). */
  onEnd(
    streamId: string,
    cb: (info: { status: "complete" | "error" | "cancelled"; usage?: TurnUsage; error?: string; errorCode?: StreamErrorCode }) => void,
  ): () => void {
    const event = `${streamId}:end`;
    this.emitter.on(event, cb);
    return () => this.emitter.off(event, cb);
  }

  readFrom(streamId: string, afterSeq: number): Promise<StreamRecord[]> {
    return this.driver.readFrom(streamId, afterSeq);
  }

  getMeta(streamId: string): Promise<StreamMeta | null> {
    return this.driver.getMeta(streamId);
  }

  listActive(conversationId: string): Promise<StreamMeta[]> {
    return this.driver.listActive(conversationId);
  }

  /** Folds a run's durable log into "everything so far" — shared by the
   * catch-up delivery path and boot-time orphan recovery. */
  foldSnapshot(records: StreamRecord[]): StreamSnapshot {
    const messages = new Map<string, StreamSnapshotMessage>();
    const orderedMessages: StreamSnapshotMessage[] = [];
    let queued: StreamSnapshot["queued"];
    let contextStage: StreamSnapshot["context_stage"];
    let iteration: StreamSnapshot["iteration"];
    let todos: StreamSnapshot["todos"];
    let pendingApproval: StreamSnapshot["pending_approval"];
    let pendingDevice: StreamSnapshot["pending_device_request"];
    let checking: StreamSnapshot["checking"];
    let reviewing: StreamSnapshot["reviewing"];
    let reviews: NonNullable<StreamSnapshot["reviews"]> = [];
    let promptStats: StreamSnapshot["prompt_stats"];
    let promptCache: StreamSnapshot["prompt_cache"];
    let subagents: SubAgentLive[] = [];
    let mode: StreamSnapshot["mode"];

    const ensure = (id: string): StreamSnapshotMessage => {
      let m = messages.get(id);
      if (!m) {
        m = {
          message_id: id,
          author_type: "assistant",
          parent_id: null,
          text: "",
          thinking: "",
          tool_calls: [],
          status: "streaming",
        };
        messages.set(id, m);
        orderedMessages.push(m);
      }
      return m;
    };

    for (const { event } of records) {
      // Any event that is not itself a queue update means the run is past the
      // queue, so the position is dropped *before* the fold: `iteration` used
      // to be the only clear-point, and a compaction run never emits one — a
      // client catching up mid-summary was shown a queue position the run had
      // long left. (The same held for an agent run re-queued after an
      // approval, between its tool calls and its next iteration.)
      //
      // A sub-agent's events say nothing about where *this* run is: they are
      // written by its children, on their own schedule, and must not clear a
      // position this run holds. Nor does a mode switch, which can land while
      // the run waits in line.
      const aboutChild =
        event.kind === "subagent.started" || event.kind === "subagent.progress" || event.kind === "subagent.ended";
      if (event.kind !== "run.queued" && event.kind !== "run.mode" && !aboutChild) queued = undefined;
      switch (event.kind) {
        case "subagent.started":
        case "subagent.progress":
        case "subagent.ended":
          // The same fold the client applies to the live events, so a
          // reconnect and a live view describe a child identically.
          subagents = foldSubAgentEvent(subagents, event);
          break;
        case "message.start": {
          const m = ensure(event.message_id);
          m.author_type = event.author_type;
          m.parent_id = event.parent_id;
          if (event.lamport !== undefined) m.lamport = event.lamport;
          if (event.started_at !== undefined) m.started_at = event.started_at;
          if (event.model) m.model = event.model;
          if (event.text) m.text = event.text;
          if (event.attachments?.length) m.attachments = event.attachments;
          // Only when the key is present: absent means "not told", and folding
          // it in as null would turn an old event into a claim that nobody
          // answered.
          if ("author_user_id" in event) m.author_user_id = event.author_user_id ?? null;
          break;
        }
        case "text.delta":
          ensure(event.message_id).text += event.text;
          if (promptStats?.message_id === event.message_id) promptStats = undefined;
          if (promptCache?.message_id === event.message_id) promptCache = undefined;
          break;
        case "thinking.delta":
          ensure(event.message_id).thinking += event.text;
          if (promptStats?.message_id === event.message_id) promptStats = undefined;
          if (promptCache?.message_id === event.message_id) promptCache = undefined;
          break;
        case "tool.writing":
          ensure(event.message_id).writing = { tool: event.tool, chars: event.chars };
          if (promptStats?.message_id === event.message_id) promptStats = undefined;
          if (promptCache?.message_id === event.message_id) promptCache = undefined;
          break;
        case "prompt.cache": {
          // Like prompt.stats: the pill lasts until its reply's first output.
          const { kind: _kind, ...status } = event;
          promptCache = status;
          break;
        }
        case "prompt.stats": {
          // Kept only until its message's first output (any delta, tool call or
          // end clears it): it describes a prefill still under way, and is
          // emit-only — nothing here changes the prompt's bytes.
          const { kind: _kind, ...stats } = event;
          promptStats = stats;
          break;
        }
        case "message.usage":
          // Folded, not transient: a client reconnecting mid-turn — parked at
          // an approval, say — would otherwise see no context figure until the
          // turn ended, which is #193 again by another route.
          ensure(event.message_id).usage = event.usage;
          break;
        case "message.end": {
          if (promptStats?.message_id === event.message_id) promptStats = undefined;
          if (promptCache?.message_id === event.message_id) promptCache = undefined;
          if (event.discard) {
            // Nothing was written and nobody stopped it: a client catching up
            // is not shown it either.
            const gone = messages.get(event.message_id);
            messages.delete(event.message_id);
            if (gone) orderedMessages.splice(orderedMessages.indexOf(gone), 1);
            break;
          }
          const m = ensure(event.message_id);
          m.status = event.status;
          delete m.writing;
          if (event.usage) m.usage = event.usage;
          if (event.error) m.error = event.error;
          if (event.error_code) m.error_code = event.error_code;
          break;
        }
        case "model.loading":
          // Transient-only — not meaningful to fold into a catch-up snapshot.
          break;
        case "context.stage": {
          const { kind: _kind, ...status } = event;
          contextStage = status;
          break;
        }
        case "run.queued":
          queued = { position: event.position };
          break;
        case "run.mode":
          // A switch has the waiting call decided again (engine.ts, `regate`):
          // its question is withdrawn, and a fresh one follows if it still
          // needs a person.
          if (mode !== undefined && mode !== event.mode) pendingApproval = undefined;
          mode = event.mode;
          break;
        case "iteration":
          iteration = { n: event.n };
          break;
        // Only while one is under way. A run that ends mid-review leaves no
        // `run.review.end`; a client goes by the stream having ended.
        // `reviews` keeps every one, finished or not: its card stays in the
        // thread. Whether an unfinished one is still running is the stream's
        // status to say, which only `ws/delivery.ts` has.
        case "run.review.start":
          reviewing = { mode: event.mode };
          if (event.review) reviews = withRunReview(reviews, event.review);
          break;
        case "run.review.end":
          reviewing = undefined;
          if (event.review) reviews = withRunReview(reviews, event.review);
          break;
        case "tool.call":
          if (promptStats?.message_id === event.message_id) promptStats = undefined;
          if (promptCache?.message_id === event.message_id) promptCache = undefined;
          delete ensure(event.message_id).writing;
          ensure(event.message_id).tool_calls.push({
            call_id: event.call_id,
            tool: event.tool,
            args: event.args,
          });
          break;
        case "approval.request": {
          const { kind: _kind, ...request } = event;
          pendingApproval = request;
          break;
        }
        case "approval.resolved":
          // Answered: the buttons are gone everywhere at once, though the
          // call's own result may be minutes away.
          if (pendingApproval?.call_id === event.call_id) pendingApproval = undefined;
          break;
        case "check.start":
          checking = (({ kind: _kind, ...call }) => call)(event);
          // Checked again: the question the last check left is withdrawn.
          if (pendingApproval?.call_id === event.call_id) pendingApproval = undefined;
          break;
        case "check.end":
          if (checking?.call_id === event.call_id) checking = undefined;
          break;
        case "device.request": {
          const { kind: _kind, ...request } = event;
          pendingDevice = request;
          break;
        }
        case "tool.result": {
          const m = ensure(event.message_id);
          const call = m.tool_calls.find((t) => t.call_id === event.call_id);
          if (call) {
            call.output = event.output;
            call.ok = event.ok;
            call.diff = event.diff;
            if (event.permission) call.permission = event.permission;
            if (event.images) call.images = event.images;
            if (event.browser) call.browser = true;
            if (event.notice) call.notice = event.notice;
            if (event.device) call.device = event.device;
          }
          if (pendingApproval?.call_id === event.call_id) pendingApproval = undefined;
          if (pendingDevice?.call_id === event.call_id) pendingDevice = undefined;
          if (checking?.call_id === event.call_id) checking = undefined;
          break;
        }
        case "todos":
          todos = event.todos;
          break;
        case "compaction": {
          const { kind: _kind, message_id, ...stats } = event;
          ensure(message_id).compaction = stats;
          break;
        }
        case "instructions.update":
          ensure(event.message_id).instructions_update = { path: event.path, summary: event.summary };
          break;
        case "skill.invoked":
          ensure(event.message_id).skill = { name: event.name, source: event.source };
          break;
        case "skills.update":
          ensure(event.message_id).skills_update = { summary: event.summary };
          break;
      }
    }

    return {
      messages: orderedMessages,
      ...(queued ? { queued } : {}),
      ...(contextStage ? { context_stage: contextStage } : {}),
      ...(iteration ? { iteration } : {}),
      ...(todos ? { todos } : {}),
      ...(pendingApproval ? { pending_approval: pendingApproval } : {}),
      ...(pendingDevice ? { pending_device_request: pendingDevice } : {}),
      ...(checking ? { checking } : {}),
      ...(reviewing ? { reviewing } : {}),
      ...(reviews.length ? { reviews } : {}),
      ...(promptStats ? { prompt_stats: promptStats } : {}),
      ...(promptCache ? { prompt_cache: promptCache } : {}),
      ...(subagents.length ? { subagents } : {}),
      ...(mode ? { mode } : {}),
    };
  }
}
