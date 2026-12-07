/**
 * `GET /v1/executors` — the caller's own machines that are connected right
 * now, for the workspace chooser. Only theirs: which machines a user has,
 * and what folders they chose on them, is not something another user (or an
 * admin) has a reason to see.
 */
import type { FastifyInstance } from "fastify";
import { authenticate } from "../auth/middleware";
import { getExecutor, listExecutors } from "../executor/registry.ts";
import { listLocalRepos } from "../executor/local-repos.ts";

export function executorRoutes(app: FastifyInstance) {
  app.get("/v1/executors", async (request, reply) => {
    const userId = await authenticate(request, reply);
    return listExecutors(userId).map((e) => ({
      id: e.executorId,
      name: e.name,
      platform: e.platform,
      capabilities: e.capabilities,
      roots: e.roots,
      // Where work started from another device goes; null when none.
      defaultRoot: e.defaultRoot ?? null,
      connectedAt: new Date(e.connectedAt).toISOString(),
    }));
  });

  // The clones already in one of the caller's machines' Loxaic folder, each
  // with its GitHub repository: what lets the chooser ask "work in the copy
  // that is there, or clone a new one?". Only for the machine's owner.
  app.get<{ Params: { id: string } }>("/v1/executors/:id/repos", async (request, reply) => {
    const userId = await authenticate(request, reply);
    if (getExecutor(request.params.id)?.userId !== userId) {
      reply.code(404);
      return { error: "That machine is not connected" };
    }
    const repos = await listLocalRepos(request.params.id).catch((err: unknown) => {
      reply.code(502);
      return { error: err instanceof Error ? err.message : String(err) };
    });
    // Null: a machine that cannot say (no Loxaic folder, or too old) has none to offer.
    return repos ?? [];
  });
}
