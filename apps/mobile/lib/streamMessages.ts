import type {
  StreamEventKind,
  StreamSnapshot,
  StreamSnapshotMessage,
  ApiMessage,
} from '@loxaic/api-client';
import {
  SUBAGENT_TOOL_NAME,
  isNudgeText,
  isStreamErrorCode,
  parseTodoList,
  stripTodoReminder,
  type CompactionStats,
  type ContentBlock,
  type FileDiff,
  type Todo,
} from '@loxaic/types';
import type { Message, ToolCall } from '@/lib/types';
import { toMessageUsage, usageFromTurn } from '@/lib/usage';
import { computeLineDiff } from '@/lib/diff';
import { PLAN_TOOL, QUESTIONS_TOOL, planOf, planTitle, questionsOf, type Question } from '@/lib/plan';
import { subAgentDescriptionOf } from '@/lib/subAgents';
import { localRunStart } from '@/lib/runStart';

/** The server's clock as a `stream.sync` reported it, and this device's at the
 * same moment — what turns a snapshot's server timestamps into local ones. */
export interface SyncClock {
  serverNow?: number;
  now?: number;
}

/** Every conversation id the server hands out is a Postgres row id, and so a
 * real UUID. The client's own optimistic placeholders
 * (`c<timestamp>` for chat, `pending-<random>` for agent) deliberately are
 * not, so a real REST call — like the lazy per-thread history fetch — can
 * tell the two apart before a `turn.started` reply ever arrives to swap the
 * placeholder for its real id. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isServerConvId(id: string): boolean {
  return UUID_RE.test(id);
}

/** Author types the client renders as a message row. Shared by both
 * surfaces — chat and agent build Message[] from the exact same stream
 * protocol now that chat is tool-capable too. */
export function roleOf(authorType: string): Message['role'] | null {
  if (authorType === 'user') return 'user';
  if (authorType === 'assistant') return 'assistant';
  if (authorType === 'summary') return 'summary';
  return null;
}

export function extractCompaction(blocks: ContentBlock[]): CompactionStats | undefined {
  const block = blocks.find((b) => b.kind === 'compaction');
  if (!block) return undefined;
  const { messages_compacted, before_tokens, after_tokens, saved_tokens, before_estimated, skipped, guidance, auto } =
    block;
  // `auto` carried through: without it every compaction the server made on its
  // own read "Compacted" and lost its "reached the context limit" note.
  return { messages_compacted, before_tokens, after_tokens, saved_tokens, before_estimated, skipped, guidance, auto };
}

/** The last instructions notice on a user message — normally the only one. */
export function extractInstructionsUpdate(blocks: ContentBlock[]): Message['instructionsUpdate'] {
  const notes = blocks.filter((b) => b.kind === 'instructions_update');
  const last = notes.at(-1);
  return last ? { path: last.path, summary: last.summary } : undefined;
}

/** The skill a user message invoked ("/name …"), if any. */
export function extractSkill(blocks: ContentBlock[]): Message['skill'] {
  const b = blocks.find((x) => x.kind === 'skill');
  return b ? { name: b.name, source: b.source } : undefined;
}

/** The last notice that the skills changed, on a user message. */
export function extractSkillsUpdate(blocks: ContentBlock[]): Message['skillsUpdate'] {
  const last = blocks.filter((b) => b.kind === 'skills_update').at(-1);
  return last ? { summary: last.summary } : undefined;
}

/** Undefined rather than an empty array when there are none: `Message` treats
 * the field as absent, and the render sites all guard on truthiness. */
export function extractAttachments(blocks: ContentBlock[]): Message['attachments'] {
  const atts = blocks.filter((b) => b.kind === 'attachment');
  return atts.length > 0 ? atts.map((a) => ({ ref: a.ref, mime: a.mime, ...(a.name ? { name: a.name } : {}) })) : undefined;
}

export function extractField(blocks: ContentBlock[], kind: 'text' | 'thinking'): string {
  return blocks
    .filter((b) => b.kind === kind)
    .map((b) => (b as { text: string }).text)
    .join('\n');
}

