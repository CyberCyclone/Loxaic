import { describe, expect, it } from "vitest";
import { checkAdminRequest } from "../admin-allowlist.ts";
import { checkCompleteParams, NodeRefusal } from "../complete.ts";

const base = {
  model: "unsloth/Qwen3-8B-GGUF:Q4_K_M",
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "Hi" },
  ],
};

function refusal(fn: () => unknown): NodeRefusal {
  try {
    fn();
  } catch (err) {
    if (err instanceof NodeRefusal) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("checkCompleteParams", () => {
  it("passes an ordinary request through", () => {
    const checked = checkCompleteParams({
      ...base,
      messages: [
        ...base.messages,
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", content: "ok", tool_call_id: "c1", name: "bash" },
        { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      ],
      tools: [{ type: "function", function: { name: "bash", description: "Run", parameters: { type: "object" } } }],
      toolChoice: "auto",
      reportProgress: true,
      thinking: { chat_template_kwargs: { enable_thinking: true } },
    });
    expect(checked.model).toBe(base.model);
    expect(checked.messages).toHaveLength(5);
    expect(checked.options).toMatchObject({ toolChoice: "auto", reportProgress: true, thinking: { chat_template_kwargs: { enable_thinking: true } } });
  });

  it("takes a tool choice naming a tool it was sent, and no other", () => {
    const tools = [{ type: "function", function: { name: "bash", description: "Run", parameters: { type: "object" } } }];
    expect(checkCompleteParams({ ...base, tools, toolChoice: { name: "bash", extra: 1 } }).options.toolChoice).toEqual({ name: "bash" });
    for (const toolChoice of [{ name: "rm" }, { name: 1 }, {}, "any", null]) refusal(() => checkCompleteParams({ ...base, tools, toolChoice }));
    refusal(() => checkCompleteParams({ ...base, toolChoice: { name: "bash" } }));
  });

  it("only runs this device's own models — never a provider reference, never \"default\"", () => {
    expect(refusal(() => checkCompleteParams({ ...base, model: "openrouter::gpt-4o" })).code).toBe("unavailable");
    expect(refusal(() => checkCompleteParams({ ...base, model: "default" })).code).toBe("unavailable");
  });

  it("refuses an image given by address, which llama.cpp would fetch from the device's network", () => {
    const err = refusal(() =>
      checkCompleteParams({
        ...base,
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://192.168.1.1/admin.png" } }] }],
      }),
    );
    expect(err.message).toMatch(/inline/);
  });

  it("refuses request fields other than the thinking ones", () => {
    expect(refusal(() => checkCompleteParams({ ...base, thinking: { id_slot: 0 } })).message).toMatch(/id_slot/);
    expect(refusal(() => checkCompleteParams({ ...base, thinking: { slot_save_path: "/tmp" } })).message).toMatch(/slot_save_path/);
  });

  it("takes a thinking budget, and refuses a malformed one", () => {
    const thinkingBudget = { tokens: 256, message: "Answering now." };
    expect(checkCompleteParams({ ...base, thinkingBudget: { ...thinkingBudget, extra: 1 } }).options.thinkingBudget).toEqual(thinkingBudget);
    expect(checkCompleteParams({ ...base, thinkingBudget: { tokens: 1 } }).options.thinkingBudget).toEqual({ tokens: 1 });
    for (const bad of [null, 5, {}, { tokens: 0 }, { tokens: 1.5 }, { tokens: "9" }, { tokens: 9, message: 1 }, { tokens: 9, message: "x".repeat(1_001) }]) {
      refusal(() => checkCompleteParams({ ...base, thinkingBudget: bad }));
    }
    // Whole numbers no llama.cpp reads as the number they are.
    expect(checkCompleteParams({ ...base, thinkingBudget: { tokens: 1_000_000 } }).options.thinkingBudget).toEqual({ tokens: 1_000_000 });
    for (const tokens of [1_000_001, 2 ** 40, 1e300]) refusal(() => checkCompleteParams({ ...base, thinkingBudget: { tokens } }));
    // Never inside `thinking`, where a device from before this refuses it.
    refusal(() => checkCompleteParams({ ...base, thinking: { thinking_budget_tokens: 256 } }));
  });

  it("sends a call as it is written only to a host that asked for that", () => {
    expect(checkCompleteParams({ ...base, reportToolArgs: true }).options.reportToolArgs).toBe(true);
    expect(checkCompleteParams({ ...base, reportToolArgs: "yes" }).options.reportToolArgs).toBe(false);
    // A host from before it says nothing, and would refuse the event.
    expect(checkCompleteParams(base).options).not.toHaveProperty("reportToolArgs");
  });

  it("drops fields it does not know rather than passing them on", () => {
    const checked = checkCompleteParams({ ...base, conversationId: "c", slotId: 3, extra: true });
    expect(checked.options).toEqual({});
  });

  it("refuses malformed messages", () => {
    for (const messages of [[], "hi", [{ role: "root", content: "x" }], [{ role: "user", content: 5 }], [{ role: "tool", content: "x" }]]) {
      expect(() => checkCompleteParams({ ...base, messages })).toThrow(NodeRefusal);
    }
  });
});

describe("checkAdminRequest", () => {
  it("allows the ordinary download-and-run requests", () => {
    for (const [method, path] of [
      ["GET", ""],
      ["GET", "/hf/search"],
      ["POST", "/downloads"],
      ["POST", "/model/load"],
      ["DELETE", "/model"],
    ]) {
      expect(checkAdminRequest({ method, path }).ok).toBe(true);
    }
  });

  it("refuses custom runtimes, unknown paths and path tricks", () => {
    for (const [method, path] of [
      ["POST", "/runtime/custom"],
      ["POST", "/runtime/custom/x/download"],
      ["DELETE", "/runtime/custom/x"],
      ["GET", "/../../v1/admin/users"],
      ["GET", "/downloads/../settings"],
      ["PUT", "/model"],
    ]) {
      expect(checkAdminRequest({ method, path }).ok).toBe(false);
    }
  });

  it("refuses the HuggingFace token and extra options, which carry a credential or process arguments", () => {
    const token = checkAdminRequest({ method: "PATCH", path: "/settings", body: { hfToken: "hf_x" } });
    expect(token).toMatchObject({ ok: false });
    expect(token.ok ? "" : token.reason).toMatch(/hfToken/);
    expect(checkAdminRequest({ method: "PATCH", path: "/settings", body: { extraOptions: [] } }).ok).toBe(false);
    expect(checkAdminRequest({ method: "PATCH", path: "/model", body: { id: "m", extraOptions: [] } }).ok).toBe(false);
    expect(checkAdminRequest({ method: "PATCH", path: "/model", body: { id: "m", contextStages: {} } }).ok).toBe(false);
    expect(checkAdminRequest({ method: "PATCH", path: "/model", body: { id: "m", enabled: true } }).ok).toBe(true);
    expect(checkAdminRequest({ method: "PATCH", path: "/settings", body: { backend: "metal" } }).ok).toBe(true);
  });

  it("lets the owner choose the CPU backend, which the settings route requires them to acknowledge", () => {
    const cpu = checkAdminRequest({ method: "PATCH", path: "/settings", body: { backend: "cpu", cpuAcknowledged: true } });
    expect(cpu.ok).toBe(true);
  });

  it("switches only to official builds", () => {
    expect(checkAdminRequest({ method: "POST", path: "/runtime/select", body: { kind: "custom", id: "x" } }).ok).toBe(false);
    expect(checkAdminRequest({ method: "POST", path: "/runtime/select", body: { kind: "official", tag: "b1" } }).ok).toBe(true);
  });

  it("refuses a malformed query", () => {
    expect(checkAdminRequest({ method: "GET", path: "/hf/search", query: { q: 5 } }).ok).toBe(false);
    expect(checkAdminRequest({ method: "GET", path: "/hf/search", query: { q: "qwen" } })).toMatchObject({ ok: true, query: { q: "qwen" } });
  });
});
