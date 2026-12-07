/**
 * Which MCP servers run a command on the host, and who may have one.
 *
 * A custom stdio server is a command the server spawns as its own OS user,
 * with no sandbox: on a shared host that is every user's files, the database
 * credentials in its environment's reach, and the network. So whether one may
 * run is the host's decision, made by an administrator, not a per-user
 * preference. An HTTP server runs somewhere else and stays per-user. A catalog
 * server's launch comes from the catalog, never the row, so it stays per-user
 * too, with a child environment that holds only what the catalog declares
 * (`catalogChildSecrets`) — a row's own `env` could otherwise carry
 * `NODE_OPTIONS` into it.
 *
 * Decided again at every connect and on every reuse of a cached connection
 * (`client-manager.ts`), so an owner who is no longer an admin stops running
 * commands at their next tool call rather than at the next restart.
 */

export type HostCommandPolicy = "allowed" | "admin_required";

export const ADMIN_REQUIRED_CODE = "admin_required";

export const ADMIN_REQUIRED_MESSAGE =
  "This server runs a command on the host, which only an administrator can allow.";

/** Whether this row starts a command of its owner's choosing on the host. */
export function runsHostCommand(row: { transport: string; builtinKey: string | null }): boolean {
  return row.transport === "stdio" && !row.builtinKey;
}

export function stdioPolicy(
  row: { transport: string; builtinKey: string | null },
  ownerIsAdmin: boolean,
): HostCommandPolicy {
  return runsHostCommand(row) && !ownerIsAdmin ? "admin_required" : "allowed";
}

export class McpAdminRequiredError extends Error {
  readonly code = ADMIN_REQUIRED_CODE;

  constructor(serverName: string) {
    super(`MCP server "${serverName}" is off: ${ADMIN_REQUIRED_MESSAGE}`);
    this.name = "McpAdminRequiredError";
  }
}

/** The secrets a catalog server's child is given: only the ones its entry
 * declares, whatever else the row holds. */
export function catalogChildSecrets(
  secrets: Record<string, string>,
  declared: readonly { env: string }[],
): Record<string, string> {
  const allowed = new Set(declared.map((k) => k.env));
  return Object.fromEntries(Object.entries(secrets).filter(([key]) => allowed.has(key)));
}
