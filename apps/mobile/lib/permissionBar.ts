import type { PermissionCheckNote, PermissionCheckScript, PermissionMode, ToolPermission } from '@loxaic/api-client';

type CheckRisk = NonNullable<PermissionCheckNote['risk']>;
import { displayModelRef } from '@loxaic/types';
import { MODE_LABELS } from './modeSelector';

/** MCP tools arrive namespaced as `server__tool`; builtins never contain `__`. */
export function splitMcpTool(name: string): { server: string; tool: string } | null {
  const idx = name.indexOf('__');
  if (idx <= 0) return null;
  return { server: name.slice(0, idx), tool: name.slice(idx + 2) };
}

export interface PermissionBarView {
  mcp: { server: string; tool: string } | null;
  /** Whether "Allow always" is offered to this person at all. */
  canAllowAlways: boolean;
  /** Which answer is the filled one: Allow once, Allow always, or Deny when
   * the permission check recommends it. */
  primary: 'once' | 'always' | 'deny';
  /** Why an auto run is asking, and what "Allow always" changes. */
  note: string | null;
  /** What "Allow always" says it records: the command rules for `bash`
   * ("Always allow `gh pr view *`"). Null for the plain button. */
  alwaysLabel: string | null;
  /** Why the command rules ask, as the server says it. Null when only the
   * mode asks, or the permission check sent it (`checkNote`). */
  askNote: string | null;
  /** Why auto mode's permission check sent this to a person. Shown whatever
   * else is offered. */
  checkNote: string | null;
  /** Which model made that check, and at what effort. */
  checkedBy: string | null;
  /** The asking run's mode, said when the selector says another (#311). */
  modeNote: string | null;
  /** What the permission check predicts the call would do. */
  effectNote: string | null;
  /** How risky the permission check judged it; null when it did not say. */
  risk: RiskView | null;
  /** Which of the person's requests the check says this serves. */
  servesNote: ServesView | null;
  /** What the check could not establish. */
  unsureNote: string | null;
  /** What the check tells the person to do. */
  recommend: RecommendView | null;
  /** The scripts the call runs, as the check read them. */
  scripts: ScriptView[];
  /** One line naming them, for the bar; the sheet shows each in full. */
  scriptsNote: string | null;
  /** That it runs more scripts than were read. */
  notReadNote: string | null;
}

export interface RiskView {
  level: CheckRisk;
  label: string;
  /** Which status colour shows it: the component maps each to tokens. */
  tone: 'error' | 'warning' | 'success';
}

const RISK_VIEWS: Record<CheckRisk, RiskView> = {
  high: { level: 'high', label: 'High risk', tone: 'error' },
  medium: { level: 'medium', label: 'Medium risk', tone: 'warning' },
  low: { level: 'low', label: 'Low risk', tone: 'success' },
};

/** The badge for a risk the permission check gave. Anything else — absent,
 * or a level a newer server invents — shows no badge, never "Low". */
export function riskView(risk: string | undefined): RiskView | null {
  return risk === 'high' || risk === 'medium' || risk === 'low' ? RISK_VIEWS[risk] : null;
}

/** The check's prediction, as the line above its reason. */
export function effectNote(effect: string | undefined): string | null {
  const text = effect?.trim();
  return text ? `If allowed: ${text}` : null;
}

export interface ServesView {
  text: string;
  /** It serves nothing the person asked for: shown as a warning. */
  warn: boolean;
}

/** Which request the check says the call serves. Only a check that said
 * "none" in so many words warns; one that said nothing says nothing. */
export function servesNote(check: { serves?: string; unrelated?: true } | undefined): ServesView | null {
  const serves = check?.serves?.trim();
  if (serves) return { text: `Serves your request: ${serves}`, warn: false };
  if (check?.unrelated) return { text: "The check found nothing you asked for that this serves.", warn: true };
  return null;
}

/** What the check could not establish, as the person reads it. */
export function unsureNote(unsure: string | undefined): string | null {
  const text = unsure?.trim();
  return text ? `Not sure: ${text}` : null;
}

export interface RecommendView {
  action: 'allow' | 'deny';
  /** "Recommends: Deny — <why>". */
  text: string;
}

