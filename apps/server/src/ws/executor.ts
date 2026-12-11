/**
 * `/ws/executor?token=` — where a desktop app's local executor connects so
 * its user's `local` workspaces can run on that machine.
 *
 * Authenticated exactly like the other sockets (auth/middleware.ts's
 * `resolveSessionFromToken`, ban check included), and then *re-checked on a
 * timer*: an executor holds a long-lived socket that runs commands, and a
 * user banned mid-session must lose it rather than keep it until the token
 * expires. The first frame must be a `hello`; anything else, or nothing
 * within a few seconds, closes the socket. After that the executor sends
 * `result`s, `roots` updates and its desktop's node switch (`node`), and the
 * server sends `call`s through the registry — this handler never interprets
 * a call itself.
 */
import type { FastifyInstance } from "fastify";
import { resolveSessionFromToken } from "../auth/middleware";
import {
  handleExecutorResult,
  handleExecutorTerminalMessage,
  registerExecutor,
  updateExecutorNode,
  updateExecutorRoots,
} from "../executor/registry.ts";
import {
  EXECUTOR_PROTOCOL_VERSION,
  parseNodeControl,
  type ExecutorToServer,
  type HelloMessage,
} from "../executor/protocol.ts";

/** Minimal shape of the underlying `ws` socket we actually touch — see
 * ws/agent.ts for why this is declared here. */
interface WsConnection {
  readonly readyState: number;
  readonly OPEN: number;
  pause(): void;
  resume(): void;
  close(code?: number, reason?: string): void;
  send(data: string): void;
  on(event: "message", listener: (data: Buffer) => void): void;
  on(event: "close", listener: () => void): void;
}

const HELLO_DEADLINE_MS = 10_000;
const SESSION_RECHECK_MS = 60_000;
const MAX_ROOTS = 200;
const MAX_ROOT_LENGTH = 4096;

/** An executor id is the desktop's instanceId (a UUID) — but it is also the
 * prefix of every executor sandbox's persisted ref, split on the first ':',
 * so a colon is the one character it must never contain. */
const EXECUTOR_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Global, for `replace`; never `.test()` this one — a `g` regex is stateful
 * and a rejected test leaves `lastIndex` mid-string for the next call. */
// eslint-disable-next-line no-control-regex -- stripping them is the point.
const CONTROL_RE = /[\x00-\x1f\x7f]/g;
// eslint-disable-next-line no-control-regex -- refusing them is the point.
const HAS_CONTROL_RE = /[\x00-\x1f\x7f]/;

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(CONTROL_RE, "").trim().slice(0, 64);
  return name.length > 0 ? name : null;
}

/** Roots are advisory on the server (the executor is the authority), but a
 * malformed list is still a protocol error, and the length caps keep a
 * misbehaving client from filling memory with a single frame. */
export function validateRoots(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ROOTS) return null;
  const out: string[] = [];
  for (const r of raw) {
    if (typeof r !== "string" || r.length === 0 || r.length > MAX_ROOT_LENGTH) return null;
    if (HAS_CONTROL_RE.test(r)) return null;
    out.push(r);
  }
  return out;
}

function validateHello(raw: ExecutorToServer): HelloMessage | null {
  if (raw.type !== "hello") return null;
  if (raw.version !== EXECUTOR_PROTOCOL_VERSION) return null;
  if (typeof raw.executorId !== "string" || !EXECUTOR_ID_RE.test(raw.executorId)) return null;
  const name = cleanName(raw.name);
  if (!name) return null;
  if (typeof raw.platform !== "string" || raw.platform.length === 0 || raw.platform.length > 32) return null;
  const caps = raw.capabilities as Partial<HelloMessage["capabilities"]> | undefined;
  if (!caps || typeof caps.direct !== "boolean" || typeof caps.container !== "boolean") return null;
  const roots = validateRoots(raw.roots);
  if (!roots) return null;
  // Only one of the roots it announced; anything else is dropped.
  const defaultRoot = typeof raw.defaultRoot === "string" && roots.includes(raw.defaultRoot) ? raw.defaultRoot : undefined;
  // Optional, and a malformed one is dropped rather than fatal: without it
  // the machine just isn't offered the remote switch.
  const node = parseNodeControl(raw.node);
  return {
    type: "hello",
    version: raw.version,
    executorId: raw.executorId,
    name,
    platform: raw.platform,
    // The newer flags are optional: an older executor still connects, and
    // absent reads as "unknown" (shell: yes; files: read with awk and rg).
    capabilities: {
      direct: caps.direct,
      container: caps.container,
      ...(typeof caps.shell === "boolean" ? { shell: caps.shell } : {}),
      ...(typeof caps.files === "boolean" ? { files: caps.files } : {}),
      ...(typeof caps.makeDir === "boolean" ? { makeDir: caps.makeDir } : {}),
      ...(typeof caps.repos === "boolean" ? { repos: caps.repos } : {}),
      ...(typeof caps.storage === "boolean" ? { storage: caps.storage } : {}),
    },
    roots,
    ...(defaultRoot ? { defaultRoot } : {}),
    ...(node ? { node } : {}),
  };
}

