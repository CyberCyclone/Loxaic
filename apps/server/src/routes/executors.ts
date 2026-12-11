/**
 * `GET /v1/executors` — the caller's own machines that are connected right
 * now, for the workspace chooser. Only theirs: which machines a user has,
 * and what folders they chose on them, is not something another user (or an
 * admin) has a reason to see.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate } from "../auth/middleware";
import { getExecutor, listExecutors } from "../executor/registry.ts";
import { listLocalRepos } from "../executor/local-repos.ts";
import { cleanUpStorage, getStorage, removeStorageEntry, StorageUnavailableError } from "../agent/workspace-storage.ts";

/** The answer for a machine that is not the caller's, or not connected. */
const NOT_CONNECTED = { error: "That machine is not connected" };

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

  // A machine's Storage settings: what is in its Loxaic folder, which chats
  // use each folder, and what holds work found nowhere else
  // (agent/workspace-storage.ts). Owner-only; removal decided from a fresh
  // listing, never from a path the client sends beyond naming one.
  const storageRoute = <T>(run: (id: string, body: Record<string, unknown>) => Promise<T | null>) =>
    async (request: FastifyRequest<{ Params: { id: string }; Body?: unknown }>, reply: FastifyReply) => {
      const userId = await authenticate(request, reply);
      if (getExecutor(request.params.id)?.userId !== userId) {
        reply.code(404);
        return NOT_CONNECTED;
      }
      const body = request.body && typeof request.body === "object" ? (request.body as Record<string, unknown>) : {};
      try {
        const out = await run(request.params.id, body);
        if (out === null) {
          reply.code(404);
          return NOT_CONNECTED;
        }
        return out;
      } catch (err) {
        if (err instanceof StorageUnavailableError) {
          reply.code(409);
          return { error: err.message, code: err.code };
        }
        if (err instanceof BadRequest) {
          reply.code(400);
          return { error: err.message };
        }
        reply.code(502);
        return { error: err instanceof Error ? err.message : String(err) };
      }
    };

  app.get("/v1/executors/:id/storage", storageRoute((id) => getStorage(id)));

  app.post(
    "/v1/executors/:id/storage/cleanup",
    storageRoute((id, body) => {
      if (body.mode !== "abandoned" && body.mode !== "all") throw new BadRequest("mode must be abandoned or all");
      return cleanUpStorage(id, body.mode);
    }),
  );

  // "Remove anyway": one folder Loxaic made, work and all.
  app.post(
    "/v1/executors/:id/storage/remove",
    storageRoute((id, body) => {
      if (typeof body.path !== "string" || body.path === "") throw new BadRequest("path must be a folder's path");
      return removeStorageEntry(id, body.path);
    }),
  );
}

class BadRequest extends Error {}