export function toolSummary(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case 'fs_read':
    case 'fs_write':
    case 'fs_edit':
      return typeof args.path === 'string' ? args.path : JSON.stringify(args);
    case 'bash':
      return typeof args.command === 'string' ? args.command : JSON.stringify(args);
    case 'grep': {
      const pattern = typeof args.pattern === 'string' ? args.pattern : '';
      const path = typeof args.path === 'string' ? ` in ${args.path}` : '';
      return `"${pattern}"${path}`;
    }
    case 'glob':
      return typeof args.pattern === 'string' ? args.pattern : JSON.stringify(args);
    case 'web_fetch':
      return typeof args.url === 'string' ? args.url : JSON.stringify(args);
    case PLAN_TOOL: {
      const plan = planOf(tool, args);
      return plan ? planTitle(plan) : 'Plan';
    }
    case QUESTIONS_TOOL: {
      const n = questionsOf(tool, args)?.length ?? 0;
      return `${String(n)} question${n === 1 ? '' : 's'}`;
    }
    case SUBAGENT_TOOL_NAME:
      return subAgentDescriptionOf(tool, args) ?? 'Sub-agent';
    case 'skill':
      return typeof args.name === 'string' ? `Loaded the ${args.name} skill` : 'Skill';
    case 'get_location':
      // What came back (the town, or why not) is the card's output. Not
      // "your": someone the thread is shared with reads it too.
      return 'Asked for the location';
    case 'todo_write': {
      const todos = args.todos;
      const n = Array.isArray(todos) ? todos.length : 0;
      return `${String(n)} item${n === 1 ? '' : 's'}`;
    }
    default:
      return JSON.stringify(args);
  }
}

/** Spread into a ToolCall: `{ plan }` for a plan call, nothing otherwise, so
 * no other card grows an explicit `plan: undefined`. */
function withPlan(
  tool: string,
  args: Record<string, unknown>,
  messageId?: string,
): { plan?: string; questions?: Question[]; subagent?: ToolCall['subagent']; todos?: Todo[] } {
  // The list a `todo_write` wrote, read by the one rule the server accepts it
  // with — what the Inspector shows (lib/todos.ts).
  if (tool === 'todo_write') {
    const todos = parseTodoList(args);
    return todos ? { todos } : {};
  }
  const plan = planOf(tool, args);
  if (plan !== undefined) return { plan };
  const questions = questionsOf(tool, args);
  if (questions !== undefined) return { questions };
  // A sub-agent call carries the message it belongs to: with the call id,
  // that is what names the child it started.
  const description = subAgentDescriptionOf(tool, args);
  return description === undefined ? {} : { subagent: { description, ...(messageId ? { messageId } : {}) } };
}

export function diffLinesFor(diff: FileDiff[] | undefined): ToolCall['diff'] {
  if (!diff || diff.length === 0) return undefined;
  const out: ToolCall['diff'] = [];
  for (const f of diff) {
    out.push({
      type: 'meta',
      text: f.oldContent === null ? `+++ ${f.path} (new file)` : `--- / +++ ${f.path}`,
    });
    out.push(...computeLineDiff(f.oldContent, f.newContent));
  }
  return out;
}

/** Cold history load only (REST) — live state is driven entirely by the
 * stream protocol below. Rebuilds Message[] from stored blocks, joining
 * tool_result rows back to their tool_call by call_id. */