export function executorWsHandler(app: FastifyInstance) {
  app.get("/ws/executor", { websocket: true }, async (socket: WsConnection, request) => {
    // See ws/chat.ts for why this must happen before the async auth check.
    socket.pause();

    // A close on a *paused* socket never finishes: the close handshake needs
    // the peer's answering frame read, and nothing is reading. The client
    // then sits in CLOSING until its own timeout (30s in `ws`), which is
    // exactly how the executor would behave on a bad token — so resume first.
    const reject = (code: number, reason: string) => {
      socket.resume();
      socket.close(code, reason);
    };

    const url = new URL(request.url, `http://${request.headers.host ?? ""}`);
    const token = url.searchParams.get("token");
    if (!token) {
      reject(4001, "Missing token");
      return;
    }
    const session = await resolveSessionFromToken(token);
    if (!session) {
      reject(4001, "Invalid session");
      return;
    }
    const userId = session.user.id;

    let unregister: (() => void) | null = null;
    let executorId: string | null = null;

    const helloTimer = setTimeout(() => {
      if (!unregister) socket.close(4002, "Expected hello");
    }, HELLO_DEADLINE_MS);

    // The token was valid at connect time; keep it that way. A session that
    // has since been revoked or banned drops the executor within a minute,
    // and its in-flight calls fail rather than complete on a dead session.
    const recheck = setInterval(() => {
      void resolveSessionFromToken(token)
        .then((fresh) => {
          if (fresh?.user.id !== userId) socket.close(4001, "Session expired");
        })
        // Failing to *ask* whether the session is still valid is not evidence
        // that it is not — the next tick asks again. Left unhandled, a
        // database blip while any executor was connected was an unhandled
        // rejection, which terminates the process.
        .catch(() => undefined);
    }, SESSION_RECHECK_MS);

    socket.on("message", (raw: Buffer) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        socket.close(4002, "Invalid JSON");
        return;
      }
      // `JSON.parse("null")` succeeds. Dereferencing `.type` on it — or on
      // any scalar — threw synchronously inside this listener, which the
      // parse guard above does not cover, and an exception out of an
      // EventEmitter listener is an uncaughtException: one frame from any
      // authenticated client took the whole server down.
      if (typeof parsed !== "object" || parsed === null) {
        socket.close(4002, "Invalid message");
        return;
      }
      const msg = parsed as ExecutorToServer;

      if (!unregister) {
        const hello = validateHello(msg);
        if (!hello) {
          socket.close(4002, "Expected a valid hello");
          return;
        }
        clearTimeout(helloTimer);
        const registered = registerExecutor({
          executorId: hello.executorId,
          userId,
          name: hello.name,
          platform: hello.platform,
          capabilities: hello.capabilities,
          roots: hello.roots,
          defaultRoot: hello.defaultRoot ?? null,
          sessionId: session.session.id,
          node: hello.node ?? null,
          send: (message) => {
            if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
          },
          close: (code, reason) => { socket.close(code, reason); },
        });
        // Refused: the id belongs to another user's machine. The registry has
        // already closed this socket with its own code; nothing is welcomed.
        if (!registered) return;
        unregister = registered;
        executorId = hello.executorId;
        socket.send(JSON.stringify({ type: "welcome" }));
        return;
      }

      if (msg.type === "roots") {
        const roots = validateRoots(msg.roots);
        // Absent (an older executor) leaves it as it was; anything said that
        // is not one of the new roots clears it.
        const defaultRoot =
          msg.defaultRoot === undefined
            ? undefined
            : typeof msg.defaultRoot === "string" && roots?.includes(msg.defaultRoot)
              ? msg.defaultRoot
              : null;
        if (roots && executorId) updateExecutorRoots(executorId, roots, defaultRoot);
      } else if (msg.type === "node") {
        const node = parseNodeControl(msg);
        if (node && executorId) updateExecutorNode(executorId, node);
      } else if (msg.type === "result") {
        if (executorId && typeof msg.id === "string") handleExecutorResult(executorId, msg);
      } else if (msg.type === "terminal.data" || msg.type === "terminal.exit") {
        if (executorId && typeof msg.terminalId === "string") handleExecutorTerminalMessage(executorId, msg);
      }
      // A second hello, or an unknown type, is ignored rather than fatal.
    });

    socket.on("close", () => {
      clearTimeout(helloTimer);
      clearInterval(recheck);
      unregister?.();
    });

    socket.resume();
  });
}
