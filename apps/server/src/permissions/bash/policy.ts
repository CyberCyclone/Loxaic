/**
 * Whether a `bash` call runs, asks, is checked, or is refused — the one
 * decision the tool loop asks of a command (engine.ts's runOneToolCall).
 *
 * A command line is judged by its simple commands (parse.ts): it is only as
 * allowed as its least allowed part, so `ls && rm -rf build` asks about the
 * `rm`. Precedence per part: a person's deny, then their ask, then their
 * allow, then the built-in "always ask" commands (rules.ts), then the
 * built-in read-only set (readonly.ts). What nothing covers falls to the
 * mode:
 * - manual asks;
 * - auto runs it where the sandbox is truly isolated (a container with no
 *   network: the worst it can do is wreck a disposable directory), and
 *   otherwise sends it to the permission check (check.ts). There an allow
 *   rule does not skip the check: `gh *` covers a comment and deleting a
 *   repository alike, so the check is told the rule and judges the command.
 *   What a rule does settle is "always ask": a push it covers is checked;
 * - planning refuses anything that is not built-in read-only. A person's
 *   allow rules do not count there: planning is for looking, and its
 *   description says so.
 */
import { parseCommand, type Segment } from "./parse.ts";
import { isReadOnlySegment } from "./readonly.ts";
import { isBuiltinAsk, isCheckableRedirect, proposeRule, ruleMatches, type CommandRule } from "./rules.ts";

export type BashMode = "manual" | "auto" | "planning";

export type RanBy = "readonly" | "rule" | "isolated";

export type BashDecision =
  | { kind: "deny"; rule: string; reason: string }
  | { kind: "refuse"; reason: string }
  | { kind: "run"; by: RanBy; rule?: string }
  | { kind: "ask"; rules: string[]; reason: string }
  /** `allowed`: the person's allow rules that cover part of the command, for
   * the check to weigh. */
  | { kind: "classify"; rules: string[]; allowed: string[] };

type Part =
  | { state: "deny"; rule: string }
  | { state: "ask-rule"; rule: string }
  | { state: "allowed"; rule: string }
  | { state: "readonly" }
  /** `butRedirect`: an allow rule that covers all of it but a redirect, and
   * whether the check may weigh that redirect (`isCheckableRedirect`). */
  | { state: "builtin-ask" | "open"; butRedirect?: { rule: string; checkable: boolean } };

function judge(seg: Segment, rules: readonly CommandRule[]): Part {
  const first = (action: CommandRule["action"], strict: boolean) =>
    rules.find((r) => r.action === action && ruleMatches(r.pattern, seg, strict));
  const deny = first("deny", false);
  if (deny) return { state: "deny", rule: deny.pattern };
  const ask = first("ask", false);
  if (ask) return { state: "ask-rule", rule: ask.pattern };
  const allow = first("allow", true);
  if (allow) return { state: "allowed", rule: allow.pattern };
  const state = isBuiltinAsk(seg) ? "builtin-ask" : isReadOnlySegment(seg) ? "readonly" : "open";
  if (state === "readonly") return { state };
  const butRedirect = rules.find((r) => r.action === "allow" && ruleMatches(r.pattern, { ...seg, redirects: [] }, true));
  return {
    state,
    ...(butRedirect ? { butRedirect: { rule: butRedirect.pattern, checkable: seg.redirects.every(isCheckableRedirect) } } : {}),
  };
}

/** The allow rules the check is told of: those covering a part that is not
 * read-only, a redirect aside, which the check sees for itself. */
function allowedBy(segments: readonly Segment[], parts: readonly Part[]): string[] {
  const out = new Set<string>();
  parts.forEach((p, n) => {
    const rule = p.state === "allowed" ? p.rule : "butRedirect" in p && p.butRedirect?.checkable ? p.butRedirect.rule : undefined;
    if (rule !== undefined && !isReadOnlySegment(segments[n])) out.add(rule);
  });
  return [...out];
}

/** The rules "Allow always" would record: one per part that needs approval,
 * or none at all when any such part has no rule that says exactly it. */
