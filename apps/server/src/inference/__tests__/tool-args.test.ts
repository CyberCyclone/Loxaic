import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { inferenceProviders, user } from "@loxaic/db/schema";
import { streamCompletion, type StreamEvent, type StreamOptions } from "../provider.ts";
import { __resetProviderCacheForTest, createProvider } from "../providers.ts";

/**
 * A tool call's arguments as they are written. Over real HTTP, in the pieces a
 * backend sends them in: they used to be collected in silence until the call
 * was whole, so a call that took an hour looked like a run that had stopped.
 */
describe("tool arguments as they arrive", () => {
  const adminId = `test-tool-args-${uuid()}`;
  let server: Server;
  let model = "";
  let sent: Record<string, unknown> = {};
  const call = (index: number, fn: { name?: string; arguments?: string }) => ({ tool_calls: [{ index, ...(fn.name ? { id: `c${String(index)}` } : {}), function: fn }] });
  const deltas = [
    { content: "Let me look." },
    call(0, { name: "fs_write", arguments: "" }),
    call(0, { arguments: '{"path":' }),
    call(0, { arguments: '"a.ts"}' }),
    call(1, { name: "bash", arguments: '{"command":"ls"}' }),
  ];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
        sent = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const delta of deltas) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await db.insert(user).values({ id: adminId, name: "Args", email: `${adminId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const row = await createProvider({ name: `T ${uuid().slice(0, 8)}`, baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1` }, adminId);
    model = `${row.slug}::m`;
  });
  afterAll(async () => {
    await db.delete(inferenceProviders).where(eq(inferenceProviders.createdBy, adminId));
    await db.delete(user).where(eq(user.id, adminId));
    __resetProviderCacheForTest();
    await new Promise((r) => server.close(r));
  });

  async function events(options: StreamOptions = {}): Promise<StreamEvent[]> {
    const mock = process.env.MOCK_INFERENCE;
    process.env.MOCK_INFERENCE = "false";
    try {
      const out: StreamEvent[] = [];
      for await (const e of streamCompletion(model, [{ role: "user", content: "hi" }], options)) out.push(e);
      return out;
    } finally {
      process.env.MOCK_INFERENCE = mock;
    }
  }

  it("come one by one to a caller that asked, beside the whole calls at the end", async () => {
    const got = await events({ reportToolArgs: true });
    expect(got.filter((e) => e.type === "tool_args")).toEqual([
      { type: "tool_args", index: 0, tool: "fs_write", content: "" },
      { type: "tool_args", index: 0, tool: "fs_write", content: '{"path":' },
      { type: "tool_args", index: 0, tool: "fs_write", content: '"a.ts"}' },
      { type: "tool_args", index: 1, tool: "bash", content: '{"command":"ls"}' },
    ]);
    const done = got.at(-1);
    expect(done?.type === "done" && done.result.toolCalls.map((c) => c.function)).toEqual([
      { name: "fs_write", arguments: '{"path":"a.ts"}' },
      { name: "bash", arguments: '{"command":"ls"}' },
    ]);
    // It is about what the caller reads: the backend is asked nothing new.
    expect(sent).not.toHaveProperty("reportToolArgs");
  });

  it("are not sent to one that did not, which could be a host that cannot read them", async () => {
    expect((await events()).map((e) => e.type)).toEqual(["delta", "done"]);
  });
});
