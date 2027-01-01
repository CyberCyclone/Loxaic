import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { inferenceProviders, user } from "@loxaic/db/schema";
import { __resetModelCachesForTest } from "../../../inference/models.ts";
import { __resetProviderCacheForTest, createProvider } from "../../../inference/providers.ts";
import { startMockOpenAi, type MockOpenAi } from "../../../inference/__tests__/mock-openai-server.ts";
import { REVIEW_MAX_READ, REVIEW_THINKING, VERDICT_SCHEMA, reviewRun } from "../progress-review.ts";

/**
 * The review's request, over the wire: the verdict is asked for under a JSON
 * schema where a backend will hold the reply to one, and in words alone where
 * it will not. Real HTTP, because what matters is the request body.
 */
describe("the review request", () => {
  const adminId = `test-review-request-${uuid()}`;
  const VERDICT = '{"verdict": "stuck", "reason": "It keeps rereading engine.ts."}';
  const backends: MockOpenAi[] = [];

  async function backend(options: Parameters<typeof startMockOpenAi>[0], preset?: string) {
    const server = await startMockOpenAi(options);
    backends.push(server);
    const row = await createProvider({ name: `P ${uuid().slice(0, 8)}`, baseUrl: server.apiBase, ...(preset ? { preset } : {}) }, adminId);
    return { server, model: `${row.slug}::mock-remote-model` };
  }

  const review = (model: string, capsThinking = false) =>
    reviewRun({ model, messages: [{ role: "user", content: "digest" }], thinking: {}, capsThinking, signal: new AbortController().signal });

  beforeAll(async () => {
    await db.insert(user).values({
      id: adminId,
      name: "Review Request Admin",
      email: `${adminId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const server of backends.splice(0)) await server.stop();
    __resetProviderCacheForTest();
    __resetModelCachesForTest();
  });

  afterAll(async () => {
    await db.delete(inferenceProviders).where(eq(inferenceProviders.createdBy, adminId));
    await db.delete(user).where(eq(user.id, adminId));
  });

  it("asks a generic backend for its verdict under the schema, and reads it", async () => {
    const { server, model } = await backend({ nCtx: 8192, reply: VERDICT });
    const { read, result } = await review(model);

    expect(read).toEqual({ verdict: "stuck", reason: "It keeps rereading engine.ts." });
    expect(result).not.toBeNull();
    expect(server.completions).toHaveLength(1);
    expect(server.completions[0].body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: VERDICT_SCHEMA.name, strict: true, schema: VERDICT_SCHEMA.schema },
    });
  });

  it("caps the reviewer's thinking on a local runtime alone, whatever the caller believed of a hosted one", async () => {
    const local = await backend({ nCtx: 8192, reply: VERDICT });
    expect((await review(local.model, true)).read?.verdict).toBe("stuck");
    expect(local.server.completions[0].body).toMatchObject({ thinking_budget_tokens: REVIEW_THINKING.tokens, reasoning_budget_message: REVIEW_THINKING.message });
    await review(local.model);
    expect(local.server.completions[1].body).not.toHaveProperty("thinking_budget_tokens");

    const hosted = await backend({ reply: VERDICT }, "openai");
    await review(hosted.model, true);
    expect(hosted.server.completions[0].body).not.toHaveProperty("thinking_budget_tokens");
    expect(hosted.server.completions[0].body).not.toHaveProperty("reasoning_budget_message");
  });

  it("never sends the schema to a named hosted API", async () => {
    const { server, model } = await backend({ reply: VERDICT }, "openai");
    expect((await review(model)).read?.verdict).toBe("stuck");
    expect(server.completions).toHaveLength(1);
    expect(server.completions[0].body).not.toHaveProperty("response_format");
  });

  it("asks once more without the schema when the backend refuses it", async () => {
    const { server, model } = await backend({ nCtx: 8192, reply: VERDICT, refuseResponseFormat: true });
    const { read } = await review(model);

    expect(read?.verdict).toBe("stuck");
    expect(server.completions).toHaveLength(2);
    expect(server.completions[0].body).toHaveProperty("response_format");
    expect(server.completions[1].body).not.toHaveProperty("response_format");
  });

  /** From here on every look at the clock finds it a minute and a half later. */
  const slowClock = () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (now += 90_000));
  };

  it("asks again however late the refusal came: a backend can have a model to load first", async () => {
    const { server, model } = await backend({ nCtx: 8192, reply: VERDICT, refuseResponseFormat: true });
    slowClock();
    expect((await review(model)).read?.verdict).toBe("stuck");
    expect(server.completions).toHaveLength(2);
    expect(server.completions[1].body).not.toHaveProperty("response_format");
  });

  it("does not ask again after a late failure that was no refusal", async () => {
    const { server, model } = await backend({ nCtx: 8192, refuse: { status: 500, body: { error: { message: "boom" } } } });
    slowClock();
    expect((await review(model)).read).toBeNull();
    expect(server.completions).toHaveLength(1);
  });

  it.each([
    ["its answer", { content: "word ".repeat(200) }],
    ["its thinking", { reasoning_content: "word ".repeat(200) }],
  ])("gives up on a reviewer that ignores its token limit and never ends %s, and hangs up", async (_, endless) => {
    const { server, model } = await backend({ nCtx: 8192, endless });
    expect(await review(model)).toEqual({ read: null, result: null });
    // Not asked again without the schema: it was no refusal.
    expect(server.completions).toHaveLength(1);
    await vi.waitFor(() => { expect(server.hungUp).toBe(1); });
  });

  it("leaves room for the longest reply a reviewer may write", async () => {
    // Its whole budget, at far more characters a token than any text has.
    const reply = JSON.stringify({ verdict: "stuck", reason: "r".repeat(REVIEW_MAX_READ - 200) });
    const { model } = await backend({ nCtx: 8192, reply });
    expect((await review(model)).read?.verdict).toBe("stuck");
  });

  it("is no verdict, and no error, when the backend refuses either way", async () => {
    const { server, model } = await backend({ nCtx: 8192, refuse: { status: 500, body: { error: { message: "boom" } } } });
    const { read, result } = await review(model);
    expect(read).toBeNull();
    expect(result).toBeNull();
    // Both ways were tried.
    expect(server.completions).toHaveLength(2);
  });
});
