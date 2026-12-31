import type { Workspace } from '@loxaic/types'
export type SurfaceId = 'chat' | 'agent' | 'routines' | 'mcp' | 'stats' | 'launcher' | 'admin'

export type ModelLocation = 'server' | 'device' | 'remote'

export type ConversationKind = 'chat' | 'agent' | 'routine' | 'subagent'

export type MessageLocation = 'server' | 'device'

export type AgentMode = 'planning' | 'manual' | 'auto'

export type RunState = 'running' | 'awaiting_approval' | 'done' | 'error'

export type { ThinkingLevel } from '@loxaic/types'
import type { StreamErrorCode } from '@loxaic/types'

export type ThemePref = 'light' | 'dark' | 'system'

export type SmartRoutingProfile = 'cloud' | 'server' | 'hybrid'

export type { ModelInfo } from '@loxaic/api-client'
export type { ContextBreakdown, ContextCategory, ContextPart, CompactionStats, PaletteSkill, AttachmentRef } from '@loxaic/api-client'
import type { ContextBreakdown, CompactionStats, AttachmentRef } from '@loxaic/api-client'

export { THINKING_LEVELS } from '@loxaic/types'

export type { Workspace } from '@loxaic/types'

/** A custom image (#253) chosen for a new workspace. The server checks the id
 * and fills in the rest; the label is for the screen until it answers. */
export interface ChosenImage {
  id: string
  label: string
}

/**
 * What the client asks for when it starts an agent run. The github form is a
 * *request*: the server looks the repo up, fills in `cloneUrl` and the
 * default branch itself, and refuses anything it cannot verify — so this is
 * deliberately narrower than the stored `Workspace`. An optimistic run holds
 * one of these until the server's row replaces it.
 */
export type WorkspaceChoice =
  | { kind: 'scratch'; image?: ChosenImage }
  | { kind: 'github'; repo: string; baseBranch?: string; branch?: string; image?: ChosenImage }
  /** `executorName` is for the pill before the server has answered; the
   * server takes the name from the live machine, never from this. */
  | {
      kind: 'local';
      executorId: string;
      executorName: string;
      /** With `newFolder`, the machine's Loxaic folder, which the new one is
       * made in (the server names it). */
      path: string;
      isolation: 'direct' | 'container';
      newFolder?: true;
      /** A GitHub repository there: cloned into the new folder, a new git
       * worktree of the clone at `path` (`worktree`; the server names its
       * folder inside that clone), or the clone already at `path` (`reused`),
       * used as it is. */
      github?: { repo: string; baseBranch?: string; branch?: string; worktree?: true; reused?: true };
    }

export interface MessageUsage {
  in: number
  out: number
  /** Generation speed (tokens/sec). */
  tps: number
  /**
   * Prompt-evaluation speed (tokens/sec) over the tokens actually evaluated.
   * Null whenever the backend doesn't report how many that was — LM Studio
   * never does. It must not be derived from `in / ttftMs`: on a cache hit that
   * produces a number like 47,742 tok/s, which is not a speed. Show `in`
   * against `ttftMs` instead.
   */
  promptTps?: number | null
  /** Total wall-clock duration (ms) of the response: model load (if any), prompt eval, and generation. */
  totalMs?: number | null
  /** Time to first token (ms) — the prompt-evaluation cost. */
  ttftMs?: number | null
  /** Tokens the backend reported reusing from its cache. Null = the backend
   * doesn't report it, which is not the same as nothing being cached. */
  cachedTokens?: number | null
  /** Tokens of the prompt that repeated the previous request's prompt exactly
   * — what the server offered the backend to reuse. Available on every
   * backend. */
  reusableTokens?: number | null
  /** Speculative decoding (an MTP head): tokens drafted and accepted. Absent
   * or null when nothing was drafted — not "every guess was wrong". */
  draftTokens?: number | null
  draftAcceptedTokens?: number | null
  /** Attachments this turn's prompt left out because the budget was full.
   * Only ever populated from a live turn, so an empty list means "this turn
   * dropped nothing" and an absent one means we were not told. */
  omittedAttachments?: { ref: string; mime: string; name?: string }[]
  /** What this turn's prompt was made of. Computed server-side — the agent's
   * tool schemas never appear in the message list, so this can't be derived
   * here. Absent on turns predating the feature, and when usage wasn't reported. */
  context?: ContextBreakdown
}

