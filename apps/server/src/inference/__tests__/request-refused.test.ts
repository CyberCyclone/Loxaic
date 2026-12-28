import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { v4 as uuid } from "uuid";

process.env.MCP_ENCRYPTION_KEY ??= "request-refused-test-key";

import { db, eq } from "@loxaic/db";
import { inferenceProviders, user } from "@loxaic/db/schema";
import { NodeCallError } from "../../devices/registry.ts";
import { toNodeFailure } from "../../node/service.ts";
import { streamForcingTool } from "../../streams/runs/forced-tool.ts";
import { deviceError } from "../device-provider.ts";
import type { StreamEvent } from "../provider.ts";
import { __resetProviderCacheForTest, createProvider, type ResolvedProvider } from "../providers.ts";
import { RequestRefusedError } from "../request-refused.ts";

/**
 * Which failures of a request that names its tool are the backend refusing it.
 * Real HTTP: what tells them apart is what a backend sends, and when.
 */
describe("a backend that will not be told which tool to call", () => {
  const adminId = `test-refused-${uuid()}`;
  const chunk = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
  /** What answers each request in turn, and the `tool_choice` each carried. */
  let answers: ((res: ServerResponse) => void)[] = [];
  const choices: unknown[] = [];
  let server: Server;
  let model = "";

  const error = (status: number, message: string) => (res: ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
  };
  const reply = (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunk({ content: "Hi." })}data: [DONE]\n\n`);
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
        choices.push((JSON.parse(body) as { tool_choice?: unknown }).tool_choice);
        (answers.shift() ?? error(500, "asked once too often"))(res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await db.insert(user).values({ id: adminId, name: "Refused", email: `${adminId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    const row = await createProvider({ name: `R ${uuid().slice(0, 8)}`, baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1` }, adminId);
    model = `${row.slug}::m`;
  });

  afterAll(async () => {
    await db.delete(inferenceProviders).where(eq(inferenceProviders.createdBy, adminId));
    await db.delete(user).where(eq(user.id, adminId));
    __resetProviderCacheForTest();
    await new Promise((r) => server.close(r));
  });

  beforeEach(() => { choices.length = 0; });

  const refused: string[] = [];
  async function run(...turns: typeof answers): Promise<string> {
    answers = turns;
    refused.length = 0;
    const events: StreamEvent[] = [];
    const tools = [{ type: "function" as const, function: { name: "todo_write", description: "", parameters: { type: "object" } } }];
    for await (const e of streamForcingTool(model, [{ role: "user", content: "hi" }], { tools }, "todo_write", (r) => refused.push(r))) events.push(e);
    return events.flatMap((e) => (e.type === "delta" ? [e.content] : [])).join("");
  }
  const NAMED = { type: "function", function: { name: "todo_write" } };

  it.each([
    [400, "Invalid tool_choice: {}"],
    [400, "Thinking may not be enabled when a tool is forced"],
    [422, "Input should be 'auto'"],
    [404, "No endpoints found that support the provided 'tool_choice' value"],
    [500, "tool_choice param requires --jinja flag"],
  ])("is asked again without it after %i %s", async (status, message) => {
    expect(await run(error(status, message), reply)).toBe("Hi.");
    expect(choices).toEqual([NAMED, "auto"]);
    expect(refused).toEqual([message]);
  });

  it.each<[string, (res: ServerResponse) => void]>([
    ["is busy", error(429, "Rate limit reached")],
    ["fails", error(500, "Internal error")],
    ["is not there", error(503, "Loading model")],
    ["hangs up before it answers", (res) => { res.destroy(); }],
    [
      "drops the connection half way through writing the call",
      (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "todo_write", arguments: '{"todos":[' } }] }), () => { res.destroy(); });
      },
    ],
    [
      "reports a failure half way through writing the call",
      (res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`${chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "todo_write", arguments: '{"todos":[' } }] })}data: {"error":{"message":"overloaded"}}\n\n`);
      },
    ],
  ])("is not asked, or billed, a second time when it %s", async (_what, answer) => {
    await expect(run(answer, reply)).rejects.toThrow();
    expect(choices).toEqual([NAMED]);
    expect(refused).toEqual([]);
  });

  it("is told apart on a device too, from one that stopped or failed", () => {
    const provider = { name: "Laptop" } as ResolvedProvider;
    const crossed = (err: Error) => {
      const { message, code } = toNodeFailure(err, new AbortController().signal);
      return deviceError(new NodeCallError(message, code ?? null), provider);
    };
    expect(crossed(new RequestRefusedError("Invalid tool_choice"))).toBeInstanceOf(RequestRefusedError);
    // What an app too old to know a named tool answers.
    expect(deviceError(new NodeCallError("Malformed request.", "refused"), provider)).toBeInstanceOf(RequestRefusedError);
    expect(crossed(new Error("the model crashed"))).not.toBeInstanceOf(RequestRefusedError);
    expect(deviceError(new NodeCallError("Cancelled.", "aborted"), provider)).not.toBeInstanceOf(RequestRefusedError);
  });
});