export function reconstructMessages(rows: ApiMessage[]): Message[] {
  const out: Message[] = [];
  const byId = new Map<string, Message>();
  const callToMsgId = new Map<string, string>();

  for (const row of rows) {
    if (row.status === 'cancelled') continue;
    const blocks = row.content;

    if (row.authorType === 'user') {
      const msg: Message = {
        id: row.id,
        role: 'user',
        lamport: row.lamport,
        text: extractField(blocks, 'text'),
        attachments: extractAttachments(blocks),
      };
      const update = extractInstructionsUpdate(blocks);
      if (update) msg.instructionsUpdate = update;
      const skill = extractSkill(blocks);
      if (skill) msg.skill = skill;
      const skillsUpdate = extractSkillsUpdate(blocks);
      if (skillsUpdate) msg.skillsUpdate = skillsUpdate;
      // A note's text carries its provenance: who settled an old check-in,
      // and whether a progress note is the server's or someone typing its
      // words. A row is authoritative, so null here really does mean "nobody".
      if (isNudgeText(msg.text)) msg.authorUserId = row.authorUserId;
      out.push(msg);
      byId.set(row.id, msg);
      continue;
    }

    if (row.authorType === 'summary') {
      const msg: Message = {
        id: row.id,
        role: 'summary',
        lamport: row.lamport,
        model: row.model ?? undefined,
        text: extractField(blocks, 'text'),
        compaction: extractCompaction(blocks),
        // A failed summary has no compaction block, and a card with no stats
        // renders as still compacting — so without these it spun forever.
        error: row.status === 'error',
        errorText: row.status === 'error' ? (row.error ?? undefined) : undefined,
        ...(row.status === 'error' && isStreamErrorCode(row.errorCode) ? { errorCode: row.errorCode } : {}),
      };
      out.push(msg);
      byId.set(row.id, msg);
      continue;
    }

    if (row.authorType === 'assistant') {
      const thinking = extractField(blocks, 'thinking');
      const tools: ToolCall[] = [];
      for (const b of blocks) {
        if (b.kind !== 'tool_call') continue;
        const callId = b.call_id;
        const args = (b.args ?? {}) as Record<string, unknown>;
        tools.push({
          tool: b.tool,
          summary: toolSummary(b.tool, args),
          args,
          result: '',
          callId,
          ...withPlan(b.tool, args, row.id),
        });
        callToMsgId.set(callId, row.id);
      }
      const msg: Message = {
        id: row.id,
        role: 'assistant',
        lamport: row.lamport,
        model: row.model ?? undefined,
        text: extractField(blocks, 'text'),
        thinking: thinking || undefined,
        tools: tools.length > 0 ? tools : undefined,
        usage: toMessageUsage(row.usage),
        // Without this a reloaded failed turn rendered as an empty reply with
        // no sign anything went wrong. `error` is null on rows that predate
        // the column, which the bubble answers with a plain fallback.
        error: row.status === 'error',
        errorText: row.status === 'error' ? (row.error ?? undefined) : undefined,
        ...(row.status === 'error' && isStreamErrorCode(row.errorCode) ? { errorCode: row.errorCode } : {}),
      };
      out.push(msg);
      byId.set(row.id, msg);
      continue;
    }

    if (row.authorType === 'tool') {
      for (const b of blocks) {
        if (b.kind !== 'tool_result') continue;
        const msgId = callToMsgId.get(b.call_id);
        const msg = msgId ? byId.get(msgId) : undefined;
        const tc = msg?.tools?.find((t) => t.callId === b.call_id);
        if (tc) {
          // The stale-list reminder the server appends is for the model, not
          // the person: it says nothing about the tool (@loxaic/types).
          tc.result = stripTodoReminder(b.output);
          tc.hasResult = true;
          tc.diff = diffLinesFor(b.diff);
          // Carried through so a failed call still reads as failed after a
          // reload. Undefined on rows written before the block gained the
          // field, which the card treats as "not told" rather than success.
          tc.ok = b.ok;
          if (b.permission) tc.permission = b.permission;
          if (b.images?.length) tc.images = b.images;
          if (b.browser) tc.browser = true;
          if (b.notice) tc.notice = b.notice;
        }
      }
    }
  }
  return out;
}

/** A `stream.sync` snapshot is authoritative — folds tool_calls (which now
 * always carry their owning message_id directly) straight onto the
 * assistant message, same shape reconstructMessages produces from cold
 * storage. */