function proposals(segments: readonly Segment[], parts: readonly Part[]): string[] {
  const out: string[] = [];
  for (let n = 0; n < segments.length; n++) {
    if (parts[n].state !== "open" && parts[n].state !== "builtin-ask") continue;
    const rule = proposeRule(segments[n]);
    if (rule === null) return [];
    if (!out.includes(rule)) out.push(rule);
  }
  return out;
}

const BUILTIN_ASK_REASON = "Pushing, GitHub writes and sudo always ask, unless one of your rules allows them.";

/** Why a command a rule seems to allow still asks: only its redirect is left
 * uncovered. Null when anything else about it asks too. */
function redirectReason(parts: readonly Part[]): string | null {
  const asking = parts.filter((p): p is Extract<Part, { butRedirect?: unknown }> => p.state === "builtin-ask" || p.state === "open");
  const rule = asking.at(0)?.butRedirect?.rule;
  if (rule === undefined || asking.some((p) => p.butRedirect === undefined)) return null;
  return `Your rule \`${rule}\` allows this command, but not where it redirects.`;
}

export function decideBash(input: {
  command: string;
  mode: BashMode;
  rules: readonly CommandRule[];
  /** A container sandbox with no network (see isolationFor). */
  isolated: boolean;
}): BashDecision {
  const { mode, rules, isolated } = input;
  const parsed = parseCommand(input.command);
  if (!parsed.ok) {
    const reason = `Loxaic can't check this command by its parts (${parsed.reason}).`;
    if (mode === "planning") return { kind: "refuse", reason: `${reason} Planning mode runs only read-only commands.` };
    if (mode === "auto") return isolated ? { kind: "run", by: "isolated" } : { kind: "classify", rules: [], allowed: [] };
    return { kind: "ask", rules: [], reason };
  }
  const segments = parsed.segments;
  if (segments.length === 0) return { kind: "run", by: "readonly" };
  const parts = segments.map((seg) => judge(seg, rules));

  const denied = parts.find((p): p is Extract<Part, { state: "deny" }> => p.state === "deny");
  if (denied) {
    return { kind: "deny", rule: denied.rule, reason: `Not run: your rule \`${denied.rule}\` denies this command.` };
  }
  // Planning runs read-only commands and nothing else, before any ask rule is
  // looked at: an ask rule only ever adds a question, so it must not turn a
  // refusal into a prompt someone can approve. Judged on the command itself,
  // since a part's state records only the rule that matched it first.
  if (mode === "planning" && !segments.every(isReadOnlySegment)) {
    return {
      kind: "refuse",
      reason: "Not run: planning mode runs only read-only commands (listing, reading, searching, git and gh reads).",
    };
  }
  const askRule = parts.find((p): p is Extract<Part, { state: "ask-rule" }> => p.state === "ask-rule");
  if (askRule) return { kind: "ask", rules: [], reason: `Your rule \`${askRule.rule}\` asks about this command.` };
  if (mode === "planning") return { kind: "run", by: "readonly" };

  // A redirect to a temporary file is no reason to ask about a push or a
  // GitHub write a rule covers: in auto mode the check sees where it writes.
  // One anywhere else outside the workspace, or into `.git`, still asks: what
  // it writes there could run later.
  if (parts.some((p) => p.state === "builtin-ask" && !(mode === "auto" && p.butRedirect?.checkable === true))) {
    return { kind: "ask", rules: proposals(segments, parts), reason: redirectReason(parts) ?? BUILTIN_ASK_REASON };
  }
  if (parts.every((p) => p.state === "readonly")) return { kind: "run", by: "readonly" };
  if (mode === "auto" && !isolated) {
    // Read-only runs unchecked even where a rule matched it first.
    if (segments.every(isReadOnlySegment)) return { kind: "run", by: "readonly" };
    return { kind: "classify", rules: proposals(segments, parts), allowed: allowedBy(segments, parts) };
  }
  const open = parts.some((p) => p.state === "open" || p.state === "builtin-ask");
  if (!open) {
    const rule = parts.find((p): p is Extract<Part, { state: "allowed" }> => p.state === "allowed")?.rule;
    return { kind: "run", by: "rule", ...(rule ? { rule } : {}) };
  }
  if (mode === "auto") return { kind: "run", by: "isolated" };
  return { kind: "ask", rules: proposals(segments, parts), reason: redirectReason(parts) ?? "" };
}
