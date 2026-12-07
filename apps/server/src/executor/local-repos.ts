/**
 * The git clones in a user's machine's Loxaic folder, as the server tells the
 * chooser about them and checks a choice of one (agent/workspace.ts): each
 * with the GitHub repository its `origin` names. Asked of the machine every
 * time; nothing here is remembered.
 */
import { callExecutor, getExecutor } from "./registry.ts";
import { repoOfOrigin } from "./origin.ts";
import type { LocalRepo } from "./protocol.ts";

/** The machine reads a few small files per clone, but up to 50 clones on a
 * slow disk: more than the ordinary call deadline. */
const LIST_REPOS_TIMEOUT_MS = 30_000;

export interface LocalRepoView {
  path: string;
  /** `owner/name`, or null when its origin is not on GitHub. */
  repo: string | null;
  /** As the clone's config spells it, without credentials. */
  origin: string | null;
  branch: string | null;
}

/**
 * Null when the machine cannot say by design: offline, too old, or no Loxaic
 * folder. Throws when it was asked and failed to answer, which callers must
 * not read as "no clones".
 */
export async function listLocalRepos(executorId: string): Promise<LocalRepoView[] | null> {
  const executor = getExecutor(executorId);
  if (!executor?.defaultRoot || executor.capabilities.repos !== true) return null;
  const found = await callExecutor<LocalRepo[]>(executorId, "listRepos", { ref: executor.defaultRoot }, { timeoutMs: LIST_REPOS_TIMEOUT_MS });
  return found.map((r) => ({ path: r.path, origin: r.origin, branch: r.branch, repo: r.origin ? repoOfOrigin(r.origin) : null }));
}
