import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest, FastifyReply } from "fastify";
import { auth } from "../auth";
import { isBanned } from "./ban.ts";

type VerifiedSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

/**
 * A ban is only enforced when a session is *created* (better-auth's admin
 * plugin checks it in `session.create.before`); nothing re-checks it on the
 * read path. Its own ban endpoints delete the user's sessions, so a ban
 * applied through those takes effect at once — but a ban applied any other
 * way, notably the direct `UPDATE "user" SET banned = true` an operator would
 * reach for (the same shape as the role-promotion recovery path documented in
 * this directory's AGENTS.md), would otherwise never be enforced at all. The
 * predicate itself lives in ./ban.ts so the admin user list reports exactly
 * what is enforced.
 */
/**
 * A password reset (Admin → Users, or the reset-password CLI) sets
 * `must_change_password`, and until the user picks a new one they may do
 * nothing but that. Enforced here, beside the ban and for the same reason: every
 * HTTP route and every socket reaches a session through this file.
 *
 * What stays reachable is reachable by construction rather than by an
 * allowlist: routes/auth.ts (sign-in, sign-up, sign-out, session, token,
 * change-password) calls `auth.api.*` directly and never comes through here,
 * and /v1/config and /health are unauthenticated. So a flagged user can sign
 * in, learn who they are, change their password and sign out — exactly what the
 * client's forced-change screen needs — and every other request is refused
 * with a body the client can recognise.
 */
export const PASSWORD_CHANGE_REQUIRED = {
  error: "You must choose a new password before continuing.",
  code: "password_change_required",
} as const;

function mustChangePassword(user: VerifiedSession["user"]): boolean {
  return user.mustChangePassword === true;
}

/**
 * Bearer token → session, or null when the token is invalid, the user is
 * banned, or the user must change their password first.
 *
 * For WebSocket handlers, which have no `FastifyReply` to write a status onto
 * and close the socket with their own code instead. They previously called
 * `auth.api.getSession` directly, which meant a banned user kept every live
 * socket — including an interactive sandbox terminal — until the session
 * expired on its own.
 */
export async function resolveSessionFromToken(token: string): Promise<VerifiedSession | null> {
  const session = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
  if (!session || isBanned(session.user) || mustChangePassword(session.user)) return null;
  return session;
}

/**
 * Token → verified, non-banned session; otherwise sends the response and
 * throws.
 *
 * Every HTTP entry point below funnels through this, so the parts that must
 * stay identical — session lookup, ban enforcement, status codes — can't
 * drift apart as one of them gains a check the others don't. Only *where the
 * token comes from* is allowed to differ.
 */
async function verifyToken(
  token: string,
  reply: FastifyReply,
  opts: { allowPasswordChange?: boolean } = {},
): Promise<VerifiedSession> {
  const session = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
  if (!session) {
    reply.code(401).send({ error: "Invalid session" });
    throw new Error("Unauthorized");
  }
  if (isBanned(session.user)) {
    reply.code(403).send({ error: "Account suspended" });
    throw new Error("Forbidden");
  }
  // After the ban: a suspended account is told it is suspended, not invited
  // to choose a password it could not then use.
  if (!opts.allowPasswordChange && mustChangePassword(session.user)) {
    reply.code(403).send(PASSWORD_CHANGE_REQUIRED);
    throw new Error("Forbidden");
  }
  return session;
}

async function resolveSession(
  request: FastifyRequest,
  reply: FastifyReply,
  opts: { allowPasswordChange?: boolean } = {},
): Promise<VerifiedSession> {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    reply.code(401).send({ error: "Missing authorization header" });
    throw new Error("Unauthorized");
  }
  return await verifyToken(header.slice(7), reply, opts);
}

/**
 * Like {@link authenticate}, but lets through a user who must change their
 * password — for POST /api/auth/change-password, the one route whose whole
 * purpose is clearing that flag. A bad token is still 401 and a ban still 403.
 */
export async function authenticateForPasswordChange(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<VerifiedSession> {
  return await resolveSession(request, reply, { allowPasswordChange: true });
}

export async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<string> {
  const session = await resolveSession(request, reply);
  return session.user.id;
}

/** Like {@link authenticate}, also naming the session: for a decision that
 * depends on *which* of a person's sign-ins asked (agent/workspace.ts). */
export async function authenticateWithSession(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<{ userId: string; sessionId: string }> {
  const session = await resolveSession(request, reply);
  return { userId: session.user.id, sessionId: session.session.id };
}

/**
 * Like {@link authenticate}, but also accepts `?token=` — for URLs loaded by
 * `<img>`/`Image`, which can't set an Authorization header. Same precedent as
 * the WS routes' `/ws/chat?token=`.
 *
 * The header is still preferred when present; the query parameter is a
 * fallback, not an override, so a page that *can* set a header never has its
 * auth downgraded to one that leaks into logs and referrers.
 */
export async function authenticateHeaderOrQuery(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<string> {
  const header = request.headers.authorization;
  const token = header?.startsWith("Bearer ")
    ? header.slice(7)
    : (request.query as { token?: string }).token;
  if (!token) {
    reply.code(401).send({ error: "Missing authorization" });
    throw new Error("Unauthorized");
  }
  const session = await verifyToken(token, reply);
  return session.user.id;
}

/** Like {@link authenticate}, but also requires the session user to hold the
 * "admin" role (better-auth admin plugin) — used to gate server-level
 * settings (e.g. sandbox engine/mode) that affect every user. */
export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<string> {
  const session = await resolveSession(request, reply);
  if (session.user.role !== "admin") {
    reply.code(403).send({ error: "Admin access required" });
    throw new Error("Forbidden");
  }
  return session.user.id;
}

/** The header a device node's own in-process requests carry: node/service.ts
 * dispatches the allowlisted calls to the routes node/main.ts registers. */
export const NODE_CALLER_HEADER = "x-loxaic-node-caller";

/**
 * The authorizer for a device node's local-model routes (#371). They are
 * registered on a Fastify instance that never listens and are reached only
 * through `inject()` with a secret minted in that process, which never leaves
 * it. There is no user: the person asking is a user of the host, checked
 * there, and the node's database has no row for them — so the principal is
 * null.
 */
export function nodeCallerAuthorizer(secret: string) {
  const expected = Buffer.from(secret);
  return (request: FastifyRequest, reply: FastifyReply): Promise<string | null> => {
    const got = request.headers[NODE_CALLER_HEADER];
    const given = Buffer.from(typeof got === "string" ? got : "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      reply.code(401).send({ error: "Unauthorized" });
      return Promise.reject(new Error("Unauthorized"));
    }
    return Promise.resolve(null);
  };
}