/**
 * What the check tells the person to do. A check that gave no answer (a
 * timeout, an unreadable reply, an error) has no recommendation, and says
 * so rather than guess: the person decides on the call alone.
 */
export function recommendView(check: PermissionCheckNote | undefined): RecommendView | null {
  const rec = check?.recommend;
  if (rec?.action !== 'allow' && rec?.action !== 'deny') return null;
  const word = rec.action === 'allow' ? 'Allow' : 'Deny';
  const why = rec.text?.trim();
  return { action: rec.action, text: why ? `Recommends: ${word} — ${why}` : `Recommends: ${word}` };
}

export interface ScriptView {
  /** Index-free key: path and project script together are unique per call. */
  key: string;
  /** "/tmp/patch.js · run by node", or "npm run build". */
  title: string;
  /** Where it came from, from the server's own record of the agent's calls. */
  origin: string;
  /** The agent wrote it: shown as a warning, since it is model-written. */
  byAgent: boolean;
  /** Said when the same command changes it before it runs. */
  changedFirst: string | null;
  /** What is on disk now, or why there is nothing to show. */
  content: string;
  /** The content is the file itself, not a sentence about it. */
  hasContent: boolean;
}

/** The scripts a call runs, as the person is shown them. */
export function scriptViews(scripts: readonly PermissionCheckScript[] | undefined): ScriptView[] {
  return (scripts ?? []).map((s) => {
    const byAgent = s.written_by === 'agent';
    const content =
      s.content !== undefined
        ? `${s.content}${s.truncated ? '\n[… only the first 8 KB is shown]' : ''}`
        : s.missing
          ? 'It does not exist yet.'
          : s.withheld
            ? 'Not shown: its name or place says it may hold credentials or private settings, so it was not read.'
            : s.unresolved
              ? 'Not read: its path, or a folder the command changes to first, cannot be worked out, so which file runs is unknown.'
              : s.too_large
                ? 'Not read: package.json is too large to look this script up in.'
                : 'It could not be read.';
    return {
      key: `${s.path}:${s.package_script ?? ''}`,
      title: s.package_script ? `${s.via} ${s.package_script}` : `${s.path} · run by ${s.via}`,
      origin: byAgent
        ? `Written by the agent in this conversation${s.written_with ? ` (${s.written_with})` : ''}`
        : 'Not written by the agent in its recent calls',
      byAgent,
      changedFirst: s.modified_before ? 'This command changes it before running it, or may do.' : null,
      content,
      hasContent: s.content !== undefined,
    };
  });
}

/** The bar's one line about the scripts: which, and that Details shows them. */
export function scriptsNote(scripts: readonly PermissionCheckScript[] | undefined): string | null {
  if (!scripts || scripts.length === 0) return null;
  const names = scripts.map((s) => (s.package_script ? `${s.via} ${s.package_script}` : s.path)).join(', ');
  const agent = scripts.some((s) => s.written_by === 'agent') ? ', written by the agent' : '';
  return `Runs ${names}${agent}. Details shows what is in it.`;
}

/** That some of what the call runs was read by nobody. */
export function notReadNote(count: number | undefined): string | null {
  if (count === undefined || count <= 0) return null;
  return count === 1 ? 'It runs 1 more script that was not read.' : `It runs ${String(count)} more scripts that were not read.`;
}

/**
 * The line naming the asking run's mode, when the selector says another
 * (#311): a pick of Planning waits for the next message, and an older server
 * switches no run at all. The run's mode is the approval's own, never the
 * selector's; null when either is unknown or they agree.
 */
export function runModeNote(runMode: PermissionMode | undefined, selectorMode: PermissionMode | undefined): string | null {
  if (!runMode || !selectorMode || runMode === selectorMode) return null;
  return `This run is in ${MODE_LABELS[runMode]} mode. ${MODE_LABELS[selectorMode]} applies from your next message.`;
}

/**
 * Why the permission check asked instead of answering, always with its
 * reason. A high risk always asks, even over the check's own ALLOW, so that
 * reason may argue for running it: it is labelled as the check's, after the
 * rule that sent it here.
 */
