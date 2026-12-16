import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { NODE_CALLER_HEADER, nodeCallerAuthorizer } from "../../auth/middleware";
import { adminLocalModelRoutes } from "../../routes/admin-local-models.ts";
import { createNodeService, deviceRuntimeLine, nodeAdmits, toNodeFailure } from "../service.ts";
import { RouterUnavailableError } from "../../llama/router.ts";

/**
 * The node's dispatcher over the real local-model routes and the real
 * `streamCompletion`, with the mock backend standing in for llama.cpp.
 */
process.env.MOCK_INFERENCE = "true";

const secret = "s".repeat(64);
let admin: FastifyInstance;

beforeAll(async () => {
  admin = Fastify({ logger: false });
  adminLocalModelRoutes(admin, { authorize: nodeCallerAuthorizer(secret) });
  await admin.ready();
});

afterAll(async () => {
  await admin.close();
});

describe("the node's admin routes", () => {
  it("answer only a caller holding this process's secret", async () => {
    const none = await admin.inject({ method: "GET", url: "/v1/admin/local-models/runtime/options" });
    expect(none.statusCode).toBe(401);
    const wrong = await admin.inject({
      method: "GET",
      url: "/v1/admin/local-models/runtime/options",
      headers: { [NODE_CALLER_HEADER]: "t".repeat(64) },
    });
    expect(wrong.statusCode).toBe(401);
    const right = await admin.inject({
      method: "GET",
      url: "/v1/admin/local-models/runtime/options",
      headers: { [NODE_CALLER_HEADER]: secret },
    });
    expect(right.statusCode).toBe(200);
  });
});

describe("a device whose llama.cpp is not running", () => {
  it("tells the host why in its owner's terms, with a code, not the server's admin sentence", () => {
    const failure = toNodeFailure(new RouterUnavailableError(), new AbortController().signal);
    expect(failure.code).toBe("runtime_down");
    expect(failure.message).not.toMatch(/admin|Host models/);
  });

  it("says the runtime's own recorded reason, or that it is still starting", () => {
    expect(deviceRuntimeLine({ state: "error", reason: "This build of llama.cpp could not be run on this machine: Command failed." })).toBe(
      "its llama.cpp isn't running (This build of llama.cpp could not be run on this machine: Command failed).",
    );
    expect(deviceRuntimeLine({ state: "starting", reason: null })).toBe("its llama.cpp is still starting. Try again in a moment.");
    expect(deviceRuntimeLine({ state: "stopped", reason: null })).toBe("its llama.cpp isn't running.");
  });
});

describe("createNodeService", () => {
  const service = () => createNodeService({ admin, secret, slots: () => 1 });

  it("forwards an allowed admin request and answers with its status and body", async () => {
    const res = await service().handle("admin", { method: "GET", path: "/runtime/options" }, new AbortController().signal, () => undefined);
    expect(res).toMatchObject({ status: 200 });
    expect(Object.keys((res as { body: object }).body)).toEqual(expect.arrayContaining(["options", "unavailable"]));
  });

  it("refuses a request the allowlist does not have, before any route sees it", async () => {
    await expect(
      service().handle("admin", { method: "POST", path: "/runtime/custom", body: {} }, new AbortController().signal, () => undefined),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("streams a completion's events and ends with its result", async () => {
    const events: { type: string }[] = [];
    const value = await service().handle(
      "complete",
      { model: "some/model:Q4_K_M", messages: [{ role: "user", content: "Say hello" }] },
      new AbortController().signal,
      (e) => events.push(e as { type: string }),
    );
    expect(value).toBeNull();
    expect(events.some((e) => e.type === "delta")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("says busy past its slots plus one", async () => {
    const s = createNodeService({ admin, secret, slots: () => 1 });
    const slow = { model: "m:Q4", messages: [{ role: "user", content: "take your time please" }] };
    const controller = new AbortController();
    const first = s.handle("complete", slow, controller.signal, () => undefined).catch((e: unknown) => e);
    const second = s.handle("complete", slow, controller.signal, () => undefined).catch((e: unknown) => e);
    await expect(s.handle("complete", slow, controller.signal, () => undefined)).rejects.toMatchObject({ code: "busy" });
    controller.abort();
    expect(await first).toMatchObject({ code: "aborted" });
    expect(await second).toMatchObject({ code: "aborted" });
  });

  it("counts each model on its own, against that model's slots", async () => {
    // "a" said two slots; "b" could not say (the host's floor of one).
    const s = createNodeService({ admin, secret, slots: (model) => (model === "a:Q4" ? 2 : null) });
    const controller = new AbortController();
    const call = (model: string) =>
      s.handle("complete", { model, messages: [{ role: "user", content: "take your time please" }] }, controller.signal, () => undefined);
    const inFlight = [call("a:Q4"), call("a:Q4"), call("a:Q4"), call("b:Q4"), call("b:Q4")].map((p) => p.catch((e: unknown) => e));
    // "a" is full at its slots plus one, and "b" at one plus one; neither
    // model's runs were refused for the other's.
    await expect(call("a:Q4")).rejects.toMatchObject({ code: "busy" });
    await expect(call("b:Q4")).rejects.toMatchObject({ code: "busy" });
    controller.abort();
    for (const p of inFlight) expect(await p).toMatchObject({ code: "aborted" });
  });

  it("takes a model's slots plus one, and one plus one when it could not say", () => {
    expect(nodeAdmits(0, null)).toBe(true);
    expect(nodeAdmits(1, null)).toBe(true);
    expect(nodeAdmits(2, null)).toBe(false);
    expect(nodeAdmits(2, 2)).toBe(true);
    expect(nodeAdmits(3, 2)).toBe(false);
  });
});
