import { describe, expect, it } from "vitest";
import type { LocalFolder } from "../../executor/protocol.ts";
import { classifyStorage, cleanupTargets, findEntry, keptBecause, relativeTo } from "../storage-plan.ts";

const REAL = "/private/var/me/Loxaic";
const ANNOUNCED = "/var/me/Loxaic";
const roots = [REAL, ANNOUNCED];

const CLONE = "2026-12-01-clone001";
const PLAIN = "2026-12-02-plain002";
const WT1 = "2026-12-03-wtree001";
const WT2 = "2026-12-04-wtree002";

function f(name: string, parent = REAL, worktrees: LocalFolder[] = [], origin: string | null = null, branch: string | null = null): LocalFolder {
  return { name, path: `${parent}/${name}`, git: true, origin, branch, mtimeMs: 1, sizeBytes: 10, worktrees };
}

const listing = (): LocalFolder[] => [
  f(CLONE, REAL, [f(WT1, `${REAL}/${CLONE}/.loxaic/worktrees`), f(WT2, `${REAL}/${CLONE}/.loxaic/worktrees`)]),
  f(PLAIN),
  f("my-own-clone", REAL, [f(WT1, `${REAL}/my-own-clone/.loxaic/worktrees`)]),
  f("notes"),
];

describe("relativeTo", () => {
  it("matches a path under either spelling of the Loxaic folder, and nothing else", () => {
    expect(relativeTo(roots, `${REAL}/a/b`)).toBe("a/b");
    expect(relativeTo(roots, `${ANNOUNCED}/a`)).toBe("a");
    expect(relativeTo(roots, REAL)).toBe("");
    expect(relativeTo(roots, `${REAL}-other/a`)).toBeNull();
    expect(relativeTo(roots, "/elsewhere/a")).toBeNull();
  });
});

describe("classifyStorage", () => {
  it("names the chats using each folder, a clone's worktrees' chats included, whichever spelling they were made with", () => {
    const entries = classifyStorage(
      listing(),
      [
        { conversationId: "c1", title: "Worktree chat", path: `${REAL}/${CLONE}/.loxaic/worktrees/${WT1}` },
        // A new folder's workspace is named from the folder as announced.
        { conversationId: "c2", title: "Folder chat", path: `${ANNOUNCED}/${PLAIN}` },
        { conversationId: "c3", title: "Elsewhere", path: "/Users/me/code/thing" },
      ],
      roots,
    );
    const [clone, plain, mine, notes] = entries;
    expect(clone.usedBy).toEqual([{ conversationId: "c1", title: "Worktree chat" }]);
    expect(clone.abandoned).toBe(false);
    expect(clone.worktrees.map((w) => [w.name, w.abandoned, w.kind])).toEqual([
      [WT1, false, "worktree"],
      [WT2, true, "worktree"],
    ]);
    expect(plain).toMatchObject({ abandoned: false, usedBy: [{ conversationId: "c2" }], kind: "folder" });
    expect(mine).toMatchObject({ madeByLoxaic: false, abandoned: true });
    expect(mine.worktrees[0]).toMatchObject({ madeByLoxaic: true, abandoned: true });
    expect(notes).toMatchObject({ madeByLoxaic: false, abandoned: true });
  });

  it("does not take a folder whose name only starts with another's as inside it", () => {
    const [clone] = classifyStorage([f(CLONE)], [{ conversationId: "c", title: "t", path: `${REAL}/${CLONE}-x` }], roots);
    expect(clone.abandoned).toBe(true);
  });
});

describe("what a folder holds", () => {
  it("names the GitHub repository of a clone and its worktrees, and keeps any other origin as written", () => {
    const [clone, other, plain] = classifyStorage(
      [
        f(CLONE, REAL, [f(WT1, `${REAL}/${CLONE}/.loxaic/worktrees`, [], "git@github.com:octo/app.git", "loxaic/fix")], "https://github.com/octo/app.git", "main"),
        f("elsewhere", REAL, [], "https://gitlab.example/team/thing.git", "dev"),
        { ...f(PLAIN), git: false },
      ],
      [],
      roots,
    );
    expect(clone).toMatchObject({ repo: "octo/app", branch: "main" });
    expect(clone.worktrees[0]).toMatchObject({ repo: "octo/app", branch: "loxaic/fix" });
    expect(other).toMatchObject({ repo: null, origin: "https://gitlab.example/team/thing.git", branch: "dev" });
    expect(plain).toMatchObject({ repo: null, origin: null, branch: null });
  });
});

describe("cleanupTargets", () => {
  const entries = () =>
    classifyStorage(listing(), [{ conversationId: "c1", title: "t", path: `${REAL}/${CLONE}/.loxaic/worktrees/${WT1}` }], roots);

  it("abandoned: what Loxaic made and no chat uses; a worktree apart only when its folder stays", () => {
    expect(cleanupTargets(entries(), "abandoned").map((e) => e.path)).toEqual([
      `${REAL}/${CLONE}/.loxaic/worktrees/${WT2}`,
      `${REAL}/${PLAIN}`,
      `${REAL}/my-own-clone/.loxaic/worktrees/${WT1}`,
    ]);
  });

  it("all: everything Loxaic made, in use or not, a removed folder's worktrees with it; never the person's own folders", () => {
    expect(cleanupTargets(entries(), "all").map((e) => e.path)).toEqual([
      `${REAL}/${CLONE}`,
      `${REAL}/${PLAIN}`,
      `${REAL}/my-own-clone/.loxaic/worktrees/${WT1}`,
    ]);
  });
});

describe("findEntry and keptBecause", () => {
  it("finds a worktree by its path", () => {
    expect(findEntry(classifyStorage(listing(), [], roots), `${REAL}/${CLONE}/.loxaic/worktrees/${WT2}`)?.name).toBe(WT2);
    expect(findEntry(classifyStorage(listing(), [], roots), `${REAL}/nope`)).toBeNull();
  });

  it("says why each kind of work keeps a folder", () => {
    expect(keptBecause({ work: "uncommitted" })).toMatch(/not committed/);
    expect(keptBecause({ work: "unpushed" })).toMatch(/not on GitHub/);
    expect(keptBecause({ work: "notGit" })).toMatch(/not in git/);
    expect(keptBecause({ work: "unknown", detail: "its git config sets core.fsmonitor" })).toBe("Couldn't check it for work: its git config sets core.fsmonitor.");
  });
});