export function permissionCheckNote(check: PermissionCheckNote | undefined): string | null {
  if (!check) return null;
  const reason = check.reason?.trim();
  const because = reason ? ` ${reason}` : '';
  switch (check.outcome) {
    case 'ask': {
      const bounced =
        check.refusals !== undefined && check.refusals > 0
          ? ` It had already sent ${String(check.refusals)} of the agent's calls back to it.`
          : '';
      if (check.risk === 'high') {
        return `High risk: auto mode always asks you.${reason ? ` The check's reason: ${reason}` : ''}${bounced}`;
      }
      return (reason ? `Auto mode's permission check asked you: ${reason}` : "Auto mode's permission check wasn't sure, so it is asking you.") + bounced;
    }
    case 'timeout':
      return `Auto mode's permission check took too long, so it is asking you, with no recommendation.${because}`;
    case 'unparseable':
      return `Auto mode's permission check gave an answer that couldn't be read, so it is asking you, with no recommendation.${because}`;
    case 'error':
      return `Auto mode's permission check could not run, so it is asking you, with no recommendation.${because}`;
    case 'cancelled':
      return "Auto mode's permission check was stopped, so it is asking you, with no recommendation.";
  }
}

const BASH_AUTO_ALWAYS_NOTE =
  "In auto mode the permission check takes your rules into account, but can still ask about a command they allow.";

/**
 * What the agent's permission bar offers (#266), from facts about the run that
 * is asking, never from the mode selector. The selector is the next message's
 * mode, resets to Manual on a reload and can be tapped while a run is parked:
 * read from it, the bar promised a standing grant on a manual run and hid one
 * on an auto run.
 *
 * "Allow always" is offered only to the person the server will record it for,
 * `granterUserId` (whoever sent the run). An editor on a shared conversation
 * can answer the call, and a server that predates the field ignores the
 * request, so neither is shown a button that would do less than it says.
 *
 * For `bash` it is offered only with the command rules the server proposed
 * (`rules`), and says which: a grant is a rule like `gh pr view *`, never the
 * whole tool. No rules — a command no rule can say exactly, or a server that
 * predates them — and there is no standing grant to offer. In an auto run the
 * rule informs the permission check rather than skipping it, so the note says
 * the button does not end every question.
 *
 * The buttons mean the same thing in every mode. In an auto run asking about
 * an MCP tool, "Allow always" is the filled one, because the prompt exists
 * only until that tool has been allowed. Where the permission check
 * recommends denying, Deny is.
 */