export function snapshotMessageToMessage(
  sm: StreamSnapshotMessage,
  clock: SyncClock = {},
  knownStartedAt?: number,
): Message {
  const role = roleOf(sm.author_type) ?? 'assistant';
  // Only with the server's clock to read it against: without one,
  // `localRunStart` would time the message from now, which on a reconnect
  // minutes into a reply errs short. Absent, the counter uses the run's start.
  // A start the thread already holds is kept, as `toView` keeps `startedLocal`:
  // recomputing it on every snapshot moves it by the difference in delivery
  // latency, and a slow resync after a fast one sends the counter backwards.
  const startedAt =
    knownStartedAt ??
    (sm.started_at !== undefined && clock.serverNow !== undefined
      ? localRunStart(sm.started_at, clock.serverNow, clock.now)
      : undefined);
  return {
    id: sm.message_id,
    role,
    ...(sm.lamport === undefined ? {} : { lamport: sm.lamport }),
    ...(startedAt === undefined ? {} : { startedAt }),
    model: sm.model,
    text: sm.text,
    thinking: sm.thinking || undefined,
    tools:
      sm.tool_calls.length > 0
        ? sm.tool_calls.map((tc) => ({
            tool: tc.tool,
            summary: toolSummary(tc.tool, tc.args),
            args: tc.args,
            // Stripped on every path a tool result arrives by (history, snapshot, live).
            result: stripTodoReminder(tc.output ?? ''),
            // The broker sets `output` when the result arrives, and only then.
            ...(tc.output === undefined ? {} : { hasResult: true as const }),
            diff: diffLinesFor(tc.diff),
            callId: tc.call_id,
            ok: tc.ok,
            ...(tc.permission ? { permission: tc.permission } : {}),
            ...(tc.images?.length ? { images: tc.images } : {}),
            ...(tc.browser ? { browser: true as const } : {}),
            ...(tc.notice ? { notice: tc.notice } : {}),
            ...withPlan(tc.tool, tc.args, sm.message_id),
          }))
        : undefined,
    usage: sm.usage ? usageFromTurn(sm.usage) : undefined,
    error: sm.status === 'error',
    errorText: sm.status === 'error' ? sm.error : undefined,
    ...(sm.status === 'error' && sm.error_code ? { errorCode: sm.error_code } : {}),
    stopped: sm.status === 'cancelled',
    ...(sm.writing && sm.status === 'streaming' ? { writing: sm.writing } : {}),
    compaction: role === 'summary' ? sm.compaction : undefined,
    attachments: role === 'user' ? sm.attachments : undefined,
    ...('author_user_id' in sm ? { authorUserId: sm.author_user_id } : {}),
    ...(role === 'user' && sm.instructions_update ? { instructionsUpdate: sm.instructions_update } : {}),
    ...(role === 'user' && sm.skill ? { skill: sm.skill } : {}),
    ...(role === 'user' && sm.skills_update ? { skillsUpdate: sm.skills_update } : {}),
  };
}

/**
 * Folds a run's snapshot into a thread.
 *
 * A message the thread already has is replaced in place. One it lacks used to
 * be appended — right while the whole thread was always loaded, since then a
 * missing message could only be a new one. A thread now loads a page at a
 * time (#213), and a reconnect snapshots the conversation's last few runs, so
 * a snapshot can describe a run *older* than anything loaded: appended, it
 * landed below the newest reply. So a missing message with a `lamport` is
 * placed by it, and when `olderUnloaded` says there is history before the
 * loaded page, one older than that page is left out — scrolling back loads it
 * from history, in order. A message without a `lamport` (an older server) is
 * appended, as before. A finished run is never skipped for being absent alone:
 * it may equally be a newer run this device missed while disconnected.
 */
export function applySnapshotToMsgs(
  msgs: Message[],
  snapshot: StreamSnapshot,
  opts: { olderUnloaded?: boolean } & SyncClock = {},
): Message[] {
  const result = [...msgs];
  const loadedFloor = Math.min(...result.flatMap((m) => (m.lamport === undefined ? [] : [m.lamport])));
  const clock: SyncClock = { serverNow: opts.serverNow, now: opts.now ?? Date.now() };
  for (const sm of snapshot.messages) {
    const idx = result.findIndex((m) => m.id === sm.message_id);
    const converted = snapshotMessageToMessage(sm, clock, idx >= 0 ? result[idx].startedAt : undefined);
    if (idx >= 0) {
      result[idx] = converted;
      continue;
    }
    const lamport = converted.lamport;
    if (lamport === undefined) {
      result.push(converted);
      continue;
    }
    if (opts.olderUnloaded && Number.isFinite(loadedFloor) && lamport < loadedFloor) continue;
    // Before the first message that is known to come after it. Messages
    // without a lamport (an optimistic bubble) are passed over: they are
    // this client's newest, and a snapshot message never belongs after them
    // unless nothing else does.
    const at = result.findIndex((m) => m.lamport !== undefined && m.lamport > lamport);
    if (at < 0) result.push(converted);
    else result.splice(at, 0, converted);
  }
  return result;
}

