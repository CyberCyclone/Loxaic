/** Every effort word a backend or template is known to use, cheapest first. */
const KNOWN_EFFORTS = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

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

/** How far from a `not in` its two sides are looked for. Real ones are a few
 * dozen characters; without a limit, a tag of nothing but `not in [` is quadratic. */
const OPERAND_CHARS = 200;

const isEffortWord = (word: string): boolean => (KNOWN_EFFORTS as readonly string[]).includes(word);
const isOffWord = (word: string): boolean => word === "none" || word === "off";

/** A `not in`: where it is, what is on its left, and the effort words on its
 * right, null when they cannot be read. */
interface NotIn {
  at: number;
  side: "effort" | "other" | "unknown";
  words: string[] | null;
}

/** One tag, and copies of it blanked to the same length, so a place in one is
 * the same place in all. */
interface Tag {
  body: string;
  /** Literals blanked, their quotes kept. */
  code: string;
  /** Filters blanked too. */
  bare: string;
  /** Round brackets blanked too. */
  flat: string;
  quoted: { word: string; at: number; end: number }[];
  /** Read once, when first asked for. */
  notIns?: NotIn[];
}

function readTag(body: string): Tag {
  const code = body.replace(LITERAL_RE, (m) => `'${" ".repeat(m.length - 2)}'`);
  const bare = code.replace(FILTER_RE, (m) => " ".repeat(m.length));
  return {
    body,
    code,
    bare,
    flat: bare.replace(/[()]/g, " "),
    // One of the two groups matched: the single- or the double-quoted one.
    quoted: [...body.matchAll(LITERAL_RE)].map((m) => ({ word: (m.at(1) ?? m.at(2) ?? "").trim().toLowerCase(), at: m.index, end: m.index + m[0].length })),
  };
}

/** The effort words of a list, tuple or dict (its keys) written out at `from`,
 * and where it ends; null when what is there is not one, or holds anything but
 * words. */
