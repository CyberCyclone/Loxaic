import { THINKING_LEVELS, effectiveThinkingLevel, type ModelThinking, type ThinkingLevel } from "@loxaic/types";

/**
 * Which thinking levels a model takes, and what a level becomes on the wire.
 *
 * Modelled on OpenCode: every model carries the list of levels it is known to
 * accept, worked out once when the model is listed, and a model with no list
 * is sent no field at all — a hosted API answers a field it does not know with
 * a 400, and a chat template rejects an effort it does not name (Qwen3.8's
 * raises "Unexpected reasoning effort"). Unlike OpenCode, a host model's list
 * comes from its own chat template rather than a table keyed on its name.
 */

/** Every effort word a backend or template is known to use, cheapest first. */
const KNOWN_EFFORTS = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The longest chat template read, from either producer (a GGUF header, a
 * provider's `/props`). Real templates are a few to a few tens of KB.
 */
export const MAX_CHAT_TEMPLATE_CHARS = 1024 * 1024;

/**
 * The bodies of a template's Jinja tags (`{% … %}`, `{{ … }}`), in order.
 *
 * A hand-rolled scan rather than a regex: a lazy `[\s\S]*?` has to run to the
 * end of the input before it can fail at an opener that never closes, so a
 * template of unterminated `{%` was quadratic — 2.3 s for 128 KB, minutes at
 * the cap, all of it on the event loop. Here each closer is searched for once
 * per opener kind: once a kind's closer is known to be absent from a point on,
 * no later opener of that kind is tried. The next opener of each kind is kept
 * until the scan passes it, too: looking again after every tag for a `{{` that
 * is far off, or absent, was quadratic the same way.
 */
function* tagBodies(template: string): Generator<string> {
  let pos = 0;
  let stmtClosed = true;
  let exprClosed = true;
  let nextStmt = template.indexOf("{%");
  let nextExpr = template.indexOf("{{");
  for (;;) {
    if (nextStmt !== -1 && nextStmt < pos) nextStmt = template.indexOf("{%", pos);
    if (nextExpr !== -1 && nextExpr < pos) nextExpr = template.indexOf("{{", pos);
    const stmt = stmtClosed ? nextStmt : -1;
    const expr = exprClosed ? nextExpr : -1;
    if (stmt === -1 && expr === -1) return;
    const isStmt = expr === -1 || (stmt !== -1 && stmt < expr);
    const open = isStmt ? stmt : expr;
    const close = template.indexOf(isStmt ? "%}" : "}}", open + 2);
    if (close === -1) {
      if (isStmt) stmtClosed = false;
      else exprClosed = false;
      pos = open + 2;
      continue;
    }
    yield template.slice(open + 2, close);
    pos = close + 2;
  }
}

const LITERAL_RE = /'([^'\\]*)'|"([^"\\]*)"/g;

/** A variable read in a tag, literals already blanked: not `message.effort`. */
const NAME_RE = /(?<![\w.])[A-Za-z_]\w*/g;

/** A filter with its arguments: `| default('high', true)`. */
const FILTER_RE = /\|\s*[A-Za-z_]\w*\s*(?:\([^()]*\))?/g;

/** The words a tag quotes, and where each sits in it. */
function quotedWords(body: string): { word: string; at: number }[] {
  // One of the two groups matched: the single- or the double-quoted one.
  return [...body.matchAll(LITERAL_RE)].map((m) => ({ word: (m.at(1) ?? m.at(2) ?? "").trim().toLowerCase(), at: m.index }));
}

const isEffortWord = (word: string): boolean => (KNOWN_EFFORTS as readonly string[]).includes(word);

/**
 * The variables that hold the effort at one point of a template: `reasoning_effort`
 * itself, and what it was copied into (`set effort = reasoning_effort |
 * default('high')`). `follow` is told each tag in order.
 */
class EffortNames {
  /** Each copy, with the `if` branch it was made in. */
  private copies = new Map<string, number>();
  /** The `if` branches open now, innermost last. Numbered as they open, so a
   * copy numbered at or after an open branch was made inside it. */
  private branches = [0];
  private lastBranch = 0;
  /** Copies hidden by the loop variable of each open `for`. */
  private hidden: [string, number][][] = [];

  has(name: string): boolean {
    return name === "reasoning_effort" || this.copies.has(name);
  }

