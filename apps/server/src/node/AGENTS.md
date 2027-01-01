# apps/server/src/node

A device node (#371): `main.ts` is a tsup entry (`dist/node.js`) that a desktop in client mode runs to offer its own llama.cpp models to its host over `/ws/node`. `protocol.ts` is shared with the host side (`devices/registry.ts`, `ws/node.ts`). Rules here cover the trust boundary.

## The node does not trust the host

- Every `complete` call goes through `checkCompleteParams` (`complete.ts`): bare ids only (never `slug::` or `"default"`), images as `data:image/` URLs only, thinking fields limited to `THINKING_KEYS`, and no `conversationId` or `slotId` (no saved KV caches on device models).
- Every `admin` call goes through `checkAdminRequest` (`admin-allowlist.ts`): exact `METHOD path` matches and a per-route list of body keys. Never allow custom runtimes, `extraOptions`, `hfToken` or `contextStages` over the tunnel; add a route only if nothing in it becomes a process argument, a binary, a credential, or a path.
- The node sets `LLAMA_CUSTOM_RUNTIMES=off` for itself; keep it.
- Admin routes run on a Fastify instance that never listens, behind `nodeCallerAuthorizer` with a secret minted per process. The one listener is `/health` on loopback.

## Process

- The session token arrives on stdin, first line only; never env, argv, logs or disk.
- Exit on close 4001 (session) or 4004 (version); reconnect with backoff otherwise.
- Give a socket up after `nodeSilenceLimitMs` with no frame from the host, armed from the dial, with `terminate()` (never `close()`, which waits on a dead path). Take the interval from the welcome's `pingMs` through `welcomePingMs`, else `NODE_PING_MS_DEFAULT` (never the node's own env); the host must keep sending it, capped at `NODE_PING_MS_MAX` as the node caps it.
- Count bytes on the raw socket as hearing from the host, and answer them with a pong (after the welcome, at most every `pingMs / 3`): a large call can take longer to arrive than the heartbeat. Attach that listener on `open`, never on `upgrade`.
- Never `registerHost` or start the server's reapers: a node is not a member of the host's cluster.
- `__tests__/isolation.test.ts`: the graph must not reach the server entry, `ws/` or any route but `admin-local-models.ts`.

## Protocol

- A binary frame is a gzipped call, sent only to a node whose hello lists `encodings: ["gzip"]`; inflate it with `maxOutputLength: NODE_MAX_FRAME_BYTES`, synchronously so a `cancel` never overtakes its call, and ignore any other binary frame.
- The hello's `toolArgs` says this node sends `tool_args` events; the host times silence by it (`devices/AGENTS.md`).
- Send a new completion option as its own top-level field of `CompleteParams` (`thinkingBudget`): an older node ignores that, and refuses a field it does not know inside `thinking`.
- Bump `NODE_PROTOCOL_VERSION` for any change an older peer would misread, `StreamEvent` (inference/provider.ts) included: its events cross the socket as they are.