export interface ToolCall {
  tool: string
  summary: string
  /** The call's arguments in full, for the card's details (#267). Set by all
   * three paths that build a ToolCall — the live event, the reconnect
   * snapshot and REST history — which all carry them; absent only on the
   * design fixtures. */
  args?: Record<string, unknown>
  result: string
  /** A result came back — on all three paths, whatever it says. `result`
   * cannot tell: a command that prints nothing has an empty one, and `ok` is
   * absent on rows that predate it. Absent: the call is waiting for approval
   * or running, or its result was never written. */
  hasResult?: true
  duration?: string
  diff?: DiffLine[]
  /** call_id from the agent protocol — used to join a later tool_result while streaming. Not from the design source. */
  callId?: string
  /** Whether the call succeeded — from the live stream, from a reconnect
   * snapshot, and from cold REST history alike, since the persisted
   * `tool_result` block now carries it too. Still optional: a row written
   * before that field existed has none, and absence means "we were not told",
   * never "it succeeded". The card only tints on a positive `false`. Same rule
   * as the omitted-attachments notice. */
  ok?: boolean
  /** A `propose_plan` call's plan, in Markdown — set on that tool only, from
   * its arguments, by all three paths that build a ToolCall (#199). */
  plan?: string
  /** An `ask_questions` call's questions — same three construction sites as
   * `plan`. See lib/plan.ts. */
  questions?: import('./plan').Question[]
  /** A `subagent` call: the task it handed off, and the assistant message the
   * call belongs to — which with `callId` names the sub-agent it started (a
   * model's call ids repeat across messages). Same three construction sites
   * as `plan`. See lib/subAgents.ts. */
  subagent?: { description: string; messageId?: string }
  /** A `todo_write` call's list — same three construction sites as `plan`.
   * See lib/todos.ts. */
  todos?: import('@loxaic/types').Todo[]
  /** Why it ran (or was refused) without a person approving — read-only, a
   * command rule, a sandbox that contains it, or auto mode's permission
   * check. Absent when someone approved it, and from older servers. */
  permission?: import('@loxaic/api-client').ToolPermission
  /** A web_fetch screenshot (#281): attachment refs, served by /v1/files.
   * Same three construction sites as `plan`. */
  images?: import('@loxaic/types').AttachmentRef[]
  /** web_fetch loaded the page in the chat's own browser (#281), not the
   * plain fetch. Same three construction sites as `images`. */
  browser?: true
  /** A failure a person can act on (#254: the sandbox allocation is full),
   * so the card offers the way out. Same three construction sites. */
  notice?: import('@loxaic/types').ToolNotice
}

export interface DiffLine {
  type: 'add' | 'del' | 'meta' | 'ctx'
  text: string
}

export interface Message {
  id?: string
  role: 'user' | 'assistant' | 'summary'
  /** Set on a sub-agent's user messages when its transcript is shown: the
   * agent that started it wrote them, not the person reading. Display only —
   * never stored or sent. */
  fromAgent?: boolean
  /** What to say above a `fromAgent` message that is not a sub-agent's task. */
  fromAgentNote?: string
  /** The row's place in the engine's replay order, from history, a snapshot
   * or `message.start` alike. Absent on an optimistic bubble and from an older
   * server. Used to place a snapshot's messages in a thread loaded a page at a
   * time (#213) — see applySnapshotToMsgs. */
  lamport?: number
  /** When this message began, on this device's clock: arrival of its live
   * `message.start`, or a snapshot's `started_at` corrected by the sync's
   * `server_now`. What the live counter on a still-streaming message times
   * from (lib/liveTimer.ts). Absent from history and from an older server,
   * where the counter falls back to the run's start. */
  startedAt?: number
  model?: string
  text: string
  thinking?: string
  tools?: ToolCall[]
  usage?: MessageUsage
  forks?: string[]
  origin?: MessageLocation
  error?: boolean
  /** Why the turn failed, when the server said. Absent on an `error` message
   * whose reason was never recorded — rendered as a fallback, not a guess. */
  errorText?: string
  /** What kind of failure, when the app offers a way out of it: a reply that
   * could not fit the model's context gets "Edit message" (#166). */
  errorCode?: StreamErrorCode
  /** User-initiated stop (stream.stop), not a failure — rendered distinctly from `error`. */
  stopped?: boolean
  /** The tool call this reply is writing right now, before there is a card for
   * it: live only, and gone once the call is whole or the reply ends. */
  writing?: { tool: string; chars: number }
  /** Present only on role: 'summary' — what a /compact did. Absent while the
   * summary is still streaming (its own `compaction` event hasn't landed yet). */
  compaction?: CompactionStats
  /** User messages only. `ref` is absent for the brief window between an
   * optimistic send and the server's own message.start — `localUri` covers
   * rendering during that gap. */
  attachments?: (Partial<AttachmentRef> & { localUri?: string; mime: string })[]
  /**
   * Who a server-inserted message is attributed to: an old check-in's
   * "answer now" instruction, or a progress note (always null). A user id when
   * a person pressed the button, **null when nobody did** (it timed out, or the
   * server wrote it), and absent when we were not told. The three are rendered
   * differently; see lib/checkinNotice.ts.
   */
  authorUserId?: string | null
  /** User messages only: the project's instructions file changed before this
   * run, and the agent was given the change ahead of this message. From the
   * stored block, or live from `instructions.update`. */
  instructionsUpdate?: { path: string; summary: string }
  /** User messages only: the skill this message invoked ("/name …"), whose
   * instructions the model was given ahead of it. From the stored block, or
   * live from `skill.invoked`. */
  skill?: { name: string; source: 'builtin' | 'user' | 'workspace' }
  /** User messages only: the conversation's skills changed, and the model was
   * told so ahead of this message. From the stored block, or live from
   * `skills.update`. */
  skillsUpdate?: { summary: string }
}