  /** `flat` is the tag with literals, filters and brackets blanked. */
  follow(flat: string, body: string): void {
    const keyword = /^[-+]?\s*([a-z]+)\b/.exec(flat)?.[1];
    if (keyword === "if") this.branches.push(++this.lastBranch);
    else if (keyword === "elif" || keyword === "else") this.branches[this.branches.length - 1] = ++this.lastBranch;
    else if (keyword === "endif") this.branches.pop();
    else if (keyword === "for") this.hide(flat);
    else if (keyword === "endfor") for (const [name, branch] of this.hidden.pop() ?? []) this.copies.set(name, branch);
    else if (keyword === "set") this.assign(flat, body);
  }

  private hide(flat: string): void {
    const end = flat.search(/\bin\b/);
    const bound = (end === -1 ? "" : flat.slice(0, end)).match(NAME_RE) ?? [];
    const gone: [string, number][] = [];
    for (const name of bound) {
      const branch = this.copies.get(name);
      if (branch !== undefined) gone.push([name, branch]);
      this.copies.delete(name);
    }
    this.hidden.push(gone);
  }

  /**
   * Only a value that *is* the effort makes a copy: every arm of it a plain
   * name or literal, and one of them the effort. A flag, a string or an object
   * worked out from it (`reasoning_effort != 'none'`) is something else, and
   * the words beside that are not efforts.
   */
  private assign(flat: string, body: string): void {
    const set = /^[-+]?\s*set\s+([A-Za-z_]\w*)\s*=([\s\S]*)$/.exec(flat);
    if (!set) return;
    const [, name, value] = set;
    // `a if test else b`: the pieces that follow an `if` are tests, not values.
    const pieces = value.replace(/[-+]$/, "").split(/\b(if|else)\b/);
    const values = pieces
      .filter((_, i) => i % 2 === 0 && pieces[i - 1] !== "if")
      .flatMap((arm) => arm.split(/\bor\b/))
      .map((v) => v.trim());
    const plain = values.every((v) => /^(?:'\s*'|[A-Za-z_][\w.]*)$/.test(v));
    const branch = this.branches.at(-1) ?? 0;
    if (plain && values.some((v) => this.has(v))) {
      this.copies.set(name, branch);
      return;
    }
    // Still the effort when it is set to one of its words, or worked out from
    // itself; and when it is set in a branch the copy was not made in, which
    // may not be the one taken (`{% else %}{% set effort = fallback %}`).
    const made = this.copies.get(name);
    if (made === undefined || made < branch) return;
    const word =
      values.every((v) => v.startsWith("'") || v.toLowerCase() === "none") &&
      quotedWords(body).every((q) => q.word === "" || isEffortWord(q.word));
    if (!word && !(value.match(NAME_RE) ?? []).some((n) => this.has(n))) this.copies.delete(name);
  }