function literalList(tag: Tag, from: number, limit = tag.code.length): { words: string[]; end: number } | null {
  const text = tag.code.slice(from, from + limit);
  const open = text.search(/\S/);
  const close = { "[": "]", "(": ")", "{": "}" }[text.charAt(open)];
  if (close === undefined) return null;
  const length = text.indexOf(close, open);
  if (length === -1) return null;
  const items = text.slice(open + 1, length);
  if (close === "}" ? /[[({]/.test(items) : !/^[\s',]*$/.test(items)) return null;
  const inside = tag.quoted.filter((q) => q.at > from + open && q.end <= from + length);
  const listed = close === "}" ? inside.filter((q) => /^\s*:/.test(tag.code.slice(q.end, q.end + 20))) : inside;
  return { words: listed.map((q) => q.word).filter(isEffortWord), end: from + length + 1 };
}

/** What a test says about the effort. */
interface Test {
  /** The words it lets through: `effort not in ['low', 'high']`. */
  accepts: string[] | null;
  /** The words it names. */
  words: string[];
  /** It is true for some of those words: `effort == 'max' and tools`. */
  compares: boolean;
  /** It is true for exactly those words: `effort == 'max'`. */
  only: boolean;
}

/** An open `if`, `for` or `macro`, or the template itself. */
interface Block {
  kind: "template" | "if" | "for" | "macro";
  /** Numbers the `if` branch this is in, as they open: a variable numbered at or
   * after an open branch was set inside it. */
  branch: number;
  /** What is inside may be skipped. */
  conditional: boolean;
  /** The test of the branch being read; null in an `else`. */
  test: Test | null;
  /** The words the branches before it were for, or null once one was for
   * anything else. */
  before: string[] | null;
  /** The words its test names, counted once the branch turns out not to raise. */
  held: { word: string; named: boolean }[];
  /** What a `for` or `macro` hid or set, put back when it closes. */
  undo: [string, Variable | undefined][];
}

/** What a variable holds: a copy of the effort, or a list of these words. */
interface Variable {
  words: string[] | null;
  branch: number;
}

/**
 * Reads a template's tags in order for the efforts it accepts.
 *
 * Levels are only narrowed by what the template plainly does: it tests the
 * effort, or a variable the effort was copied into, against words this can
 * read, and raises or resets the effort when none matches. Anything less
 * certain is left to the older reading of the tags that name
 * `reasoning_effort`, because a wrong guess hides a level that works, or offers
 * one that fails every request.
 */
class EffortReader {
  private accepted: Set<string> | null = null;
  private refused = new Set<string>();
  /** Words in tags that name `reasoning_effort`, and in tags that read a copy. */
  private named = new Set<string>();
  private copied = new Set<string>();
  private validates = false;

  private variables = new Map<string, Variable>();
  private blocks: [Block, ...Block[]] = [{ kind: "template", branch: 0, conditional: false, test: null, before: [], held: [], undo: [] }];
  private lastBranch = 0;
  /** The open blocks that are a `for` or a `macro`. */
  private scopes: Block[] = [];

  read(body: string): void {
    const tag = readTag(body);
    const keyword = /^[-+]?\s*([a-z]+)\b/.exec(tag.flat)?.[1];
    const isTest = keyword === "if" || keyword === "elif";
    if (isTest || keyword === "else") this.openBranch(tag, keyword);
    else if (keyword === "for" || keyword === "macro") this.openScope(tag, keyword);
    else if (keyword?.startsWith("end")) this.close(keyword.slice(3));

    const raises = tag.code.includes("raise_exception");
    if (keyword === "set") {
      if (this.assign(tag)) this.rejected(tag, false);
    } else if (raises && !isTest && this.rejected(tag, true)) {
      return;
    }

    const named = body.includes("reasoning_effort");
    // Looked up name by name, not once per known variable: a template of
    // nothing but copies would make that quadratic.
    if (!named && !(tag.code.match(NAME_RE) ?? []).some((name) => this.isEffort(name))) return;
    const checks = this.notIns(tag);
    if (named && (raises || checks.some((c) => c.side !== "other" && !(c.words?.length && c.words.every(isOffWord))))) this.validates = true;
    // The words beside a copy's `not in` are the accepted ones or nothing.
    if (!named && checks.length > 0) return;
    const words = tag.quoted.filter((q) => isEffortWord(q.word)).map(({ word }) => ({ word, named }));
    if (isTest) this.top.held = words;
    else this.count(words);
  }

  finish(): string[] {
    for (const block of this.blocks) this.count(block.held);
    const words = new Set(this.accepted ? [...this.accepted, ...this.named, ...this.copied] : this.named);
    if (!this.accepted && !this.validates) for (const w of ["low", "medium", "high"]) words.add(w);
    for (const word of this.refused) words.delete(word);
    return [...words];
  }

  private get top(): Block {
    return this.blocks.at(-1) ?? this.blocks[0];
  }

  private isEffort(name: string): boolean {
    return name === "reasoning_effort" || this.variables.get(name)?.words === null;
  }

  private count(words: Block["held"]): void {
    for (const { word, named } of words) (named ? this.named : this.copied).add(word);
  }

  private openBranch(tag: Tag, keyword: string): void {
    const test = keyword === "else" ? null : this.readTest(tag, 0, tag.flat.length);
    if (keyword === "if") {
      this.blocks.push({ kind: "if", branch: ++this.lastBranch, conditional: true, test, before: [], held: [], undo: [] });
      return;
    }
    const block = this.top;
    // The `else` of a `for`.
    if (block.kind !== "if") return;
    this.count(block.held);
    if (block.before) {
      if (block.test?.only) block.before.push(...block.test.words);
      else block.before = null;
    }
    Object.assign(block, { branch: ++this.lastBranch, test, held: [] });
  }

  /** A `for` or a `macro`: its variables hide those outside, and what is set
   * inside does not reach out. */
  private openScope(tag: Tag, kind: "for" | "macro"): void {
    const { branch, conditional } = this.top;
    const block: Block = { kind, branch, conditional: conditional || kind === "macro", test: null, before: [], held: [], undo: [] };
    this.blocks.push(block);
    this.scopes.push(block);
    const end = kind === "for" ? tag.flat.search(/\bin\b/) : tag.flat.length;
    // Past the keyword, and a macro's own name; a default is not a parameter.
    const names = (tag.flat.slice(0, Math.max(0, end)).replace(/=\s*[\w.]+/g, "").match(NAME_RE) ?? []).slice(kind === "for" ? 1 : 2);
    for (const name of names) this.bind(name, undefined);
  }

  private close(kind: string): void {
    const block = this.top;
    if (block.kind !== kind || this.blocks.length === 1) return;
    this.count(block.held);
    this.blocks.pop();
    if (kind !== "if") this.scopes.pop();
    for (const [name, value] of block.undo.reverse()) {
      if (value) this.variables.set(name, value);
      else this.variables.delete(name);
    }
  }

  private bind(name: string, value: Variable | undefined): void {
    const before = this.variables.get(name);
    if (!before && !value) return;
    this.scopes.at(-1)?.undo.push([name, before]);
    if (value) this.variables.set(name, value);
    else this.variables.delete(name);
  }

  /**
   * What an expression's value is: the effort itself, something else, or not
   * known. It is the effort when every arm of it is a plain name or literal and
   * one of them is the effort; a flag, a string or an object worked out from it
   * (`reasoning_effort != 'none'`) is not.
   */
  private sideOf(flat: string): { side: "effort" | "other" | "unknown"; values: string[] } {
    // `a if test else b`: the pieces that follow an `if` are tests, not values.
    const pieces = flat.split(/\b(if|else)\b/);
    const values = pieces
      .filter((_, i) => i % 2 === 0 && pieces[i - 1] !== "if")
      .flatMap((arm) => arm.split(/\bor\b/))
      .map((v) => v.trim());
    if (!values.every((v) => /^(?:'\s*'|[A-Za-z_][\w.]*)$/.test(v))) return { side: "unknown", values };
    if (values.some((v) => this.isEffort(v))) return { side: "effort", values };
    return { side: values.some((v) => v.includes("reasoning_effort")) ? "unknown" : "other", values };
  }

  /** Reads a `set`. True when it gives the effort one of its words, which
   * after a test means the template replaces what it does not accept. */
  private assign(tag: Tag): boolean {
    const eq = tag.flat.indexOf("=");
    const head = eq === -1 ? tag.flat : tag.flat.slice(0, eq);
    // An attribute (`set ns.x = …`) is no variable of ours.
    if (head.includes(".")) return false;
    // The first is `set` itself.
    const targets = (head.match(NAME_RE) ?? []).slice(1);
    const name = targets.at(0);
    if (name === undefined) return false;
    const { branch } = this.top;
    const before = this.variables.get(name);
    // Set in a branch `before` was not made in, which may not be the one taken
    // (`{% else %}{% set effort = fallback %}`): it may still hold what it did.
    const maybe = before !== undefined && before.branch < branch;
    const drop = () => { if (!maybe || before.words) this.bind(name, undefined); };
    if (eq === -1 || targets.length > 1) {
      drop();
      for (const other of targets.slice(1)) this.bind(other, undefined);
      return false;
    }

    const list = literalList(tag, eq + 1);
    if (list && /^\s*[-+]?$/.test(tag.code.slice(list.end))) {
      if (!maybe) this.bind(name, { words: list.words, branch });
      else if (before.words) this.bind(name, { words: [...new Set([...before.words, ...list.words])], branch: before.branch });
      return false;
    }

    const value = tag.flat.slice(eq + 1).replace(/[-+]$/, "");
    const { side, values } = this.sideOf(value);
    if (side === "effort") {
      if (name !== "reasoning_effort") this.bind(name, { words: null, branch });
      // `set effort = 'low' if effort not in ['low', 'high'] else effort`
      if (this.notIns(tag).length > 0) this.judge(this.readTest(tag, 0, tag.flat.length), false, true);
      return false;
    }
    if (!this.isEffort(name)) {
      drop();
      return false;
    }
    if (values.every((v) => v.startsWith("'") || v.toLowerCase() === "none") && tag.quoted.every((q) => q.word === "" || isEffortWord(q.word))) return true;
    // Worked out from itself, it is taken to be the effort still.
    if (!(value.match(NAME_RE) ?? []).some((n) => this.isEffort(n))) drop();
    return false;
  }

  /**
   * The template raises here, or resets the effort: what does the test that led
   * to it say? True when it is only certain words that are refused, which says
   * nothing about the others.
   */
  private rejected(tag: Tag, raises: boolean): boolean {
    const block = this.top;
    const inline = raises ? /\bif\b/.exec(tag.flat) : null;
    if (inline) {
      const other = tag.flat.slice(inline.index).search(/\belse\b/);
      const end = other === -1 ? tag.flat.length : inline.index + other;
      const test = this.readTest(tag, inline.index, end);
      // `effort if effort in ['low', 'high'] else raise_exception(…)`
      if (tag.code.indexOf("raise_exception") > end) {
        if (test.only) this.accept(test.words);
        return false;
      }
      return this.judge(test, raises, block.conditional);
    }
    if (block.kind !== "if") return false;
    if (block.test) {
      // What a reset puts in place of the others is taken too: `if effort not in
      // ['none']` and then `set effort = 'high'` is off or high.
      const reset = raises ? [] : tag.quoted.map((q) => q.word).filter(isEffortWord);
      const test = block.test.accepts ? { ...block.test, accepts: [...block.test.accepts, ...reset] } : block.test;
      const refuses = this.judge(test, raises, block.before === null || (this.blocks.at(-2)?.conditional ?? false));
      if (refuses) block.held = [];
      return refuses;
    }
    // The `else` after a branch for each word it takes.
    if (raises && block.before?.length) this.accept(block.before);
    return false;
  }

  private judge(test: Test, raises: boolean, conditional: boolean): boolean {
    if (test.accepts) {
      // A list with no effort word in it only counts when the others fail.
      if (raises || test.accepts.length > 0) this.accept(test.accepts);
      return false;
    }
    if (!raises || !test.compares) return false;
    // Refused now and then, it is still a level the model takes.
    if (test.only && !conditional) for (const word of test.words) this.refused.add(word);
    return true;
  }

  private accept(words: string[]): void {
    // `not in ['none', 'off']` is how a template asks whether to think at all.
    if (words.length > 0 && words.every(isOffWord)) return;
    this.accepted = new Set([...(this.accepted ?? []), ...words]);
  }

  private readTest(tag: Tag, from: number, to: number): Test {
    const text = tag.flat.slice(from, to).replace(/^[-+]?\s*(?:el)?if\b/, "").replace(/[-+]$/, "");
    const lists = this.notIns(tag).flatMap((c) => (c.at >= from && c.at < to && c.side === "effort" && c.words ? [c.words] : []));
    return {
      accepts: lists.length > 0 ? lists.flat() : null,
      // Not a filter's: `(effort | default('medium')) == 'max'` is about max.
      words: tag.quoted.filter((q) => q.at >= from && q.at < to && tag.flat[q.at] === "'" && isEffortWord(q.word)).map((q) => q.word),
      compares: [...text.matchAll(/(\bnot\s+)?(?<![\w.])([A-Za-z_]\w*)\s*(?:==|\bin\b)/g)].some((m) => m.at(1) === undefined && this.isEffort(m[2])),
      only: text.split(/\bor\b/).every((part) => {
        const name = /^\s*([A-Za-z_]\w*)\s*(?:==|\bin\b)[\s'[\],]*$/.exec(part)?.[1];
        return name !== undefined && this.isEffort(name);
      }),
    };
  }

  private notIns(tag: Tag): NotIn[] {
    tag.notIns ??= [...tag.flat.matchAll(/\bnot\s+in\b/g)].map((m) => ({ at: m.index, side: this.leftOf(tag, m.index), words: this.listAt(tag, m.index + m[0].length) }));
    return tag.notIns;
  }

  private leftOf(tag: Tag, at: number): "effort" | "other" | "unknown" {
    const start = Math.max(0, at - OPERAND_CHARS);
    const before = tag.bare.slice(start, at).trimEnd();
    if (!before.endsWith(")")) return this.sideOf(/(?:[\w.]+|'\s*')$/.exec(before)?.[0] ?? "?").side;
    let depth = 0;
    let open = before.length - 1;
    for (; open >= 0; open--) {
      if (before[open] === ")") depth++;
      else if (before[open] === "(" && --depth === 0) break;
    }
    // Not found, or a call's brackets.
    if (open < 0 || /\w/.test(before.charAt(open - 1))) return "unknown";
    return this.sideOf(tag.flat.slice(start + open + 1, start + before.length - 1)).side;
  }

  private listAt(tag: Tag, at: number): string[] | null {
    const list = literalList(tag, at, OPERAND_CHARS);
    // `['low'] + more` is not the whole of it.
    if (list) return /^\s*\+\s*[^\s]/.test(tag.code.slice(list.end, list.end + OPERAND_CHARS)) ? null : list.words;
    const name = /^\s*([A-Za-z_][\w.]*)\s*(?![\w.([])/.exec(tag.code.slice(at, at + OPERAND_CHARS))?.[1];
    return name === undefined ? null : (this.variables.get(name)?.words ?? null);
  }
}

/**
 * The effort words a chat template takes, for one that reads
 * `reasoning_effort`. A template that only reads it (gpt-oss renders
 * "Reasoning: {{ reasoning_effort }}") takes low, medium and high; one that
 * checks it takes the words it checks for, wherever the effort was copied.
 */
export function effortWords(template: string): string[] {
  const reader = new EffortReader();
  for (const body of tagBodies(template)) reader.read(body);
  return reader.finish();
}