export interface Conversation {
  id: string
  title: string
  kind: ConversationKind
  time: string
  model: string
  location: MessageLocation
  msgs: Message[]
  /** Server-side last-activity timestamp (ISO). The offline cache sorts and
   * evicts on this rather than on when it happened to write a row — the two
   * disagree, and the second one is meaningless to a user. Absent on a
   * locally-created conversation until the server has listed it. */
  updatedAt?: string
  /** What this user may do here. Absent means owner — a locally-created
   * conversation that hasn't round-tripped through the server yet is always
   * the creator's own. */
  role?: ConversationRole
  /** The owner's display name, for a thread shared with this user. Absent on
   * their own conversations, which is what the sidebar keys on to badge. */
  sharedBy?: string
  /** Where an agent conversation's files live. Absent or null means scratch.
   * Fixed at creation; the chooser is only offered before the first run. */
  workspace?: Workspace | WorkspaceChoice | null
  /** An agent thread's last mode: its last run's, or the selector's last pick
   * there (#311). What the selector shows on opening it with nothing running.
   * Absent or null: never recorded. */
  permissionMode?: AgentMode | null
}

export type ConversationRole = 'viewer' | 'editor' | 'owner'

/** May this user send into the conversation? Absent role means their own. */
export function canEdit(conv: { role?: ConversationRole } | null | undefined): boolean {
  return !conv?.role || conv.role === 'owner' || conv.role === 'editor'
}

/**
 * Is this user the owner? Absent role means a conversation created locally
 * this session, which is always the creator's own — only a server round-trip
 * can make it otherwise.
 *
 * What the owner-only actions gate on: sharing, renaming, deleting. The server
 * refuses all three for anyone else and says so silently, so offering them to
 * a guest produces a local change that reverts on the next load.
 */
export function isOwner(conv: { role?: ConversationRole } | null | undefined): boolean {
  return !!conv && (!conv.role || conv.role === 'owner')
}

export interface Routine {
  id: string
  name: string
  prompt: string
  cron: string
  humanized: string
  target: string
  directory: string
  model: string
  lastRun: string | null
  lastRunStatus: string | null
  nextRun: string | null
  enabled: boolean
}

export interface RoutineRun {
  id: string
  status: string
  startedAt: string
  finishedAt: string
  duration: string
  tokens: number
}

export interface TodoItem {
  text: string
  done: boolean
}

export interface ChangedFile {
  path: string
  adds: number
  dels: number
}

export interface AgentRun {
  id: string
  title: string
  target: string
  state: RunState
  mode: AgentMode
  prompt: string
  messages: Message[]
  todos: TodoItem[]
  changedFiles: ChangedFile[]
  contextPercent: number
}

export interface KpiData {
  label: string
  value: string
  delta: string
  deltaDir: 'up' | 'down'
  spark: number[]
}

export interface ChartPoint {
  label: string
  values: Record<string, number>
}

export interface PerModelStat {
  model: string
  conversations: number
  tokens: number
  /** Null when no turn in the window carried a reuse figure. */
  cachePct: number | null
  ppSpeed: number
  tgSpeed: number
  ttftP50: number
  ttftP95: number
  ttftP99: number
}

export interface PerConvStat {
  title: string
  model: string
  tokens: number
  /** Null when no turn in the window carried a reuse figure. */
  cachePct: number | null
  time: string
}

export interface SmartRouting {
  profile: SmartRoutingProfile
  planning: string
  heavyThinking: string
  simpleJobs: string
}