  /** Whether a test is true for the words it names and no others: `effort ==
   * 'max'`, `effort in ['max']`, or several of those joined by `or`. */
  namesWords(test: string): boolean {
    return test
      .replace(/[-+]$/, "")
      .split(/\bor\b/)
      .every((part) => {
        const name = /^\s*([A-Za-z_]\w*)\s*(?:==|\bin\b)[\s'[\],]*$/.exec(part)?.[1];
        return name !== undefined && this.has(name);
      });
  }
}

/**
 * A model's control from its chat template, or null for a template with none.
 *
 * - `reasoning_effort` referenced → graded levels. The words offered are the
 *   effort literals in the tags that mention it, or a variable it was copied
 *   into (Mistral's NemoChonk checks `effort`), each at its own
 *   `THINKING_LEVELS` step and sent verbatim: a template that **validates**
 *   the value (a `not in` test, or `raise_exception` beside it) accepts
 *   exactly those words and nothing else — Qwen4's `xhigh` is not its "high"
 *   step, and folding or dropping one sends what the template refuses. One
 *   that only reads it (gpt-oss renders "Reasoning: {{ reasoning_effort }}")
 *   takes low/medium/high as well. A word tested only to be refused
 *   (`effort == 'max'` and then `raise_exception`) is not offered.
 * - `enable_thinking` referenced → the model can be told not to think, which
 *   is what `None` sends (llama.cpp turns `reasoning_effort: "none"` into
 *   `enable_thinking = false`). Alone, without efforts, it is an on/off toggle.
 *
 * Pure and linear in the template's length (see `tagBodies`): it is a
 * stranger's file, or a stranger's HTTP response.
 */
export function thinkingFromTemplate(template: string | null | undefined): ModelThinking | null {
  if (!template || template.length > MAX_CHAT_TEMPLATE_CHARS) return null;
  const takesEffort = template.includes("reasoning_effort");
  const takesToggle = template.includes("enable_thinking");
  if (!takesEffort && !takesToggle) return null;
  if (!takesEffort) {
    // On or off only, with no words of its own: off is llama.cpp's `none` on
    // the wire, and the picker says Off / On.
    return { levels: ["None", "Medium"], toggle: true, dialect: "llama", wire: {}, labels: {} };
  }

  const words = new Set<string>();
  const refused = new Set<string>();
  const names = new EffortNames();
  let validates = false;
  // The words the tag before this one tested for, when that is all it did.
  let tested: string[] = [];
  for (const body of tagBodies(template)) {
    // Blanked to the same length, so a place in one is the same place in all.
    const code = body.replace(LITERAL_RE, (m) => `'${" ".repeat(m.length - 2)}'`);
    const flat = code.replace(FILTER_RE, (m) => " ".repeat(m.length)).replace(/[()]/g, " ");
    names.follow(flat, body);
    const quoted = quotedWords(body);
    const raises = code.includes("raise_exception");

    const test = /\b(?:el)?if\b/.exec(flat);
    const from = test ? test.index + test[0].length : flat.length;
    const only = test && names.namesWords(flat.slice(from)) ? quoted.filter((q) => q.at >= from && flat[q.at] === "'").map((q) => q.word) : [];
    const refuses = raises ? [...tested, ...only] : [];
    tested = /^[-+]?\s*(?:el)?if\b/.test(flat) ? only : [];
    if (refuses.length > 0) {
      for (const word of refuses) refused.add(word);
      continue;
    }

    // Looked up name by name, not once per known variable: a template of
    // nothing but copies would make that quadratic.
    const reads = (code.match(NAME_RE) ?? []).some((name) => names.has(name));
    if (!reads && !body.includes("reasoning_effort")) continue;
    // Only the effort's own `not in`: `effort and role not in ['tool']` says
    // nothing about which efforts are accepted.
    const checked = [...flat.matchAll(/(?<![\w.])([\w.]+)\s+not\s+in\b/g)].some(([, name]) => names.has(name) || name.includes("reasoning_effort"));
    if (checked || raises) validates = true;
    for (const { word } of quoted) if (isEffortWord(word)) words.add(word);
  }
  if (!validates) for (const w of ["low", "medium", "high"]) words.add(w);
  for (const word of refused) words.delete(word);
  const thinking = fromEffortWords("llama", [...words], takesToggle);
  return thinking.levels.length > 0 ? thinking : null;
}

/**
 * The levels a set of effort words supports, and the word each level sends.
 *
 * Every word goes out as the template wrote it, at its own step of the
 * ladder: `off` is None's word where the template names it (a template that
 * validates its efforts refuses anything else), and `minimal`/`xhigh`/`max`
 * are steps of their own, never folded into a neighbour. A template that
 * names no off word but reads `enable_thinking` still offers None, on
 * llama.cpp's own word — the kwarg `thinkingFields` sends with every llama
 * None (whether or not `takesToggle` says the template reads it) renders off
 * however the build is told.
 *
 * The words are a scan of the template's literals, so an alias is not seen:
 * a template that rewrites one word to another before validating (Qwen3.8's
 * `== 'high'` → `set … = 'xhigh'`) offers both as steps that do the same
 * thing. Telling an alias from a step means interpreting Jinja control flow,
 * which a template can express in many shapes; a wrong guess would drop a
 * level the template does validate, where a duplicate row is only redundant.
 */
function fromEffortWords(dialect: ModelThinking["dialect"], words: string[], canTurnOff: boolean): ModelThinking {
  const has = (w: string) => words.includes(w);
  const wire: Partial<Record<ThinkingLevel, string>> = {};
  const labels: Partial<Record<ThinkingLevel, string>> = {};
  const steps: [ThinkingLevel, string][] = [
    ["Minimal", "minimal"],
    ["Low", "low"],
    ["Medium", "medium"],
    ["High", "high"],
    ["Xhigh", "xhigh"],
    ["Max", "max"],
  ];
  for (const [level, word] of steps) {
    if (!has(word)) continue;
    wire[level] = word;
    labels[level] = word;
  }
  // Off: the template's own word where it has one ("off" — Qwen4's), else
  // llama.cpp's `none`. The label is None's ladder name: the picker shows
  // "Off" whatever the word, and a second word would be a second thing.
  if (has("off")) wire.None = "off";
  else if (has("none")) wire.None = "none";
  else if (canTurnOff) wire.None = "none";
  const levels = THINKING_LEVELS.filter((l) => wire[l] !== undefined);
  const thinking: ModelThinking = { levels, toggle: false, dialect, wire, labels };
  if (canTurnOff) thinking.takesToggle = true;
  return thinking;
}

/**
 * OpenAI's reasoning models, by id. A table, so it goes stale as models
 * arrive — the same trade OpenCode makes (`openaiReasoningEfforts`), and the
 * only signal there is: OpenAI's `/models` says nothing about reasoning.
 *
 * - o1 / o3 / o4-mini and gpt-5 take low/medium/high.
 * - gpt-5.1 and later also take "none"; older ones answer it with a 400.
 * - gpt-5-pro takes "high" only.
 * - Chat variants (`gpt-5-chat-latest`), o1-mini and o1-preview take nothing.
 */
export function openAiThinking(id: string): ModelThinking | null {
  const name = id.toLowerCase().replace(/^openai\//, "");
  if (/(^|-)chat(-|$)/.test(name) || /^o1-(mini|preview)/.test(name)) return null;
  if (/^o[134](-|$)/.test(name)) return fromEffortWords("openai", ["low", "medium", "high"], false);
  const gpt = /^gpt-(\d+)(?:\.(\d+))?/.exec(name);
  if (!gpt) return null;
  const major = Number(gpt[1]);
  const minor = gpt[2] ? Number(gpt[2]) : 0;
  if (major < 5) return null;
  if (/-pro(-|$)/.test(name)) return fromEffortWords("openai", ["high"], false);
  const newer = major > 5 || minor >= 1;
  return fromEffortWords("openai", newer ? ["none", "low", "medium", "high"] : ["low", "medium", "high"], false);
}

/**
 * OpenRouter says per model whether it takes `reasoning`
 * (`supported_parameters`). `None` is not offered: some reasoning models
 * cannot be switched off, and the listing does not say which.
 */
export function openRouterThinking(supportedParameters: unknown): ModelThinking | null {
  if (!Array.isArray(supportedParameters) || !supportedParameters.includes("reasoning")) return null;
  return fromEffortWords("openrouter", ["low", "medium", "high"], false);
}

/**
 * The request-body fields for a level, or `{}` for a model that takes none.
 * The level is clamped to one the model offers first, so a word the backend
 * would refuse is never sent, and the word sent is the model's own
 * (`wire`) — a validating template refuses anything it does not name.
 *
 * - llama.cpp: `reasoning_effort`, which it forwards to the chat template.
 *   A toggle model's "on" is `chat_template_kwargs.enable_thinking = true`.
 * - OpenAI: `reasoning_effort`.
 * - OpenRouter: `reasoning.effort`.
 *
 * With llama.cpp the level is rendered into the *system prompt*, so these
 * fields are part of the prompt prefix: everything that must extend a
 * conversation's cached prefix (a compaction, a context-stage warm-up) sends
 * exactly the fields its last run did (request-shape.ts).
 */
export function thinkingFields(
  thinking: ModelThinking | null | undefined,
  wanted: ThinkingLevel,
): Record<string, unknown> {
  if (!thinking || thinking.levels.length === 0) return {};
  const level = effectiveThinkingLevel(thinking, wanted);
  switch (thinking.dialect) {
    case "llama":
      // Both words for off, whichever the model's is: b11149 and later read
      // `reasoning_effort: "none"` as `enable_thinking = false`, and the
      // template kwarg also reaches a build that predates the word — and a
      // template that validates its efforts (Qwen4's names "off") refuses
      // anything it does not, so the model's own word goes first.
      if (level === "None") {
        return {
          reasoning_effort: thinking.wire.None ?? "none",
          chat_template_kwargs: { enable_thinking: false },
        };
      }
      if (thinking.toggle) return { chat_template_kwargs: { enable_thinking: true } };
      return thinking.wire[level] ? { reasoning_effort: thinking.wire[level] } : {};
    case "openai":
      return thinking.wire[level] ? { reasoning_effort: thinking.wire[level] } : {};
    case "openrouter":
      return thinking.wire[level] ? { reasoning: { effort: thinking.wire[level] } } : {};
  }
}
