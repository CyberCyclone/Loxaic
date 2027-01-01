# apps/server/src/devices

The host's side of devices as model providers (#371): the `devices` table (`store.ts`), the connected nodes (`registry.ts`), and the pure rules (`policy.ts`). The socket is `ws/node.ts`; the node itself is `../node/`.

## Identity and visibility

- A device row is keyed by (user, `instanceId`); never look one up by `instanceId` alone (it is not a secret).
- `canUseDevice` is the only visibility rule: the owner, or everyone when `shared`, and nobody when `adminDisabled`.
- `canManageDevice` is the only rule for managing a device's models through the host: its owner, never an admin.
- Only a desktop's owner may turn its "Run models" on or off from another device (`/v1/devices/desktops`, over the executor's socket); an admin's only switch is `adminDisabled`.
- An admin may switch a device off or stop it being shared, never share it.
- Another user's device answers exactly as a missing one (404, same body).

## What a device says is a claim

- Pass every model list through `sanitizeNodeModels` before it is stored, listed or routed to; other users read its strings once the device is shared.
- Device slugs share the namespace of `inference_providers.slug`: allocate under `withSlugLock` (`inference/slugs.ts`) and never change one.

## Calls

- Every call on a node fails as soon as its socket closes or its heartbeat is missed (`failPending`); never add a call that waits on anything else to find out.
- A `complete` call also ends after `inferenceSilenceMs()` without a chunk: a node answers pings whatever its model is doing. Four times that where a tool call being written would not be heard (tools, and no `reportToolArgs` or no `toolArgs` in the node's hello): it is silent for all of a long file. It fails as itself, never as an AbortError, which reads as a person's Stop.
