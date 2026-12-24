import type { FastifyInstance, FastifyReply } from "fastify";
import { eq, ne, and, isNull, desc, inArray, or, getTableColumns } from "@loxaic/db";
import { db } from "@loxaic/db";
import { conversationShares, conversations, usageRecords } from "@loxaic/db/schema";
import { checkConversationTitle, isThinkingLevel, normalizeMcpOverrides, normalizeRunLimits, THINKING_LEVELS, type ContextBreakdown, type Workspace, type WorkspaceImage } from "@loxaic/types";
import { authenticate, authenticateWithSession } from "../auth/middleware";
import { detectForks } from "@loxaic/sync";
import { deleteConversation } from "../conversations/delete.ts";
import { conversationFolder } from "../agent/workspace-storage.ts";
import { isRewindScope, previewRewind, rewindConversation, RewindError } from "../conversations/rewind.ts";
import { claimConversation, ConversationBusyError, listChildRuns, unregisterRun } from "../streams/registry.ts";
import { announceConversationEvent, announceConversationRenamed } from "../streams/watchers.ts";
import { replaceConversationSandbox, SandboxLimitError } from "../agent/sandbox-manager.ts";
import { sandboxLimitBody } from "./errors.ts";
import { randomUUID } from "node:crypto";
import { NotFoundError } from "../streams/authz.ts";
import { BadCursorError, loadMessagePage, type MessagePage } from "../conversations/history-page.ts";
import { contentForReader } from "../streams/for-reader.ts";

/** Rows per page of a thread's history — a floor, since a page grows back to
 * the start of the turn it cuts into. */
const MESSAGE_PAGE_SIZE = 200;
import { effectiveWorkspace, parseImageChoice, parseWorkspaceInput, WorkspaceError } from "../agent/workspace.ts";
import { INSTRUCTIONS_SUMMARY_COLUMN, summarizeInstructions } from "../agent/instructions.ts";

/**
 * A conversation row as a client may see it. The stored instructions
 * snapshot is the project's whole AGENTS.md — up to a megabyte, fifty times
 * over in a listing — so it leaves as a summary: which file, how big, and how
 * the model is shown it.
 */
/** How long changing a conversation's image may take, copy included. Read at
 * call time, so a test can shorten it. */
