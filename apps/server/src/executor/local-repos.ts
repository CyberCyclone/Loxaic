/**
 * The git clones in a user's machine's Loxaic folder, as the server tells the
 * chooser about them and checks a choice of one (agent/workspace.ts): each
 * with the GitHub repository its `origin` names. Asked of the machine every
 * time; nothing here is remembered.
 */
import { callExecutor, getExecutor } from "./registry.ts";
import { repoOfOrigin } from "./origin.ts";
import type { LocalRepo } from "./protocol.ts";

export interface LocalRepoView {
  path: string;
  /** `owner/name`, or null when its origin is not on GitHub. */
  repo: string | null;
  /** As the clone's origin spells it: what a reused folder records. */
  origin: string | null;
  branch: string | null;
  changes: number;
}

/** Null when the machine cannot say: offline, too old, or no Loxaic folder. */
export async function listLocalRepos(executorId: string): Promise<LocalRepoView[] | null> {
  const executor = getExecutor(executorId);
  if (!executor?.defaultRoot || executor.capabilities.repos !== true) return null;
  const found = await callExecutor<LocalRepo[]>(executorId, "listRepos", { ref: executor.defaultRoot });
  return found.map((r) => ({ ...r, repo: r.origin ? repoOfOrigin(r.origin) : null }));
}
