import { describe, expect, it } from "vitest";
import { effectiveThinkingLevel, type ModelThinking } from "@loxaic/types";
import { openAiThinking, openRouterThinking, thinkingFields, thinkingFromTemplate } from "../thinking.ts";

/** The thinking block of Qwen3.8's chat template (Flash-Next and the 27B share
 * it), as shipped in unsloth's GGUFs. It validates the effort and raises on
 * any other word — "none" included — so only the words it names may be sent. */
const QWEN38 = `
{%- set reasoning_instructions = '' %}
{%- if enable_thinking is undefined or enable_thinking is true %}
    {%- set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}
    {%- if resolved_reasoning_effort == 'high' %}
        {%- set resolved_reasoning_effort = 'xhigh' %}
    {%- endif %}
    {%- if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}
        {{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported types are xhigh (default), medium, and low.') }}
    {%- endif %}
    {%- if resolved_reasoning_effort == 'xhigh' %}
        {%- set reasoning_instructions = 'Reasoning effort is set to xhigh. Please think carefully through the task.' %}
    {%- elif resolved_reasoning_effort == 'low' %}
        {%- set reasoning_instructions = 'Reasoning effort is set to low. Keep your thinking brief.' %}
    {%- endif %}
{%- endif %}
{%- if add_generation_prompt %}
    {{- '<|im_start|>assistant\\n' }}
    {%- if enable_thinking is defined and enable_thinking is false %}
        {{- '<think>\\n\\n</think>\\n\\n' }}
    {%- else %}
        {{- '<think>\\n' }}
    {%- endif %}
{%- endif %}`;

/** Qwen3.5 / 3.6: thinking can only be switched off. */
const QWEN36 = `
{%- if add_generation_prompt %}
    {{- '<|im_start|>assistant\\n' }}
    {%- if enable_thinking is defined and enable_thinking is false %}
        {{- '<think>\\n\\n</think>\\n\\n' }}
    {%- endif %}
{%- endif %}`;

/** gpt-oss reads the effort into the prompt without checking it. */
const GPT_OSS = `
{%- if not reasoning_effort is defined %}
    {%- set reasoning_effort = "medium" %}
{%- endif %}
{{- "Reasoning: " + reasoning_effort + "\\n\\n" }}`;

/** Qwen4 (35B A3B and its GGUFs): the effort is validated against exactly
 * four words — 'xhigh', 'high', 'low' and 'off' — and anything else raises.
 * There is no medium step, and off is a word of the effort itself. */
const QWEN4 = `
{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
    {{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported efforts are xhigh, high, low and off.') -}}
{%- endif -%}
{%- if enable_thinking is not none and not enable_thinking -%}
    {%- set reasoning_effort = 'off' -%}
{%- endif -%}
{{- 'Reasoning effort is set to ' ~ (reasoning_effort | default('high')) ~ '.' -}}`;

/** Mistral's NemoChonk Nano: the effort is copied into `effort`, and only that
 * copy is checked. There is no off and no medium. */
const NEMOCHONK = `
{%- set effort = reasoning_effort | default('high', true) -%}
{%- if effort not in ['low', 'high', 'max'] -%}
    {{- raise_exception('reasoning_effort must be low, high or max') -}}
{%- endif -%}
{%- set settings = {'reasoning_effort': effort} -%}
{{- '[MODEL_SETTINGS]' + (settings | tojson) + '[/MODEL_SETTINGS]' -}}`;

const PLAIN = `{%- for message in messages %}{{ '<|im_start|>' + message.role + '\\n' + message.content }}{%- endfor %}`;