export function applyEventToMsgs(msgs: Message[], event: StreamEventKind, now = Date.now()): Message[] {
  switch (event.kind) {
    case 'message.start': {
      const idx = msgs.findIndex((m) => m.id === event.message_id);
      if (idx >= 0) {
        // The sent bubble, already renamed to its real id: it had no position
        // until now, and history is merged by position (mergeHistory).
        if (msgs[idx].lamport !== undefined || event.lamport === undefined) return msgs;
        const placed = [...msgs];
        placed[idx] = { ...msgs[idx], lamport: event.lamport };
        return placed;
      }
      return [
        ...msgs,
        {
          id: event.message_id,
          role: roleOf(event.author_type) ?? 'assistant',
          ...(event.lamport === undefined ? {} : { lamport: event.lamport }),
          // A live event carries no server clock to read `started_at` against,
          // and it arrives milliseconds after it was sent: arrival is the
          // start. Only when the server stamped one, so an older server's
          // messages keep timing from the run's start rather than claiming a
          // start nobody reported.
          ...(event.started_at === undefined ? {} : { startedAt: now }),
          model: event.model,
          text: event.text ?? '',
          attachments: event.attachments,
          // Kept absent, not undefined-valued, when the server said nothing:
          // an older server's silence must not read as "nobody".
          ...('author_user_id' in event ? { authorUserId: event.author_user_id } : {}),
        },
      ];
    }
    case 'text.delta':
      return msgs.map((m) => (m.id === event.message_id ? { ...m, text: m.text + event.text } : m));
    case 'thinking.delta':
      return msgs.map((m) => (m.id === event.message_id ? { ...m, thinking: (m.thinking ?? '') + event.text } : m));
    case 'tool.writing':
      return msgs.map((m) => (m.id === event.message_id ? { ...m, writing: { tool: event.tool, chars: event.chars } } : m));
    case 'instructions.update':
      return msgs.map((m) =>
        m.id === event.message_id ? { ...m, instructionsUpdate: { path: event.path, summary: event.summary } } : m,
      );
    case 'skill.invoked':
      return msgs.map((m) => (m.id === event.message_id ? { ...m, skill: { name: event.name, source: event.source } } : m));
    case 'skills.update':
      return msgs.map((m) => (m.id === event.message_id ? { ...m, skillsUpdate: { summary: event.summary } } : m));
    case 'compaction': {
      const { message_id, messages_compacted, before_tokens, after_tokens, saved_tokens, before_estimated, skipped, guidance, auto } =
        event;
      const stats = { messages_compacted, before_tokens, after_tokens, saved_tokens, before_estimated, skipped, guidance, auto };
      return msgs.map((m) => (m.id === message_id ? { ...m, compaction: stats } : m));
    }
    case 'message.usage':
      // Arrives the moment a model request finishes, well before a
      // tool-calling message's own message.end — it is what lets the context
      // ring move during a long turn instead of only after it (#193).
      return msgs.map((m) => (m.id === event.message_id ? { ...m, usage: usageFromTurn(event.usage) } : m));
    case 'message.end':
      // A reply a progress review cut short before a word of it: nothing to
      // show, so it goes (see `discard` on the event).
      if (event.discard) return msgs.filter((m) => m.id !== event.message_id);
      return msgs.map((m) =>
        m.id === event.message_id
          ? {
              ...m,
              writing: undefined,
              usage: event.usage ? usageFromTurn(event.usage) : m.usage,
              error: event.status === 'error',
              errorText: event.status === 'error' ? event.error : undefined,
              ...(event.status === 'error' && event.error_code ? { errorCode: event.error_code } : {}),
              stopped: event.status === 'cancelled',
            }
          : m,
      );
    case 'tool.call':
      return msgs.map((m) =>
        m.id === event.message_id
          ? {
              ...m,
              writing: undefined,
              tools: [
                ...(m.tools ?? []),
                {
                  tool: event.tool,
                  summary: toolSummary(event.tool, event.args),
                  args: event.args,
                  result: '',
                  callId: event.call_id,
                  ...withPlan(event.tool, event.args, event.message_id),
                },
              ],
            }
          : m,
      );
    case 'tool.result':
      return msgs.map((m) => {
        if (!m.tools?.some((t) => t.callId === event.call_id)) return m;
        return {
          ...m,
          tools: m.tools.map((t) =>
            t.callId === event.call_id
              ? {
                  ...t,
                  // Stripped on every path a tool result arrives by (history, snapshot, live).
                  result: stripTodoReminder(event.output),
                  hasResult: true as const,
                  diff: diffLinesFor(event.diff),
                  ok: event.ok,
                  ...(event.permission ? { permission: event.permission } : {}),
                  ...(event.images?.length ? { images: event.images } : {}),
                  ...(event.browser ? { browser: true as const } : {}),
                  ...(event.notice ? { notice: event.notice } : {}),
                }
              : t,
          ),
        };
      });
    default:
      // model.loading/iteration/approval.request — hook-level state, not
      // per-message; handled by the caller. `todos` is read by nothing: the
      // list comes from the todo_write call itself (lib/todos.ts), and the
      // server sends the event only for app builds that predate that.
      return msgs;
  }
}