export function permissionBarView(
  approval: {
    tool: string;
    mode?: PermissionMode;
    granterUserId?: string;
    rules?: string[];
    check?: PermissionCheckNote;
    askReason?: string;
  },
  viewerUserId: string | null | undefined,
  /** The selector, only to say when the run's mode is not what it shows. */
  selectorMode?: PermissionMode,
): PermissionBarView {
  const mcp = splitMcpTool(approval.tool);
  const checkNote = permissionCheckNote(approval.check);
  const modeNote = runModeNote(approval.mode, selectorMode);
  const recommend = recommendView(approval.check);
  const askReason = approval.askReason?.trim();
  const checked = {
    checkedBy: checkedBy(approval.check),
    askNote: askReason && !checkNote ? askReason : null,
    effectNote: effectNote(approval.check?.effect),
    risk: riskView(approval.check?.risk),
    servesNote: servesNote(approval.check),
    unsureNote: unsureNote(approval.check?.unsure),
    recommend,
    scripts: scriptViews(approval.check?.scripts),
    scriptsNote: scriptsNote(approval.check?.scripts),
    notReadNote: notReadNote(approval.check?.scripts_not_read),
  };
  const denyFirst = recommend?.action === 'deny';
  const isGranter = approval.granterUserId != null && approval.granterUserId === viewerUserId;
  if (approval.tool === 'bash') {
    const rules = approval.rules ?? [];
    const canAllowAlways = isGranter && rules.length > 0;
    return {
      mcp: null,
      canAllowAlways,
      primary: denyFirst ? 'deny' : 'once',
      note: canAllowAlways && approval.mode === 'auto' ? BASH_AUTO_ALWAYS_NOTE : null,
      alwaysLabel: canAllowAlways ? `Always allow ${rules.map((r) => `\`${r}\``).join(' and ')}` : null,
      checkNote,
      modeNote,
      ...checked,
    };
  }
  if (mcp && approval.mode === 'auto' && isGranter) {
    return {
      mcp,
      canAllowAlways: true,
      primary: denyFirst ? 'deny' : 'always',
      note:
        `Auto mode asks before an MCP tool is first used. “Allow always” lets ${mcp.tool} ` +
        `from ${mcp.server} run without asking from now on, in every conversation and mode.`,
      alwaysLabel: null,
      checkNote,
      modeNote,
      ...checked,
    };
  }
  // A fetch or write the permission check sent here is this one call: the
  // server records no grant of the whole tool for it, so none is offered.
  return {
    mcp,
    canAllowAlways: isGranter && !approval.check,
    primary: denyFirst ? 'deny' : 'once',
    note: null,
    alwaysLabel: null,
    checkNote,
    modeNote,
    ...checked,
  };
}

/**
 * The line under a tool call saying why it ran, or did not: a rule, the
 * read-only set, or the permission check's verdict and reason, whichever way
 * it went and whoever had the last word. Null when a person approved a call
 * no check was involved in (nothing to explain), the server did not say, or
 * it said something this build does not know.
 */
export function permissionBadge(permission: ToolPermission | undefined): string | null {
  if (!permission) return null;
  const reason = permission.reason?.trim();
  const said = reason ? ` · ${reason}` : '';
  switch (permission.by) {
    case 'readonly':
      return 'Read-only command · ran without asking';
    case 'rule':
      return permission.rule ? `Allowed by your rule \`${permission.rule}\`` : 'Allowed by your command rules';
    case 'isolated':
      return 'Ran without asking · sandbox has no network';
    case 'classifier':
      return `Allowed by auto mode's check${said}`;
    case 'checked-refused':
      return `Blocked by auto mode's check, and sent back to the agent${said}`;
    case 'asked': {
      const answer =
        permission.answer === 'allowed'
          ? 'you allowed it'
          : permission.answer === 'denied'
            ? 'you denied it'
            : permission.answer === 'unanswered'
              ? 'nobody answered'
              : null;
      const lead =
        permission.outcome === 'ask' || permission.outcome === undefined
          ? "Auto mode's check asked you"
          : permission.outcome === 'answered'
            ? "Answered before auto mode's check had decided"
            : permission.outcome === 'cancelled'
              ? "Auto mode's check was stopped"
              : permission.outcome === 'unparseable'
                ? "Auto mode's check gave an answer that couldn't be read"
                : "Auto mode's check could not decide";
      return [lead + said, answer].filter((p): p is string => p !== null).join(' · ');
    }
    case 'denied':
      return permission.rule ? `Denied by your rule \`${permission.rule}\`` : 'Denied by your command rules';
    case 'refused':
      return 'Refused · planning mode runs only read-only commands';
    default:
      return null;
  }
}

/**
 * Which model made a check and how hard it was asked to think: "Checked by
 * Qwen4 35B · Low effort". Null when no model was asked, or the server did
 * not say.
 */
export function checkedBy(check: { model?: string; effort?: string; outcome?: string } | undefined): string | null {
  const who = checkModelName(check);
  if (!who) return null;
  return check?.outcome === 'cancelled' ? `It was checking with ${who}` : `Checked by ${who}`;
}

/** A check's model and effort, as people read them. */
export function checkModelName(check: { model?: string; effort?: string } | undefined): string | null {
  if (!check?.model) return null;
  const word = check.effort?.toLowerCase();
  const effort = !word ? '' : word === 'off' || word === 'on' ? ` · thinking ${word}` : ` · ${check.effort ?? ''} effort`;
  return `${displayModelRef(check.model)}${effort}`;
}

/** The check's prediction under a call it judged, when it gave one. */
export function permissionEffect(permission: ToolPermission | undefined): string | null {
  if (permission?.by !== 'classifier' && permission?.by !== 'checked-refused' && permission?.by !== 'asked') return null;
  const effect = permission.effect?.trim();
  if (!effect) return null;
  return permission.by === 'classifier' || permission.answer === 'allowed' ? `Effect: ${effect}` : `If allowed: ${effect}`;
}