describe("thinkingFromTemplate", () => {
  it("offers exactly the efforts a validating template names, and None through enable_thinking", () => {
    expect(thinkingFromTemplate(QWEN38)).toEqual({
      levels: ["None", "Low", "Medium", "High", "Xhigh"],
      toggle: false,
      takesToggle: true,
      dialect: "llama",
      // "high" rather than "xhigh" for High: the template maps one to the
      // other, and the error message's own words ("Supported types are…") are
      // not efforts. `xhigh` is offered as its own level, not folded into
      // High: the old parse sent High's "high" where the top was asked.
      // High and Xhigh render the same here (the template rewrites 'high' to
      // 'xhigh'): the parse cannot see an alias, so both stay offered.
      wire: { None: "none", Low: "low", Medium: "medium", High: "high", Xhigh: "xhigh" },
      labels: { Low: "low", Medium: "medium", High: "high", Xhigh: "xhigh" },
    });
  });

  it("offers a Qwen4 template's four words at their own levels, verbatim", () => {
    // The bug this exists for: the old parse folded 'xhigh' into High and
    // dropped what no slot held, leaving Qwen4 with Off/Low/High and sending
    // "high" for its top effort. Every word goes out as the template wrote it.
    expect(thinkingFromTemplate(QWEN4)).toEqual({
      levels: ["None", "Low", "High", "Xhigh"],
      toggle: false,
      // It reads `enable_thinking` beside the efforts, so off can also be
      // told through the kwarg (a build that predates the word "off").
      takesToggle: true,
      dialect: "llama",
      wire: { None: "off", Low: "low", High: "high", Xhigh: "xhigh" },
      // None shows as "Off" whatever its wire word: the ladder's own name is
      // the label, not a second word for the same thing.
      labels: { Low: "low", High: "high", Xhigh: "xhigh" },
    });
  });

  it("reads the efforts checked on a variable the effort was copied into", () => {
    // Only the default ('high') was found before: the list is in a tag that
    // never says `reasoning_effort`.
    expect(thinkingFromTemplate(NEMOCHONK)).toEqual({
      levels: ["Low", "High", "Max"],
      toggle: false,
      dialect: "llama",
      wire: { Low: "low", High: "high", Max: "max" },
      labels: { Low: "low", High: "high", Max: "max" },
    });
  });

  it("follows each way a template copies the effort, and a copy of a copy", () => {
    const check = "{%- if e not in ('low', 'max') %}{{ raise_exception('no') }}{%- endif %}";
    for (const copy of [
      "{% set e = reasoning_effort %}",
      "{%- set e = reasoning_effort -%}",
      "{% set e = (reasoning_effort or 'low') %}",
      "{% set e = reasoning_effort|lower %}",
      "{% set e = reasoning_effort if reasoning_effort is defined else 'low' %}",
      "{% set e = 'low' if reasoning_effort is undefined else reasoning_effort %}",
      "{% set first = reasoning_effort %}{% set e = first | default('low') %}",
    ]) {
      expect({ copy, levels: thinkingFromTemplate(copy + check)?.levels }).toEqual({ copy, levels: ["Low", "Max"] });
    }
  });

  it("does not take words from a variable that is not the effort itself", () => {
    // Read but not checked, so low/medium/high; 'max' and 'minimal' belong to
    // something built from the effort, or to another thing of the same name.
    for (const other of [
      "{% set s = {'reasoning_effort': reasoning_effort} %}{% if s.style == 'max' %}{% endif %}",
      "{% set s = 'Effort: ' ~ reasoning_effort %}{% if s == 'max' %}{% endif %}",
      "{% set s = reasoning_effort == 'low' %}{% if s and size == 'max' %}{% endif %}",
      "{% set effort = reasoning_effort %}{% if message.effort == 'max' %}{% endif %}",
      "{% set effort = reasoning_effort %}{{ 'effort' if size == 'minimal' }}",
    ]) {
      expect({ other, levels: thinkingFromTemplate(other)?.levels }).toEqual({ other, levels: ["Low", "Medium", "High"] });
    }
  });

  it("does not take a value worked out from the effort for the effort", () => {
    // A flag beside another `not in`, and a string beside another word.
    for (const value of [
      "reasoning_effort | default('high') != 'none'",
      "(reasoning_effort or 'high') != 'none'",
      "not reasoning_effort",
      "reasoning_effort | upper ~ ' effort'",
      "'Effort: ' ~ ('low' if quiet else reasoning_effort)",
    ]) {
      const template = `{% set x = ${value} %}{% if x and role not in ['tool'] and size == 'max' %}{% endif %}{{ reasoning_effort }}`;
      const levels = thinkingFromTemplate(template)?.levels.filter((l) => l !== "None");
      expect({ value, levels }).toEqual({ value, levels: ["Low", "Medium", "High"] });
    }
  });

  it("reads a `not in` as a check of the effort only when the effort is what it tests", () => {
    for (const effort of ["reasoning_effort", "effort"]) {
      const copy = "{% set effort = reasoning_effort %}";
      const other = `${copy}{% if ${effort} and message.role not in ['tool'] %}{{ ${effort} }}{% endif %}`;
      expect(thinkingFromTemplate(other)?.levels).toEqual(["Low", "Medium", "High"]);
      const own = `${copy}{% if tools and (${effort} | default('low')) not in ['low', 'max'] %}{{ raise_exception('no') }}{% endif %}`;
      expect(thinkingFromTemplate(own)?.levels).toEqual(["Low", "Max"]);
    }
  });

  it("sees the effort through a fallback written inside the check", () => {
    // Medium is what a chat asks for by default: offered here, it would fail.
    for (const effort of [
      "(reasoning_effort or 'high')",
      "(reasoning_effort if reasoning_effort is defined else 'high')",
      "('high' if reasoning_effort is undefined else reasoning_effort) | lower",
    ]) {
      const template = `{% if ${effort} not in ['low', 'high'] %}{{ raise_exception('no') }}{% endif %}`;
      expect({ effort, levels: thinkingFromTemplate(template)?.levels }).toEqual({ effort, levels: ["Low", "High"] });
    }
  });

  it("reads the accepted words from a list or dict the check names", () => {
    const raise = "{{ raise_exception('no') }}{% endif %}";
    for (const list of ["['low', 'high', 'max']", "('low', 'high', 'max')", "{'low': 1, 'high': 2, 'max': 'medium'}"]) {
      for (const effort of ["reasoning_effort", "reasoning_effort | default('high')"]) {
        const template = `{% set v = ${list} %}{% set e = ${effort} %}{% if e not in v %}${raise}`;
        expect({ template, levels: thinkingFromTemplate(template)?.levels }).toEqual({ template, levels: ["Low", "High", "Max"] });
      }
    }
    // One it cannot read settles nothing.
    for (const list of ["config.efforts", "['low'] + more", "['low', other]"]) {
      const template = `{% set v = ${list} %}{% set e = reasoning_effort | default('high') %}{% if e not in v %}${raise}`;
      expect({ template, levels: thinkingFromTemplate(template)?.levels }).toEqual({ template, levels: ["Low", "Medium", "High"] });
    }
  });

  it("keeps the other levels when a word is refused only now and then", () => {
    for (const effort of ["reasoning_effort", "e"]) {
      for (const refusal of [
        `{% if ${effort} == 'max' and tools %}{{ raise_exception('no ' ~ ${effort}) }}{% endif %}`,
        `{% if ${effort} == 'none' and tools %}{{ raise_exception('no ' ~ ${effort}) }}{% endif %}`,
        `{{ raise_exception('no') if ${effort} == 'max' else '' }}`,
      ]) {
        const template = `{% set e = reasoning_effort %}${refusal}{{ ${effort} }}`;
        expect({ refusal, levels: thinkingFromTemplate(template)?.levels }).toEqual({ refusal, levels: ["Low", "Medium", "High"] });
      }
    }
  });

  it("keeps an accepted word that is refused only inside another condition", () => {
    const list = "{% if reasoning_effort not in ['low', 'medium', 'high'] %}{{ raise_exception('x') }}{% endif %}";
    const refusal = "{% if reasoning_effort == 'low' %}{{ raise_exception('x') }}{% endif %}";
    expect(thinkingFromTemplate(`${list}{% if tools %}${refusal}{% endif %}`)?.levels).toEqual(["Low", "Medium", "High"]);
    expect(thinkingFromTemplate(`${list}{% if tools %}a{% elif reasoning_effort == 'low' %}{{ raise_exception('x') }}{% endif %}`)?.levels).toEqual(["Low", "Medium", "High"]);
    // On its own it is refused every time.
    expect(thinkingFromTemplate(list + refusal)?.levels).toEqual(["Medium", "High"]);
  });

  it("does not read the words for not thinking as the only ones accepted", () => {
    for (const value of ["reasoning_effort", "reasoning_effort | default('medium')"]) {
      const template = `{% set e = ${value} %}{% if e not in ['none', 'off'] %}Reasoning: {{ e }}{% endif %}`;
      expect({ value, levels: thinkingFromTemplate(template)?.levels }).toEqual({ value, levels: ["Low", "Medium", "High"] });
    }
  });

  it("narrows on a check that resets the effort, as on one that raises", () => {
    expect(thinkingFromTemplate("{% set e = reasoning_effort %}{% if e not in ['low', 'max'] %}{% set e = 'low' %}{% endif %}")?.levels).toEqual(["Low", "Max"]);
    // What it resets to is taken too: this one is off, or high.
    for (const effort of ["reasoning_effort", "e"]) {
      const template = `{% set e = reasoning_effort %}{% if ${effort} not in ['none'] %}{% set ${effort} = 'high' %}{% endif %}`;
      expect(thinkingFromTemplate(template)?.levels).toEqual(["None", "High"]);
    }
    // One that does neither says nothing about what is accepted.
    expect(thinkingFromTemplate("{% set e = reasoning_effort %}{% if e not in ['low', 'max'] %}Think hard.{% endif %}")?.levels).toEqual(["Low", "Medium", "High"]);
  });

  it("forgets a copy once its name is used for something else", () => {
    const copy = "{% set e = reasoning_effort %}{{ e }}";
    for (const reuse of [
      "{% set e = message.level %}{% if e == 'max' %}{% endif %}",
      "{% set e = 'greeting' %}{% if e == 'max' %}{% endif %}",
      "{% if tools %}{% set e = 'low' %}{% endif %}{% set e = message.level %}{% if e == 'max' %}{% endif %}",
      "{% for e in entries %}{% if e not in seen or e == 'max' %}{% endif %}{% endfor %}",
      "{% for key, e in entries %}{% if e == 'max' %}{% endif %}{% endfor %}",
      "{% macro f(e) %}{% if e not in seen %}{{ e }}{% endif %}{% endmacro %}",
      "{% macro f(x, e='max') %}{% if e not in ['max'] %}{{ raise_exception('no') }}{% endif %}{% endmacro %}",
      "{% set e %}x{% endset %}{% if e not in ['max'] %}{{ raise_exception('no') }}{% endif %}",
    ]) {
      expect({ reuse, levels: thinkingFromTemplate(copy + reuse)?.levels }).toEqual({ reuse, levels: ["Low", "Medium", "High"] });
    }
  });

  it("keeps a copy that is still the effort afterwards", () => {
    const check = "{% if e not in ['low', 'max'] %}{{ raise_exception('no') }}{% endif %}";
    for (const kept of [
      "{% set e = reasoning_effort %}{% if quiet %}{% set e = 'low' %}{% endif %}",
      "{% set e = reasoning_effort %}{% set e = e | lower %}",
      // Only one of the two branches runs.
      "{% if reasoning_effort %}{% set e = reasoning_effort %}{% else %}{% set e = fallback %}{% endif %}",
      // A loop's variable is gone when the loop ends.
      "{% set e = reasoning_effort %}{% for e in entries %}{{ e }}{% endfor %}",
      "{% set e = reasoning_effort %}{% macro f(e) %}{{ e }}{% endmacro %}",
      // Nor does what is set inside one reach out.
      "{% set e = reasoning_effort %}{% for m in entries %}{% set e = m.x %}{% endfor %}",
    ]) {
      expect({ kept, levels: thinkingFromTemplate(kept + check)?.levels }).toEqual({ kept, levels: ["Low", "Max"] });
    }
  });

  it("does not offer a word the template tests for only to refuse", () => {
    for (const effort of ["reasoning_effort", "effort"]) {
      for (const refusal of [
        `{% if ${effort} == 'max' %}{{ raise_exception('max is not supported') }}{% endif %}`,
        `{% if ${effort} in ['minimal', 'max'] %}{{ raise_exception('not supported') }}{% endif %}`,
        `{% if (${effort} | default('medium')) == 'max' %}{{ raise_exception('no') }}{% endif %}`,
        `{{ raise_exception('no') if ${effort} == 'max' }}`,
      ]) {
        const template = `{% set effort = reasoning_effort %}${refusal}{{ ${effort} }}`;
        expect({ refusal, levels: thinkingFromTemplate(template)?.levels }).toEqual({ refusal, levels: ["Low", "Medium", "High"] });
      }
    }
    // Accepted by the words before the `else`, which is where it raises.
    const accepts = "{% set e = reasoning_effort %}{% if e == 'low' %}a{% elif e == 'max' %}b{% else %}{{ raise_exception('bad ' ~ e) }}{% endif %}";
    expect(thinkingFromTemplate(accepts)?.levels).toEqual(["Low", "Max"]);
  });

  it("offers minimal and max at their own levels, not folded into low and high", () => {
    const spread = `{%- if reasoning_effort not in ('minimal', 'low', 'medium', 'high', 'max') %}{{ raise_exception('no') }}{%- endif %}`;
    expect(thinkingFromTemplate(spread)?.levels).toEqual(["Minimal", "Low", "Medium", "High", "Max"]);
    expect(thinkingFromTemplate(spread)?.wire).toEqual({ Minimal: "minimal", Low: "low", Medium: "medium", High: "high", Max: "max" });
  });

  it("makes a template that can only switch thinking off a toggle", () => {
    expect(thinkingFromTemplate(QWEN36)).toEqual({
      levels: ["None", "Medium"],
      toggle: true,
      dialect: "llama",
      wire: {},
      labels: {},
    });
  });

  it("gives a template that reads the effort unchecked low, medium and high, and no None", () => {
    expect(thinkingFromTemplate(GPT_OSS)).toEqual({
      levels: ["Low", "Medium", "High"],
      toggle: false,
      dialect: "llama",
      wire: { Low: "low", Medium: "medium", High: "high" },
      labels: { Low: "low", Medium: "medium", High: "high" },
    });
  });

  it("finds nothing in a template that takes neither, or no template", () => {
    expect(thinkingFromTemplate(PLAIN)).toBeNull();
    expect(thinkingFromTemplate(null)).toBeNull();
    expect(thinkingFromTemplate("")).toBeNull();
  });

  it("drops a validating template whose words it does not know", () => {
    const odd = `{%- if reasoning_effort not in ('fast', 'slow') %}{{ raise_exception('no') }}{%- endif %}`;
    expect(thinkingFromTemplate(odd)).toBeNull();
  });

  it("stays linear on openers that never close", () => {
    // The shape that made the old regex scan to the end of the input once per
    // opener: 2.3 s for 128 KB, and quadratic. Both kinds, up to the cap.
    for (const opener of ["{%-", "{{"]) {
      const hostile = `{% if reasoning_effort == 'low' %}${opener.repeat(Math.floor((1024 * 1024 - 64) / opener.length))}`;
      const started = Date.now();
      expect(thinkingFromTemplate(hostile)?.levels).toContain("Low");
      expect(Date.now() - started).toBeLessThan(500);
    }
  });

  it("stays linear on a template of nothing but copies of the effort", () => {
    let hostile = "";
    for (let i = 0; hostile.length < 1024 * 1024 - 64; i++) hostile += `{%set a${String(i)}=reasoning_effort%}`;
    const started = Date.now();
    expect(thinkingFromTemplate(hostile)?.levels).toEqual(["Low", "Medium", "High"]);
    // Quadratic, this was over five seconds.
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("stays linear on a tag of nothing but `not in`", () => {
    for (const part of ["a not in [", "a) not in ", "(a not in "]) {
      const hostile = `{% if reasoning_effort ${part.repeat(Math.floor((1024 * 1024 - 64) / part.length))}%}`;
      const started = Date.now();
      thinkingFromTemplate(hostile);
      // Quadratic, this is minutes.
      expect(Date.now() - started).toBeLessThan(3000);
    }
  });

  it("reads nothing from a template past the cap", () => {
    expect(thinkingFromTemplate(QWEN38 + " ".repeat(1024 * 1024))).toBeNull();
  });
});

describe("openAiThinking", () => {
  it("knows which OpenAI models take which efforts", () => {
    expect(openAiThinking("gpt-5")?.levels).toEqual(["Low", "Medium", "High"]);
    expect(openAiThinking("gpt-5-mini")?.levels).toEqual(["Low", "Medium", "High"]);
    expect(openAiThinking("gpt-5-codex")?.levels).toEqual(["Low", "Medium", "High"]);
    // "none" only from 5.1: older models answer it with a 400.
    expect(openAiThinking("gpt-5.1")?.levels).toEqual(["None", "Low", "Medium", "High"]);
    expect(openAiThinking("gpt-5.2-2025-12-11")?.levels).toEqual(["None", "Low", "Medium", "High"]);
    expect(openAiThinking("gpt-6")?.levels).toEqual(["None", "Low", "Medium", "High"]);
    expect(openAiThinking("gpt-5-pro")?.levels).toEqual(["High"]);
    expect(openAiThinking("o3")?.levels).toEqual(["Low", "Medium", "High"]);
    expect(openAiThinking("o4-mini")?.levels).toEqual(["Low", "Medium", "High"]);
    expect(openAiThinking("openai/o3-mini")?.dialect).toBe("openai");
  });

  it("gives chat and non-reasoning models nothing", () => {
    for (const id of ["gpt-5-chat-latest", "gpt-4o", "gpt-4.1", "o1-mini", "o1-preview", "text-embedding-3-large", "dall-e-3"]) {
      expect({ id, thinking: openAiThinking(id) }).toEqual({ id, thinking: null });
    }
  });
});

describe("openRouterThinking", () => {
  it("follows the listing's supported_parameters, never offering None", () => {
    expect(openRouterThinking(["tools", "reasoning", "include_reasoning"])).toEqual({
      levels: ["Low", "Medium", "High"],
      toggle: false,
      dialect: "openrouter",
      wire: { Low: "low", Medium: "medium", High: "high" },
      labels: { Low: "low", Medium: "medium", High: "high" },
    });
    expect(openRouterThinking(["tools", "temperature"])).toBeNull();
    expect(openRouterThinking(undefined)).toBeNull();
    expect(openRouterThinking("reasoning")).toBeNull();
  });
});

describe("thinkingFields", () => {
  const qwen38 = thinkingFromTemplate(QWEN38);
  const qwen36 = thinkingFromTemplate(QWEN36);
  const gptOss = thinkingFromTemplate(GPT_OSS);

  it("sends llama.cpp reasoning_effort, and its word for off", () => {
    expect(thinkingFields(qwen38, "High")).toEqual({ reasoning_effort: "high" });
    expect(thinkingFields(qwen38, "Medium")).toEqual({ reasoning_effort: "medium" });
    expect(thinkingFields(qwen38, "Low")).toEqual({ reasoning_effort: "low" });
    // Both words: b11149+ converts the effort, an older build reads the kwarg.
    expect(thinkingFields(qwen38, "None")).toEqual({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
  });

  it("switches a toggle model on or off, whatever level was asked for", () => {
    expect(thinkingFields(qwen36, "None")).toEqual({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
    for (const level of ["Low", "Medium", "High"] as const) {
      expect(thinkingFields(qwen36, level)).toEqual({ chat_template_kwargs: { enable_thinking: true } });
    }
  });

  it("never sends a level the model does not take", () => {
    // gpt-oss cannot be switched off: None is clamped up to Low, not sent.
    expect(thinkingFields(gptOss, "None")).toEqual({ reasoning_effort: "low" });
    // gpt-5-pro takes high only.
    expect(thinkingFields(openAiThinking("gpt-5-pro"), "Low")).toEqual({ reasoning_effort: "high" });
    expect(thinkingFields(openAiThinking("gpt-5"), "None")).toEqual({ reasoning_effort: "low" });
  });

  it("sends a Qwen4's own words, and clamps Medium down to Low rather than up", () => {
    const qwen4 = thinkingFromTemplate(QWEN4);
    expect(thinkingFields(qwen4, "Xhigh")).toEqual({ reasoning_effort: "xhigh" });
    expect(thinkingFields(qwen4, "High")).toEqual({ reasoning_effort: "high" });
    expect(thinkingFields(qwen4, "Low")).toEqual({ reasoning_effort: "low" });
    // No medium step: the nearer of Low and High is Low — the cheaper of two
    // equally near, and never the template's default.
    expect(thinkingFields(qwen4, "Medium")).toEqual({ reasoning_effort: "low" });
    // Off: the template's own word, and the kwarg a build that predates it
    // reads (`enable_thinking = false` renders off however it is told).
    expect(thinkingFields(qwen4, "None")).toEqual({
      reasoning_effort: "off",
      chat_template_kwargs: { enable_thinking: false },
    });
    // A level above the top still lands on the top, in the template's word.
    expect(thinkingFields(qwen4, "Max")).toEqual({ reasoning_effort: "xhigh" });
  });

  it("uses each hosted vendor's own field", () => {
    expect(thinkingFields(openAiThinking("gpt-5.1"), "None")).toEqual({ reasoning_effort: "none" });
    expect(thinkingFields(openAiThinking("o3"), "High")).toEqual({ reasoning_effort: "high" });
    expect(thinkingFields(openRouterThinking(["reasoning"]), "Low")).toEqual({ reasoning: { effort: "low" } });
    expect(thinkingFields(openRouterThinking(["reasoning"]), "None")).toEqual({ reasoning: { effort: "low" } });
  });

  it("sends nothing for a model that takes no level", () => {
    expect(thinkingFields(null, "High")).toEqual({});
    expect(thinkingFields(undefined, "None")).toEqual({});
    expect(thinkingFields({ levels: [], toggle: false, dialect: "openai", wire: {} }, "High")).toEqual({});
  });
});

describe("effectiveThinkingLevel", () => {
  const some: ModelThinking = { levels: ["None", "Low", "High"], toggle: false, dialect: "llama", wire: {} };

  it("keeps an offered level and takes the cheaper of two equally near otherwise", () => {
    expect(effectiveThinkingLevel(some, "High")).toBe("High");
    expect(effectiveThinkingLevel(some, "Medium")).toBe("Low");
  });

  it("reads a toggle as off or on", () => {
    const toggle: ModelThinking = { levels: ["None", "Medium"], toggle: true, dialect: "llama", wire: {} };
    expect(effectiveThinkingLevel(toggle, "None")).toBe("None");
    expect(effectiveThinkingLevel(toggle, "High")).toBe("Medium");
  });

  it("never clamps a wanted level other than None down to None", () => {
    // Minimal sits equidistant from None and Low; the first-of-two rule would
    // otherwise pick None, quietly switching thinking off on a model that was
    // asked to think at all. None is only ever the clamp's answer when None
    // itself was asked for.
    expect(effectiveThinkingLevel(some, "Minimal")).toBe("Low");
    const spread: ModelThinking = { levels: ["None", "Low", "Medium", "High"], toggle: false, dialect: "openai", wire: {} };
    expect(effectiveThinkingLevel(spread, "Minimal")).toBe("Low");
    // A model with no step below None still answers None with None.
    expect(effectiveThinkingLevel(some, "None")).toBe("None");
  });
});
