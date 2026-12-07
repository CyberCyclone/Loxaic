/**
 * Whether a conversation's commands run somewhere that truly contains them —
 * the one fact auto mode needs to decide between running a command unasked
 * and sending it to the permission check (bash/policy.ts).
 *
 * Isolated means a server container with no network: its worst outcome is a
 * wrecked, disposable directory. Everything else is not:
 * - a networked container (and every GitHub workspace, which needs the
 *   network to clone) can send the workspace anywhere;
 * - a host-mode sandbox has no isolation at all;
 * - a local workspace runs on the person's own machine, directly or in a
 *   container that always has the network.
 *
 * Judged from the sandbox row when there is one — its network is fixed for
 * its life — and otherwise from what the next sandbox would get.
 */
import { and, db, desc, eq, ne } from "@loxaic/db";
import { sandboxes } from "@loxaic/db/schema";
import type { Workspace } from "@loxaic/types";
import { loadWorkspace } from "../agent/workspace.ts";
import { getSandboxMode } from "../sandbox/provider.ts";
import { getSandboxSettings } from "../settings.ts";
import { CONTAINER_WORKDIR } from "../sandbox/container-engine.ts";
import { isDrivePath, isGitSegment, isParentSegment, msysToDrive } from "../executor/paths.ts";

export interface Isolation {
  isolated: boolean;
  /** Where the workspace's own files are, as absolute paths a tool might name.
   * A write anywhere else is checked in auto mode outside isolation. Empty
   * when not known ahead of the sandbox (host mode). */
  roots: string[];
  /** Where commands run, in a few words for the permission check: a fact
   * about the environment, never about what the run is for. */
  where: string;
}

/** Commands run on the server itself. Also what a run assumes when its
 * isolation cannot be read. */
export const WHERE_HOST = "directly on the server's own machine, with no sandbox";

/** Where a `web_fetch` happens, whatever the conversation's sandbox: the
 * server makes the request itself (agent/executor.ts), with the internet. */
export const WHERE_FETCH = "from the server itself, with internet access, whatever sandbox the run's commands use";

function withWhere(isolated: boolean, roots: string[]): Isolation {
  return { isolated, roots, where: isolated ? "a server container with no network access" : "a server container with network access" };
}

export async function isolationFor(conversationId: string): Promise<Isolation> {
  const workspace: Workspace = (await loadWorkspace(conversationId).catch(() => null))?.workspace ?? { kind: "scratch" };
  if (workspace.kind === "local") {
    return workspace.isolation === "container"
      ? { isolated: false, roots: [CONTAINER_WORKDIR], where: "a container with network access on the person's own computer" }
      : { isolated: false, roots: [workspace.path], where: "directly on the person's own computer, with no sandbox" };
  }
  const mode = getSandboxMode();
  if (mode === "off") return { isolated: false, roots: [], where: WHERE_HOST };
  // A sandbox row keeps its provider and network for life, and is reattached
  // by its own kind whatever the mode is now (agent/sandbox-manager.ts): a
  // host row made before a switch to container mode still runs commands on
  // the server itself, and a container row outlives a switch to host mode.
  const row = await db.query.sandboxes
    .findFirst({
      where: and(eq(sandboxes.conversationId, conversationId), ne(sandboxes.status, "destroyed")),
      orderBy: desc(sandboxes.createdAt),
      columns: { provider: true, limits: true },
    })
    .catch(() => undefined);
  if ((row?.provider ?? mode) !== "container") return { isolated: false, roots: [], where: WHERE_HOST };
  const roots = [CONTAINER_WORKDIR];
  if (workspace.kind === "github") return { isolated: false, roots, where: "a server container with network access, holding a clone of a GitHub repository" };
  const network = row ? (row.limits as { network?: unknown } | null)?.network !== false : getSandboxSettings().allowNetwork;
  return withWhere(!network, roots);
}

/**
 * Whether a file write in auto mode outside isolation should be checked like a
 * command: anything in `.git` (hooks, config: a later `git status` would run
 * what was planted there), outside the workspace (a home directory's dotfiles
 * and `~/.local/bin` change what every later command runs), or named in a way
 * that can't be placed (`~`, `..`).
 *
 * Segments are read as Windows would read them on every machine (a stricter
 * reading only asks more often): split on `\` as well as `/`, any case, an
 * NTFS stream suffix (`.git::$INDEX_ALLOCATION`) and trailing dots and spaces
 * dropped, and the 8.3 short name `GIT~1` taken for `.git`. On Windows each
 * of those reaches the real `.git`, and `resolvePath` accepts them.
 */
export function isSensitiveWrite(path: string, roots: readonly string[]): boolean {
  const segments = path.split(/[\\/]/);
  if (path.startsWith("~") || segments.some(isParentSegment) || segments.some(isGitSegment)) return true;
  // A Windows machine's paths are drive paths (`C:/…`, executor/paths.ts),
  // compared without regard to case, as its filesystem does. A path to one
  // is taken in each form `resolvePath` takes: `C:\x`, `c:/x`, `/c/x`.
  if (roots.some(isDrivePath) || isDrivePath(path)) {
    const slashed = path.replace(/\\/g, "/");
    const p = (msysToDrive(slashed) ?? slashed).toLowerCase();
    // Relative: under the workdir, and `..` was caught above. Anything else
    // that is not a drive path (`/x`, `C:x`, `//host/share`) is refused by
    // `resolvePath`; asking about it costs nothing.
    if (!isDrivePath(p)) return p.startsWith("/") || /^[a-z]:/.test(p);
    return !roots.some((root) => {
      const r = root.replace(/\/+$/, "").toLowerCase();
      return p === r || p.startsWith(`${r}/`);
    });
  }
  if (!path.startsWith("/")) return false;
  return !roots.some((root) => path === root || path.startsWith(`${root.replace(/\/+$/, "")}/`));
}