function imageSwitchTimeoutMs(): number {
  const raw = Number(process.env.IMAGE_SWITCH_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : 10 * 60 * 1000;
}

function publicConversation<T extends { instructions: unknown; permissionCheckChoice: unknown }>(
  row: T,
): Omit<T, "instructions" | "permissionCheckChoice"> & {
  instructions: ReturnType<typeof summarizeInstructions>;
} {
  // Everyone's choices for this thread, by user id: each person reads their
  // own (`GET …/permission-check`).
  const { instructions, permissionCheckChoice: _choices, ...rest } = row;
  return { ...rest, instructions: summarizeInstructions(instructions) };
}
import { applyRunLimits, runLimitColumns } from "../conversations/run-limits.ts";
import { getRun, getRunByConversation } from "../streams/registry.ts";
import { listSubagents } from "../streams/runs/subagentRun.ts";
import { getRunReview, listRunReviews } from "../streams/runs/run-reviews.ts";
import { latestTodos } from "../conversations/latest-todos.ts";
import { atLeast, hasRole, resolveAccess } from "../streams/authz";
import { getInferenceSettings } from "../settings.ts";
import { loadReviewerPicks, reviewerModelRefusal, saveChatPick, storedChatPick } from "../permissions/reviewer-target.ts";
import { unreadMarks } from "../notifications/unread.ts";

/**
 * Moves a conversation's sandbox to `next`, holding the conversation for the
 * whole of it: a send arriving meanwhile is refused rather than run in a
 * half-moved workspace. Answers what the route should send when it can't.
 */
async function replaceWhileClaimed(
  reply: FastifyReply,
  conversationId: string,
  userId: string,
  next: Workspace,
  words: { busy: string; failed: string },
): Promise<{ moved: boolean } | { error: string; code?: string }> {
  // A stream id no stream has, like a rewind's.
  const claim = {
    streamId: `image-${randomUUID()}`,
    conversationId,
    userId,
    abort: new AbortController(),
    approvals: new Map(),
  };
  try {
    claimConversation(claim);
  } catch (err) {
    if (err instanceof ConversationBusyError) {
      reply.code(409);
      return { error: words.busy, code: err.code };
    }
    throw err;
  }
  const timer = setTimeout(() => { claim.abort.abort(); }, imageSwitchTimeoutMs());
  try {
    // A sub-agent works in its parent's sandbox and can outlive the parent's
    // run, so the claim alone does not say the sandbox is idle. None can
    // start while the claim is held.
    if (listChildRuns(conversationId).length > 0) {
      reply.code(409);
      return { error: words.busy, code: new ConversationBusyError().code };
    }
    return await replaceConversationSandbox(conversationId, next, claim.abort.signal);
  } catch (err) {
    // With the numbers, so the client can offer the Sandboxes screen (#254).
    if (err instanceof SandboxLimitError) {
      reply.code(429);
      return { ...sandboxLimitBody(err), error: `${words.failed}: ${err.message}` };
    }
    reply.code(409);
    return { error: `${words.failed}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
    unregisterRun(claim.streamId);
  }
}

export function conversationRoutes(app: FastifyInstance) {
  /**
   * Conversations this user can see: their own, plus any shared with them.
   *
   * Each row carries the caller's `role`, because the sidebar has to render a
   * shared thread differently (a badge, and a read-only composer for a
   * viewer) and would otherwise have to ask per conversation.
   *
   * Routine chats are excluded. They are listed only by the routine that
   * produced them (`GET /v1/routines/:id/conversations`), and both surface
   * hooks have always dropped them client-side — but this query is capped at
   * 50 rows, and an hourly routine now makes 24 real conversations a day, so
   * leaving them in would push a user's actual chats out of their own list.
   *
   * Sub-agent conversations are excluded for the same reason and a stronger
   * one: they are owned by their parent's owner, so every one would otherwise
   * appear here as a thread of its own. They are listed by their parent
   * (`GET /v1/conversations/:id/subagents`).
   */
  app.get("/v1/conversations", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const shared = await db
      .select({ conversationId: conversationShares.conversationId, role: conversationShares.role })
      .from(conversationShares)
      .where(eq(conversationShares.userId, userId));
    const sharedRoles = new Map(shared.map((s) => [s.conversationId, s.role]));

    // Every column but the instructions text: a snapshot can be a megabyte,
    // this is fifty rows, and the listing only ever sends a summary of it.
    const rows = await db
      .select({ ...getTableColumns(conversations), instructions: INSTRUCTIONS_SUMMARY_COLUMN })
      .from(conversations)
      .where(
        and(
          isNull(conversations.deletedAt),
          ne(conversations.kind, "routine"),
          ne(conversations.kind, "subagent"),
          shared.length
            ? or(eq(conversations.ownerId, userId), inArray(conversations.id, [...sharedRoles.keys()]))
            : eq(conversations.ownerId, userId),
        ),
      )
      .orderBy(desc(conversations.updatedAt))
      .limit(50);

    // Unread is a dot, not a count: `conversations.activity_at` against this
    // reader's own mark (`notifications/unread.ts`). Computed for the whole
    // page in one query rather than per row.
    const marks = await unreadMarks(userId, rows.map((row) => row.id));
    return rows.map((row) => ({
      ...publicConversation(row),
      role: row.ownerId === userId ? "owner" : (sharedRoles.get(row.id) ?? "viewer"),
      unread: marks.get(row.id) === true,
    }));
  });

  // Get single conversation
  app.get<{ Params: { id: string } }>("/v1/conversations/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const grant = await resolveAccess(userId, request.params.id);
    if (!grant) {
      reply.code(404);
      return { error: "Not found" };
    }
    // The summary, not the snapshot, as the listing does: this is read per
    // opened thread and again at the end of every run, and a snapshot can be
    // a megabyte that publicConversation would only throw away.
    const row = (
      await db
        .select({ ...getTableColumns(conversations), instructions: INSTRUCTIONS_SUMMARY_COLUMN })
        .from(conversations)
        .where(eq(conversations.id, request.params.id))
        .limit(1)
    ).at(0);
    if (!row) {
      reply.code(404);
      return { error: "Not found" };
    }
    // Whether a run is going right now, from the registry — exact, and the
    // signal a test (or a client) polls for "has the agent finished" rather
    // than guessing from message statuses. Process-local, like the registry.
    return { ...publicConversation(row), role: grant.role, active_run: getRunByConversation(row.id) !== undefined };
  });

  /**
   * The agent's newest todo list, which the client cannot always rebuild: the
   * call that wrote it may be on a history page not yet loaded. A route of its
   * own rather than a field on the read above, which every open of a thread
   * and every run's end asks for, several times over: the client asks for
   * this only when the history it has loaded holds no list. Null for a
   * conversation of another kind, which shows no list.
   */
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/todos", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const grant = await resolveAccess(userId, request.params.id);
    if (!grant) {
      reply.code(404);
      return { error: "Not found" };
    }
    return { todos: grant.kind === "agent" ? await latestTodos(request.params.id) : null };
  });

  /**
   * Create a conversation.
   *
   * An agent conversation may carry a `workspace` — where its files live —
   * which is fixed here and never patched, because the agent's system prompt
   * is built from it (see agent/workspace.ts). Chat conversations have no
   * workspace; sending one is a 400 rather than a silent drop, since a client
   * that asked for a repo and got a scratch directory would only find out
   * three tool calls later.
   */
  app.post("/v1/conversations", async (request, reply) => {
    // The session too: which of the person's sign-ins asked decides which
    // folders on their machine a local workspace may use (agent/workspace.ts).
    const { userId, sessionId } = await authenticateWithSession(request, reply);
    const { title, kind, workspace, mcp_overrides, run_limits } = (request.body ?? {}) as {
      title?: string;
      kind?: unknown;
      workspace?: unknown;
      /** MCP choices made before the conversation existed — the agent's
       * create-then-send path, when a workspace was chosen. */
      mcp_overrides?: unknown;
      /** The same for run limits. */
      run_limits?: unknown;
    };
    // Only the two kinds a client may open. Routines create their own rows
    // server-side and are not something a client creates by name.
    if (kind !== undefined && kind !== "chat" && kind !== "agent") {
      reply.code(400);
      return { error: "kind must be chat or agent" };
    }
    const resolvedKind = kind ?? "chat";
    if (workspace !== undefined && workspace !== null && resolvedKind !== "agent") {
      reply.code(400);
      return { error: "only agent conversations have a workspace" };
    }
    let parsed;
    try {
      parsed = resolvedKind === "agent" ? await parseWorkspaceInput(workspace, { userId, sessionId }) : null;
    } catch (err) {
      if (err instanceof WorkspaceError) {
        reply.code(400);
        return { error: err.message };
      }
      throw err;
    }
    const [row] = await db
      .insert(conversations)
      .values({
        ownerId: userId,
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty title must still fall back to the default; ?? would store "".
        title: title || "New conversation",
        kind: resolvedKind,
        // Plain scratch is stored as null, the same value every pre-workspace
        // row has, so the two are indistinguishable everywhere they are read.
        // A scratch workspace with a custom image (#253) is stored as itself.
        workspace: parsed && (parsed.kind !== "scratch" || parsed.image) ? parsed : null,
        mcpOverrides: normalizeMcpOverrides(mcp_overrides),
        ...runLimitColumns(normalizeRunLimits(run_limits)),
      })
      .returning();
    return publicConversation(row);
  });

  // Update conversation (its title, per-conversation model preference / MCP overrides)
  app.patch<{ Params: { id: string } }>("/v1/conversations/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const { model_pref, mcp_overrides, progress_review_off, title } = request.body as {
      model_pref?: { model?: string };
      mcp_overrides?: unknown;
      progress_review_off?: unknown;
      title?: unknown;
    };
    // Anything that is not an object clears both lists, as a malformed body
    // always has; a server named in both lists is kept only as disabled.
    const mcpOverrides =
      mcp_overrides !== undefined
        ? (normalizeMcpOverrides(mcp_overrides) ?? { disabledServerIds: [], enabledServerIds: [] })
        : undefined;
    // Drizzle's `.returning()` type doesn't reflect that a non-matching
    // WHERE yields zero rows — cast to what actually comes back at runtime.
    // Owner-only: model and MCP preferences reconfigure the conversation for
    // everyone in it, which is not something a guest editor should do. A title
    // is the same kind of change: the row is what every other device of the
    // owner's lists, so an editor renaming it would rewrite their sidebar.
    if (!(await hasRole(userId, request.params.id, "owner"))) {
      reply.code(404);
      return { error: "Not found" };
    }
    // Malformed refuses the whole request, rather than applying the rest and
    // answering as if all of it had been.
    if (progress_review_off !== undefined && typeof progress_review_off !== "boolean") {
      reply.code(400);
      return { error: "progress_review_off is true or false" };
    }
    const parsedTitle = title === undefined ? undefined : checkConversationTitle(title);
    if (parsedTitle && "error" in parsedTitle) {
      reply.code(400);
      return { error: parsedTitle.error };
    }
    const limits = normalizeRunLimits({ progress_review_off });
    // What keeps an unattended routine bounded is not its owner's to turn off
    // from a chat, and a sub-agent is always reviewed: the kind is checked in
    // the write itself, so nothing can change it between a check and the write.
    // A title is bounded the same way: no UI offers Rename for a routine's
    // chats (the routine names them after itself) or a sub-agent's, so the
    // write keeps to the kinds a person names — and a PATCH aimed at any
    // other kind answers the same 404 as one aimed at nothing.
    const kindBounded = limits !== undefined || parsedTitle !== undefined;
    const idMatches = eq(conversations.id, request.params.id);
    const [row] = (await db
      .update(conversations)
      .set({
        ...(parsedTitle ? { title: parsedTitle.title } : {}),
        ...(model_pref !== undefined ? { modelPref: model_pref } : {}),
        ...(mcpOverrides !== undefined ? { mcpOverrides } : {}),
        ...runLimitColumns(limits),
        // A rename on its own leaves `updatedAt` alone, deliberately: it is
        // what this list is ordered by and what the offline cache sorts and
        // evicts on, so bumping it shuffled a thread to the top of every
        // device's sidebar because someone changed a label — and evicted an
        // older thread to make room. Anything else in the patch is activity
        // and bumps as it always has, a rename alongside it included.
        ...(parsedTitle && model_pref === undefined && mcp_overrides === undefined && limits === undefined
          ? {}
          : { updatedAt: new Date() }),
      })
      .where(kindBounded ? and(idMatches, inArray(conversations.kind, ["chat", "agent"])) : idMatches)
      // The summary, not the snapshot — see the GET above.
      .returning({ ...getTableColumns(conversations), instructions: INSTRUCTIONS_SUMMARY_COLUMN })) as (
      | typeof conversations.$inferSelect
      | undefined
    )[];
    if (!row) {
      // The owner check above found it, so with limits or a title asked for,
      // it is the kind. A title on a kind this PATCH does not name answers the
      // same bytes as a row that is not there at all.
      reply.code(limits ? 400 : 404);
      return { error: limits ? "only chats and agent threads can turn the progress review off" : "Not found" };
    }
    if (limits) applyRunLimits(userId, row.id, { progressReviewOff: row.progressReviewOff });
    // Every device that lists this row follows the new name
    // (`ws/delivery.ts`). Announced only when a write stored one, so an
    // unrelated or refused patch says nothing.
    if (parsedTitle) announceConversationRenamed({ type: "conversation.renamed", conversation_id: row.id, title: row.title });
    return publicConversation(row);
  });

  /**
   * Moves an agent conversation to another image (#253), or back to Loxaic's
   * own (`image: null`). Owner only, like every sandbox route, and never while
   * anything runs: the conversation is claimed for the whole switch, so a
   * send arriving meanwhile is refused rather than run in a half-moved
   * workspace. The history needs nothing; the sandbox's home directory is
   * copied into a container from the new image (replaceConversationSandbox).
   */
  app.post<{ Params: { id: string } }>("/v1/conversations/:id/image", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const conversationId = request.params.id;
    if (!(await hasRole(userId, conversationId, "owner"))) {
      reply.code(404);
      return { error: "Not found" };
    }
    const row = await db.query.conversations.findFirst({
      where: eq(conversations.id, conversationId),
      columns: { kind: true, workspace: true },
    });
    if (row?.kind !== "agent") {
      reply.code(400);
      return { error: "Only agent conversations run in an image." };
    }
    const workspace = effectiveWorkspace(row.workspace);
    if (workspace.kind === "local") {
      reply.code(400);
      return { error: "A folder on your own machine runs in Loxaic's own image; choosing another is not supported yet." };
    }
    const body: unknown = request.body ?? {};
    const raw = (typeof body === "object" && body !== null ? body : {}) as { image?: unknown };
    // Moving back to Loxaic's own image throws away whatever the custom one
    // had outside the home directory, so it is asked for by name (null),
    // never read into a body that left the key out.
    if (!("image" in raw)) {
      reply.code(400);
      return { error: "Name the image to move to, or send image: null for Loxaic's own." };
    }
    let image: WorkspaceImage | undefined;
    try {
      image = raw.image === null
        ? undefined
        : await parseImageChoice(raw.image, userId, workspace.kind === "github");
    } catch (err) {
      if (err instanceof WorkspaceError) {
        reply.code(400);
        return { error: err.message };
      }
      throw err;
    }
    const { image: _previous, ...rest } = workspace;
    const next: Workspace = image ? { ...rest, image } : rest;

    const replaced = await replaceWhileClaimed(reply, conversationId, userId, next, {
      busy: "Stop the run first: the image can't change while it, or one of its sub-agents, is running.",
      failed: "The image was not changed",
    });
    if ("error" in replaced) return replaced;
    const stored = next.kind === "scratch" && !next.image ? null : next;
    announceConversationEvent({ type: "conversation.workspace", conversation_id: conversationId, workspace: stored });
    return { workspace: stored };
  });

  /**
   * Remakes a conversation's sandbox as its workspace would be given it today:
   * the settings a running container cannot take. The same move as changing
   * the image, to the image it already has, so the same rules hold: owner
   * only, never while anything runs, and nothing changes when it fails.
   */
  app.post<{ Params: { id: string } }>("/v1/conversations/:id/sandbox/restart", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const conversationId = request.params.id;
    if (!(await hasRole(userId, conversationId, "owner"))) {
      reply.code(404);
      return { error: "Not found" };
    }
    const row = await db.query.conversations.findFirst({
      where: eq(conversations.id, conversationId),
      columns: { kind: true, workspace: true },
    });
    if (row?.kind !== "agent") {
      reply.code(400);
      return { error: "Only agent conversations have a sandbox." };
    }
    const workspace = effectiveWorkspace(row.workspace);
    if (workspace.kind === "local") {
      reply.code(400);
      return { error: "A folder on your own machine has no sandbox to restart." };
    }
    const replaced = await replaceWhileClaimed(reply, conversationId, userId, workspace, {
      busy: "Stop the run first: the sandbox can't restart while it, or one of its sub-agents, is running.",
      failed: "The sandbox was not restarted",
    });
    if ("error" in replaced) return replaced;
    return { restarted: replaced.moved };
  });

  /**
   * Delete a conversation.
   *
   * What that does to the data is the deployment's decision, not this route's
   * — `deleteConversation` erases it outright, or keeps it for an admin to
   * audit, according to the retention setting (see conversations/delete.ts).
   * Either way it is gone for the user and everyone it was shared with.
   *
   * Owner-only, and silent either way: a non-owner's delete must look the same
   * as deleting something that was already gone. An admin resolves to viewer
   * (streams/authz.ts), so this refuses them too — seeing every conversation
   * is not the same as being able to delete one.
   */
  app.delete<{ Params: { id: string }; Querystring: { folder?: string } }>("/v1/conversations/:id", async (request, reply) => {
    const userId = await authenticate(request, reply);
    if (await hasRole(userId, request.params.id, "owner")) {
      // `folder=remove`: the folder Loxaic made for it on the person's machine
      // goes too, if it still may when the run has ended (workspace-storage.ts).
      await deleteConversation(request.params.id, request.log, { removeFolder: request.query.folder === "remove" });
    }
    return { ok: true };
  });

  /**
   * What the delete dialog asks about: the folder Loxaic made for this chat
   * on the owner's machine, and whether it can go with the chat. `{folder:
   * null}` when there is none to ask about. Owner-only, like delete; anyone
   * else gets the same 404 as a chat that is not there.
   */
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/folder", async (request, reply) => {
    const userId = await authenticate(request, reply);
    if (!(await hasRole(userId, request.params.id, "owner"))) {
      reply.code(404);
      return { error: "Conversation not found" };
    }
    const rows = await db.select({ workspace: conversations.workspace }).from(conversations).where(eq(conversations.id, request.params.id));
    const workspace = rows.length > 0 ? ((rows[0].workspace as Workspace | null) ?? null) : null;
    const machine = workspace?.kind === "local" ? workspace.executorName : "";
    return { folder: await conversationFolder(request.params.id, workspace, machine) };
  });

  /**
   * Rewinds a conversation to one of its messages (#166): that message and
   * everything after it are removed, and its text (with its attachments, for
   * the person who sent them) comes back to go in the composer. Editors only,
   * and 409 while a run is going. What "removed" means follows the deleted-
   * conversation retention setting — see conversations/rewind.ts.
   */
  app.post<{ Params: { id: string }; Body: { message_id?: unknown; scope?: unknown } | undefined }>(
    "/v1/conversations/:id/rewind",
    async (request, reply) => {
      const userId = await authenticate(request, reply);
      const messageId = request.body?.message_id;
      if (typeof messageId !== "string" || !UUID_RE.test(messageId)) {
        reply.code(400);
        return { error: "message_id is required" };
      }
      const scope = request.body?.scope ?? "both";
      if (!isRewindScope(scope)) {
        reply.code(400);
        return { error: 'scope must be "both", "conversation" or "files"' };
      }
      try {
        const result = await rewindConversation({ userId, conversationId: request.params.id, messageId, scope });
        return {
          text: result.text,
          attachments: result.attachments,
          attachments_withheld: result.attachmentsWithheld,
          removed_ids: result.removedIds,
          files: result.files,
        };
      } catch (err) {
        return rewindFailure(err, reply);
      }
    },
  );

  /** What a rewind to `messageId` would remove, for its confirm dialog. */
  app.get<{ Params: { id: string; messageId: string } }>(
    "/v1/conversations/:id/rewind/:messageId",
    async (request, reply) => {
      const userId = await authenticate(request, reply);
      if (!UUID_RE.test(request.params.messageId)) {
        reply.code(404);
        return { error: "Not found" };
      }
      try {
        const preview = await previewRewind({ userId, conversationId: request.params.id, messageId: request.params.messageId });
        return { turns: preview.turns, others: preview.others, retained: preview.retained, files: preview.files };
      } catch (err) {
        return rewindFailure(err, reply);
      }
    },
  );

  /**
   * The sub-agents this conversation's runs have spawned, newest first.
   *
   * What the thread's cards and its Sub-agents list are drawn from after a
   * reload, or once the stream log that carried them live has expired. Viewer
   * is enough, as for reading the thread: a child's transcript is part of what
   * the thread did. Each row carries the child's conversation id, whose
   * messages are read through the ordinary messages route.
   *
   * `running` is the registry's word, not the row's: a child the row still
   * calls running but no run is driving is reported as lost.
   */
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/subagents", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const grant = await resolveAccess(userId, request.params.id);
    // A sub-agent has no sub-agents of its own, and answering `[]` for one
    // would say its id is a thread's.
    if (!grant || grant.kind === "subagent") {
      reply.code(404);
      return { error: "Not found" };
    }
    // `server_now` is what lets a device time a child that is still running
    // from its real start: `started_at` is on this clock, not the device's.
    return {
      subagents: await listSubagents(request.params.id, (streamId) => getRun(streamId) !== undefined),
      server_now: Date.now(),
    };
  });

  /**
   * What this chat's permission checks run on for the person asking: their
   * own choice for it (null for none), and the setting it stands in front of,
   * whose null model is the run's own. Editors only, like acting on a check.
   */
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/permission-check", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const grant = await resolveAccess(userId, request.params.id);
    if (!grant || grant.kind === "subagent" || !atLeast(grant.role, "editor")) {
      reply.code(404);
      return { error: "Not found" };
    }
    const [choice, picks] = await Promise.all([storedChatPick(request.params.id, userId), loadReviewerPicks(userId)]);
    const { permissionCheckModel, permissionCheckEffort } = getInferenceSettings();
    const saved = picks.check.model
      ? picks.check
      : { model: permissionCheckModel, effort: picks.check.effort ?? permissionCheckEffort };
    return { choice, saved };
  });

  /** Sets that choice, or clears it with `choice: null`. It reaches a run
   * already going at its next check. */
  app.put<{ Params: { id: string }; Body: { choice?: unknown } | null }>(
    "/v1/conversations/:id/permission-check",
    async (request, reply) => {
      const userId = await authenticate(request, reply);
      const grant = await resolveAccess(userId, request.params.id);
      if (!grant || grant.kind === "subagent" || !atLeast(grant.role, "editor")) {
        reply.code(404);
        return { error: "Not found" };
      }
      const raw = request.body?.choice;
      if (raw === undefined || (raw !== null && typeof raw !== "object")) {
        reply.code(400);
        return { error: "choice must be {model, effort}, or null for your saved setting" };
      }
      const { model = null, effort = null } = (raw ?? {}) as { model?: unknown; effort?: unknown };
      if (effort !== null && !isThinkingLevel(effort)) {
        reply.code(400);
        return { error: `effort must be one of ${THINKING_LEVELS.join(", ")}, or null for the least the model allows` };
      }
      if (model !== null) {
        const refused = await reviewerModelRefusal(model, userId, "model");
        if (refused) {
          reply.code(400);
          return { error: refused };
        }
      }
      const pick = { model: model as string | null, effort };
      await saveChatPick(request.params.id, userId, pick.model === null && pick.effort === null ? null : pick);
      return { ok: true };
    },
  );

  /**
   * A conversation's progress reviews, in thread order: what its cards are
   * drawn from after a reload. Without their digests, which one read of a
   * review returns. A sub-agent's are its own conversation's, read by whoever
   * can read its parent (`hasRole` resolves a child through it).
   */
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/reviews", async (request, reply) => {
    const userId = await authenticate(request, reply);
    if (!(await hasRole(userId, request.params.id, "viewer"))) {
      reply.code(404);
      return { error: "Not found" };
    }
    return { reviews: await listRunReviews(request.params.id) };
  });

  /** One review in full, digest included, for its panel. The same 404 for a
   * review that is not this conversation's as for one that does not exist. */
  app.get<{ Params: { id: string; reviewId: string } }>("/v1/conversations/:id/reviews/:reviewId", async (request, reply) => {
    const userId = await authenticate(request, reply);
    const review = (await hasRole(userId, request.params.id, "viewer"))
      ? await getRunReview(request.params.id, request.params.reviewId)
      : null;
    if (!review) {
      reply.code(404);
      return { error: "Not found" };
    }
    return review;
  });

  // Get messages for conversation
  // The newest page, or the page older than `?before=` — see
  // conversations/history-page.ts for where pages are cut and why (#213).
  app.get<{ Params: { id: string }; Querystring: { before?: string } }>("/v1/conversations/:id/messages", async (request, reply) => {
    const userId = await authenticate(request, reply);
    // Viewer is enough: reading the thread is the whole point of a share.
    if (!(await hasRole(userId, request.params.id, "viewer"))) {
      reply.code(404);
      return { error: "Not found" };
    }
    let page: MessagePage;
    try {
      page = await loadMessagePage(request.params.id, { limit: MESSAGE_PAGE_SIZE, before: request.query.before });
    } catch (err) {
      if (!(err instanceof BadCursorError)) throw err;
      reply.code(400);
      return { error: "Unknown cursor" };
    }
    const { rows } = page;

    // No relation is declared between messages and usageRecords (messageId
    // carries no FK constraint), so join them by hand: one query for this
    // page's usage rows, keyed by messageId for an O(1) attach below.
    const usageRows = rows.length
      ? await db
          .select()
          .from(usageRecords)
          .where(
            and(
              eq(usageRecords.conversationId, request.params.id),
              inArray(usageRecords.messageId, rows.map((m) => m.id)),
            ),
          )
      : [];
    const usageByMessageId = new Map(usageRows.filter((u) => u.messageId).map((u) => [u.messageId, u]));

    const rowsWithUsage = rows.map((m) => {
      const u = usageByMessageId.get(m.id);
      return {
        ...m,
        // Viewers of a shared thread are not told where its other members are.
        content: contentForReader(m.content, m.authorUserId, userId),
        usage: u
          ? {
              inputTokens: u.inputTokens,
              cachedTokens: u.cachedTokens,
              reusableTokens: u.reusableTokens,
              outputTokens: u.outputTokens,
              ttftMs: u.ttftMs,
              promptMs: u.promptMs,
              predictMs: u.predictMs,
              totalMs: u.totalMs,
              promptTps: u.promptTps,
              predictedTps: u.predictedTps,
              draftTokens: u.draftTokens,
              draftAcceptedTokens: u.draftAcceptedTokens,
              contextBreakdown: (u.contextBreakdown as ContextBreakdown | null) ?? null,
            }
          : null,
      };
    });

    const msgs = rows.map((m) => ({ id: m.id, parent_id: m.parentId, deleted_at: m.deletedAt?.toISOString() ?? null }));
    const forks = detectForks(msgs);
    return { messages: rowsWithUsage, forks, hasMore: page.hasMore, before: page.before };
  });
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A rewind's refusal as a response: not found (the same for "not yours"),
 * busy, or a message that cannot be rewound to. Anything else is a fault. */
function rewindFailure(err: unknown, reply: { code(n: number): unknown }): { error: string; code?: string } {
  if (err instanceof NotFoundError) {
    reply.code(404);
    return { error: "Not found" };
  }
  if (err instanceof ConversationBusyError) {
    reply.code(409);
    return { error: "Stop the reply in progress first.", code: err.code };
  }
  if (err instanceof RewindError) {
    reply.code(400);
    return { error: err.message, code: err.code };
  }
  throw err;
}
