import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * What the local executor is allowed to touch, and who it says it is.
 *
 * `<dataDir>/executor-roots.json` holds the folders the user chose through
 * the native directory dialog — the *only* way a path gets in here. The
 * renderer cannot write it (there is no IPC that takes a path to add), and
 * neither can the server: the executor reads this file and enforces it on
 * every call, so a hostile host's file reads and writes outside them are
 * refused (apps/server/src/executor/service.ts). The roots bound file verbs
 * and where a command starts, not what a direct workspace's `exec` can run. 0600, like secrets.json —
 * not secret, but it is the list of what an agent may read and write.
 *
 * The executor id is the desktop's `instanceId` whenever the install has a
 * config.json; this file's fallback only exists for a launch that was told
 * where to point by env or flags and never wrote one (the e2e harness, a
 * `--remote` launch). Minted once and kept, so a `local` workspace created
 * against this machine keeps resolving to it.
 */
export function rootsPath(dataDir) {
  return path.join(dataDir, "executor-roots.json");
}

export function loadRoots(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(rootsPath(dataDir), "utf8"));
    if (!Array.isArray(parsed.roots)) return [];
    return parsed.roots.filter((r) => typeof r === "string" && path.isAbsolute(r));
  } catch {
    return [];
  }
}

/** The whole file, or an empty one. Its other keys (the default folder, the
 * "new agents here" switch) survive every write of the roots. */
function readStore(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(rootsPath(dataDir), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(dataDir, store) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(rootsPath(dataDir), JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
}

function saveRoots(dataDir, roots) {
  writeStore(dataDir, { ...readStore(dataDir), roots });
  return roots;
}

/**
 * The desktop's own folder for agents, `~/<productName>` (`~/Loxaic`): made
 * and approved by the main process itself, once. The one folder outside the
 * native dialog that becomes a root, and only this one path, chosen here
 * rather than by the renderer or a server. Removing it from the list is
 * respected: it is never added back.
 */
export function ensureDefaultFolder(dataDir, { home, productName }) {
  const store = readStore(dataDir);
  if (store.defaultFolderSeeded === true) return loadDefaultFolder(dataDir);
  if (typeof home !== "string" || !path.isAbsolute(home)) throw new Error("the default folder needs an absolute home directory");
  const dir = path.join(home, productName);
  mkdirSync(dir, { recursive: true });
  const roots = loadRoots(dataDir);
  writeStore(dataDir, {
    ...store,
    roots: roots.includes(dir) ? roots : [...roots, dir],
    defaultFolder: dir,
    defaultFolderSeeded: true,
  });
  return dir;
}

/**
 * A seeder for the default folder that stops asking once it has worked, and
 * only then: a failure (home not mounted yet, a permission refused) is tried
 * again on the next call instead of leaving the switch off until a restart.
 */
export function defaultFolderSeeder(seed, warn = () => {}) {
  let done = false;
  return () => {
    if (done) return;
    try {
      seed();
      done = true;
    } catch (err) {
      warn(err);
    }
  };
}

/** The default folder while it is still a root; null once removed. */
export function loadDefaultFolder(dataDir) {
  const folder = readStore(dataDir).defaultFolder;
  return typeof folder === "string" && loadRoots(dataDir).includes(folder) ? folder : null;
}

/** Whether a new agent conversation on this desktop starts on this computer. On by default. */
export function loadNewAgentsHere(dataDir) {
  return readStore(dataDir).newAgentsHere !== false;
}

export function setNewAgentsHere(dataDir, on) {
  writeStore(dataDir, { ...readStore(dataDir), newAgentsHere: on === true });
}

/** Adds an absolute directory, once. Anything else is refused rather than
 * normalised: a relative path here would resolve against whatever the
 * executor's cwd happens to be. */
export function addRoot(dataDir, dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) {
    throw new Error("a root must be an absolute path");
  }
  const roots = loadRoots(dataDir);
  if (roots.includes(dir)) return roots;
  return saveRoots(dataDir, [...roots, dir]);
}

/** Removes a directory that is currently a root; a no-op for anything else. */
export function removeRoot(dataDir, dir) {
  const roots = loadRoots(dataDir);
  if (!roots.includes(dir)) return roots;
  return saveRoots(dataDir, roots.filter((r) => r !== dir));
}

export function loadOrCreateExecutorId(dataDir) {
  const file = path.join(dataDir, "executor.json");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed.id === "string" && parsed.id) return parsed.id;
  } catch {
    // fall through: create
  }
  const id = randomUUID();
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, JSON.stringify({ id }, null, 2) + "\n", { mode: 0o600 });
  return id;
}
