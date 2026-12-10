import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { v4 as uuid } from "uuid";
import { db, eq } from "@loxaic/db";
import { githubConnections, user } from "@loxaic/db/schema";
import { upsertConnection } from "../../github/connection.ts";
import {
  describeWorkspace,
  effectiveWorkspace,
  isUnderAnnouncedRoot,
  isValidBranchName,
  parseWorkspaceInput,
  WorkspaceError,
} from "../workspace.ts";
import { __resetExecutorsForTest, handleExecutorResult, registerExecutor } from "../../executor/registry.ts";
import type { ServerToExecutor } from "../../executor/protocol.ts";

process.env.MCP_ENCRYPTION_KEY ??= "workspace-test-key";

/**
 * What a client may say about a workspace, and what the server refuses to
 * take its word for. The github case is the one that matters: `cloneUrl`
 * must come from GitHub's own answer, never from the request — a client that
 * could name the clone URL could point the agent's checkout anywhere.
 */
const userId = `test-workspace-${uuid()}`;
let mock: Server;

beforeAll(async () => {
  mock = createServer((req, res) => {
    const url = req.url ?? "";
    res.setHeader("content-type", "application/json");
    if (url === "/user") {
      res.end(JSON.stringify({ login: "octo", name: "Octo", email: null }));
    } else if (url === "/repos/octo/notarepo") {
      // A 200 whose body is not a repository — the shape a `/repos/../user`
      // lookup used to come back with.
      res.end(JSON.stringify({ login: "octo" }));
    } else if (url === "/repos/octo/real") {
      res.end(
        JSON.stringify({
          id: 1,
          full_name: "octo/real",
          private: false,
          default_branch: "trunk",
          clone_url: "https://github.example/octo/real.git",
        }),
      );
    } else if (url === "/repos/octo/real/branches/trunk") {
      // The workspace pre-flight asks for the base branch by name, because
      // that single call is the one thing that proves `Contents: read` before
      // a clone is attempted. Without this route every github case here would
      // now be refused for a branch the fixture does have.
      res.end(JSON.stringify({ name: "trunk" }));
    } else if (url === "/repos/octo/forbidden") {
      // Visible on `Metadata: read` alone — the exact trap: the repo resolves
      // perfectly well and its contents are refused.
      res.end(
        JSON.stringify({
          id: 2,
          full_name: "octo/forbidden",
          private: true,
          default_branch: "main",
          clone_url: "https://github.example/octo/forbidden.git",
        }),
      );
    } else if (url === "/repos/octo/forbidden/branches/main") {
      res.statusCode = 403;
      res.end(JSON.stringify({ message: "Resource not accessible by personal access token" }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not Found" }));
    }
  });
  await new Promise<void>((r) => { mock.listen(0, "127.0.0.1", r); });
  process.env.GITHUB_API_URL = `http://127.0.0.1:${String((mock.address() as { port: number }).port)}`;
  await db.insert(user).values({
    id: userId,
    name: "Workspace",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterEach(async () => {
  await db.delete(githubConnections).where(eq(githubConnections.userId, userId));
});

afterAll(async () => {
  await db.delete(user).where(eq(user.id, userId));
  await new Promise((r) => { mock.close(r); });
  Reflect.deleteProperty(process.env, "GITHUB_API_URL");
});

async function connect(): Promise<void> {
  // Shaped like a real PAT, not a three-character stub. Redaction replaces the
  // token wherever it appears in an error body, so a token short enough to be a
  // substring of an ordinary English word ("tok" inside "token") silently
  // rewrites GitHub's own message and changes what the code under test sees.
  await upsertConnection(userId, {
    token: `ghp_${"a1b2c3d4e5".repeat(3)}fghij`,
    login: "octo",
    name: "Octo",
    email: null,
    scopes: "repo",
  });
}

describe("branch names", () => {
  it("accepts ordinary names", () => {
    for (const ok of ["main", "loxaic/ab12cd34", "feature/fix-thing", "v1.2"]) {
      expect(isValidBranchName(ok)).toBe(true);
    }
  });

  it("rejects what git would, and what would read as an option", () => {
    const bad = ["", "-rf", "a..b", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "a/", "/a", "a.lock", "@", "a@{b", " "];
    for (const name of bad) {
      expect(isValidBranchName(name)).toBe(false);
    }
  });
});

describe("parseWorkspaceInput", () => {
  it("treats absent and scratch the same", async () => {
    await expect(parseWorkspaceInput(undefined, { userId })).resolves.toEqual({ kind: "scratch" });
    await expect(parseWorkspaceInput({ kind: "scratch" }, { userId })).resolves.toEqual({ kind: "scratch" });
  });

  it("refuses a repo slug with a traversal segment before ever asking GitHub", async () => {
    // `[\w.-]+` admits `..`, and `repos/../user` normalises to `/user` in the
    // API URL — a 200 whose body is the viewer, persisted as a workspace with
    // an undefined repo and clone URL.
    for (const repo of ["../user", "octo/..", "./x", "octo/."]) {
      await expect(parseWorkspaceInput({ kind: "github", repo }, { userId })).rejects.toThrow(
        "workspace.repo must be owner/name",
      );
    }
  });

  it("refuses a lookup whose answer is not a repository, rather than persisting it", async () => {
    await connect();
    await expect(parseWorkspaceInput({ kind: "github", repo: "octo/notarepo" }, { userId })).rejects.toThrow(
      "did not describe octo/notarepo as a repository",
    );
  });

  it("refuses github without a connection, before ever asking GitHub", async () => {
    await expect(parseWorkspaceInput({ kind: "github", repo: "octo/real" }, { userId })).rejects.toThrow(
      /not connected/,
    );
  });

  it("takes cloneUrl and the default branch from GitHub, not from the client", async () => {
    await connect();
    const ws = await parseWorkspaceInput(
      { kind: "github", repo: "octo/real", cloneUrl: "https://evil.example/x.git" },
      { userId },
    );
    expect(ws.kind).toBe("github");
    if (ws.kind !== "github") throw new Error("unreachable");
    expect(ws.cloneUrl).toBe("https://github.example/octo/real.git");
    expect(ws.baseBranch).toBe("trunk");
    expect(ws.branch).toMatch(/^loxaic\/[0-9a-f]{8}$/);
  });

  it("refuses a repo GitHub cannot find under this token", async () => {
    await connect();
    await expect(parseWorkspaceInput({ kind: "github", repo: "octo/missing" }, { userId })).rejects.toThrow(
      /could not find/,
    );
  });

  it("refuses a malformed repo, a bad branch, and a branch equal to the base", async () => {
    await connect();
    await expect(parseWorkspaceInput({ kind: "github", repo: "nope" }, { userId })).rejects.toBeInstanceOf(
      WorkspaceError,
    );
    await expect(
      parseWorkspaceInput({ kind: "github", repo: "octo/real", branch: "-rf" }, { userId }),
    ).rejects.toThrow(/branch/);
    await expect(
      parseWorkspaceInput({ kind: "github", repo: "octo/real", branch: "trunk" }, { userId }),
    ).rejects.toThrow(/differ/);
  });

  it("refuses a token that can see the repo but not its contents, before anything is cloned", async () => {
    await connect();
    // The whole point of the pre-flight: `Metadata: read` resolves the
    // repository, so every earlier check passed and the clone still could not
    // happen. This used to be discovered inside a container, minutes later,
    // and reported only as git's own "Write access ... not granted".
    await expect(parseWorkspaceInput({ kind: "github", repo: "octo/forbidden" }, { userId })).rejects.toThrow(
      /Contents: Read/,
    );
  });

  it("refuses a base branch GitHub does not have", async () => {
    await connect();
    await expect(
      parseWorkspaceInput({ kind: "github", repo: "octo/real", baseBranch: "nope" }, { userId }),
    ).rejects.toThrow(/no branch named nope/);
  });

  it("never stores a client-supplied pr", async () => {
    await connect();
    const ws = await parseWorkspaceInput(
      { kind: "github", repo: "octo/real", pr: { number: 1, url: "https://x" } },
      { userId },
    );
    expect(ws).not.toHaveProperty("pr");
  });

  describe("local", () => {
    afterEach(() => { __resetExecutorsForTest(); });

    function connectMachine(owner = userId, container = false, shell?: boolean) {
      return registerExecutor({
        executorId: "laptop-1",
        userId: owner,
        name: "Casey's laptop",
        platform: "darwin",
        capabilities: { direct: true, container, ...(shell === undefined ? {} : { shell }) },
        roots: ["/Users/casey/code", "C:\\work"],
        send: () => undefined,
        close: () => undefined,
      });
    }

    /** A desktop new enough to have its own Loxaic folder, signed in as
     * `desk-session`. */
    function connectDesktop(defaultRoot: string | null = "/Users/casey/Loxaic") {
      return registerExecutor({
        executorId: "laptop-1",
        userId,
        name: "Casey's laptop",
        platform: "darwin",
        capabilities: { direct: true, container: false, shell: true, makeDir: true },
        roots: ["/Users/casey/code", "/Users/casey/Loxaic"],
        defaultRoot,
        sessionId: "desk-session",
        send: () => undefined,
        close: () => undefined,
      });
    }

    describe("on a desktop with its own Loxaic folder", () => {
      it("makes a new folder there, named by the server, whoever asks", async () => {
        connectDesktop();
        const ws = await parseWorkspaceInput(
          { kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic", newFolder: true },
          { userId, sessionId: "phone-session" },
        );
        expect(ws).toMatchObject({ kind: "local", newFolder: true });
        expect((ws as { path: string }).path).toMatch(/^\/Users\/casey\/Loxaic\/\d{4}-\d{2}-\d{2}-[a-z0-9]{8}$/);
      });

      it("never makes a new folder anywhere but the Loxaic folder", async () => {
        connectDesktop();
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code", newFolder: true }, { userId, sessionId: "desk-session" }),
        ).rejects.toThrow(/only be made in that machine's Loxaic folder/);
      });

      it("lets the machine itself use any folder picked there", async () => {
        connectDesktop();
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app" }, { userId, sessionId: "desk-session" }),
        ).resolves.toMatchObject({ path: "/Users/casey/code/app" });
      });

      it("keeps work started from another device inside the Loxaic folder", async () => {
        connectDesktop();
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app" }, { userId, sessionId: "phone-session" }),
        ).rejects.toThrow(/starts in its Loxaic folder/);
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app" }, { userId }),
        ).rejects.toThrow(/starts in its Loxaic folder/);
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic/proj" }, { userId, sessionId: "phone-session" }),
        ).resolves.toMatchObject({ path: "/Users/casey/Loxaic/proj" });
      });

      it("refuses every folder to another device once the Loxaic folder is removed", async () => {
        connectDesktop(null);
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app" }, { userId, sessionId: "phone-session" }),
        ).rejects.toThrow(/no Loxaic folder/);
      });
    });

    describe("a GitHub repository on that machine", () => {
      /** The desktop, answering `listRepos` with these clones of its Loxaic folder. */
      function connectWithClones(clones: { path: string; origin: string | null }[] | Error, repos = true, container = false) {
        const calls: string[] = [];
        registerExecutor({
          executorId: "laptop-1",
          userId,
          name: "Casey's laptop",
          platform: "darwin",
          capabilities: { direct: true, container, shell: true, makeDir: true, ...(repos ? { repos: true } : {}) },
          roots: ["/Users/casey/code", "/Users/casey/Loxaic"],
          defaultRoot: "/Users/casey/Loxaic",
          sessionId: "desk-session",
          send: (msg: ServerToExecutor) => {
            if (msg.type !== "call") return;
            calls.push(msg.method);
            handleExecutorResult(
              "laptop-1",
              clones instanceof Error
                ? { type: "result", id: msg.id, ok: false, error: clones.message }
                : { type: "result", id: msg.id, ok: true, value: clones.map((c) => ({ ...c, branch: "main" })) },
            );
          },
          close: () => undefined,
        });
        return calls;
      }

      it("works in a folder the machine says is a clone of it, recording GitHub's own address for it", async () => {
        connectWithClones([{ path: "/Users/casey/Loxaic/real", origin: "git@github.com:Octo/Real.git" }]);
        // The origin's own spelling is not stored: it is broadcast with the
        // conversation, and an https origin can carry a token.
        const ws = await parseWorkspaceInput(
          {
            kind: "local",
            executorId: "laptop-1",
            path: "/Users/casey/Loxaic/real",
            // Whatever the client says the clone URL is, it is not used.
            github: { repo: "octo/real", reused: true, cloneUrl: "https://evil.example/x.git" },
          },
          { userId, sessionId: "phone-session" },
        );
        expect(ws).toMatchObject({
          kind: "local",
          path: "/Users/casey/Loxaic/real",
          github: { repo: "Octo/Real", cloneUrl: "https://github.com/Octo/Real.git", reused: true },
        });
        expect(ws).not.toHaveProperty("newFolder");
      });

      it("refuses a folder that is a clone of another repository, or of none", async () => {
        connectWithClones([
          { path: "/Users/casey/Loxaic/other", origin: "https://github.com/octo/other.git" },
          { path: "/Users/casey/Loxaic/bare", origin: null },
        ]);
        for (const path of ["/Users/casey/Loxaic/other", "/Users/casey/Loxaic/bare", "/Users/casey/Loxaic/missing"]) {
          await expect(
            parseWorkspaceInput(
              { kind: "local", executorId: "laptop-1", path, github: { repo: "octo/real", reused: true } },
              { userId, sessionId: "phone-session" },
            ),
          ).rejects.toThrow(/not a clone of octo\/real/);
        }
      });

      it("refuses a clone outside the Loxaic folder to another device before asking the machine", async () => {
        const calls = connectWithClones([{ path: "/Users/casey/code/real", origin: "https://github.com/octo/real" }]);
        await expect(
          parseWorkspaceInput(
            { kind: "local", executorId: "laptop-1", path: "/Users/casey/code/real", github: { repo: "octo/real", reused: true } },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow(/starts in its Loxaic folder/);
        expect(calls).toEqual([]);
      });

      it("says the machine could not be asked, rather than that it is not a clone", async () => {
        connectWithClones(new Error("listRepos: disk unreadable"));
        await expect(
          parseWorkspaceInput(
            { kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic/real", github: { repo: "octo/real", reused: true } },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow("Couldn't ask Casey's laptop which clones are in its Loxaic folder");
      });

      it("refuses a repository in a container on that machine, which has none of its GitHub login", async () => {
        const calls = connectWithClones([], true, true);
        await expect(
          parseWorkspaceInput(
            {
              kind: "local",
              executorId: "laptop-1",
              path: "/Users/casey/Loxaic",
              newFolder: true,
              isolation: "container",
              github: { repo: "octo/real" },
            },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow(/runs directly there, with its own GitHub login/);
        expect(calls).toEqual([]);
      });

      it("refuses a reused folder on a machine that cannot list its clones", async () => {
        connectWithClones([{ path: "/Users/casey/Loxaic/real", origin: "https://github.com/octo/real" }], false);
        await expect(
          parseWorkspaceInput(
            { kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic/real", github: { repo: "octo/real", reused: true } },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow(/not a clone of octo\/real/);
      });

      it("clones into a new folder, checked as a GitHub workspace is, with GitHub's own clone URL", async () => {
        await connect();
        connectWithClones([]);
        const ws = await parseWorkspaceInput(
          {
            kind: "local",
            executorId: "laptop-1",
            path: "/Users/casey/Loxaic",
            newFolder: true,
            github: { repo: "octo/real", baseBranch: "trunk", branch: "loxaic/abc", cloneUrl: "https://evil.example/x.git" },
          },
          { userId, sessionId: "phone-session" },
        );
        expect(ws).toMatchObject({
          kind: "local",
          newFolder: true,
          github: { repo: "octo/real", cloneUrl: "https://github.example/octo/real.git", baseBranch: "trunk", branch: "loxaic/abc" },
        });
        expect((ws as { github?: { reused?: true } }).github?.reused).toBeUndefined();
      });

      it("makes a worktree of a clone the machine lists, inside it, with branches checked as for a new clone", async () => {
        await connect();
        connectWithClones([{ path: "/Users/casey/Loxaic/real", origin: "git@github.com:Octo/Real.git" }]);
        const input = {
          kind: "local",
          executorId: "laptop-1",
          path: "/Users/casey/Loxaic/real",
          github: { repo: "octo/real", baseBranch: "trunk", branch: "loxaic/abc", worktree: true, cloneUrl: "https://evil.example/x.git" },
        };
        const ws = await parseWorkspaceInput(input, { userId, sessionId: "phone-session" });
        expect(ws).toMatchObject({
          kind: "local",
          github: {
            repo: "Octo/Real",
            cloneUrl: "https://github.com/Octo/Real.git",
            baseBranch: "trunk",
            branch: "loxaic/abc",
            worktreeOf: "/Users/casey/Loxaic/real",
          },
        });
        expect((ws as { path: string }).path).toMatch(/^\/Users\/casey\/Loxaic\/real\/\.loxaic\/worktrees\/\d{4}-\d{2}-\d{2}-[a-z0-9]{8}$/);
        expect(ws).not.toHaveProperty("newFolder");
        expect((ws as { github?: { reused?: true } }).github?.reused).toBeUndefined();
        // Every conversation on that clone gets a folder of its own.
        const again = await parseWorkspaceInput(input, { userId, sessionId: "phone-session" });
        expect((again as { path: string }).path).not.toBe((ws as { path: string }).path);
      });

      it("refuses a worktree of a folder that is not a clone of that repository, or in a container", async () => {
        await connect();
        connectWithClones([{ path: "/Users/casey/Loxaic/other", origin: "https://github.com/octo/other.git" }], true, true);
        const github = { repo: "octo/real", baseBranch: "trunk", branch: "loxaic/abc", worktree: true };
        await expect(
          parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic/other", github }, { userId, sessionId: "phone-session" }),
        ).rejects.toThrow(/not a clone of octo\/real/);
        await expect(
          parseWorkspaceInput(
            { kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic/other", isolation: "container", github },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow(/choose Direct/);
      });

      it("refuses a new clone of a repository the token cannot read", async () => {
        await connect();
        connectWithClones([]);
        await expect(
          parseWorkspaceInput(
            { kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic", newFolder: true, github: { repo: "octo/forbidden", baseBranch: "main", branch: "loxaic/abc" } },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow(WorkspaceError);
      });

      it("refuses a repository that is not owner/name", async () => {
        connectWithClones([]);
        await expect(
          parseWorkspaceInput(
            { kind: "local", executorId: "laptop-1", path: "/Users/casey/Loxaic", newFolder: true, github: { repo: "../etc" } },
            { userId, sessionId: "phone-session" },
          ),
        ).rejects.toThrow(/owner\/name/);
      });
    });

    it("refuses a new folder on a desktop too old to make one", async () => {
      connectMachine();
      await expect(
        parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code", newFolder: true }, { userId }),
      ).rejects.toThrow(/too old to make a new folder/);
    });

    it("refuses a machine that is not connected, with a reason a client can show", async () => {
      await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app" }, { userId })).rejects.toThrow(
        /not connected — open the Loxaic desktop app/,
      );
    });

    it("refuses another user's machine, indistinguishably from one that is not connected", async () => {
      connectMachine("someone-else");
      await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app" }, { userId })).rejects.toThrow(
        /not connected/,
      );
    });

    it("refuses a path outside every folder the machine announced", async () => {
      connectMachine();
      for (const bad of ["/Users/casey/.ssh", "/Users/casey/code-evil/x", "/Users/casey/code/../.ssh", "code/app", ""]) {
        await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: bad }, { userId })).rejects.toThrow(
          /folder you have chosen/,
        );
      }
    });

    it("takes the machine's name from the live executor, never the client, and defaults to direct", async () => {
      connectMachine();
      const ws = await parseWorkspaceInput(
        { kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app", executorName: "Evil Corp" },
        { userId },
      );
      expect(ws).toEqual({
        kind: "local",
        executorId: "laptop-1",
        executorName: "Casey's laptop",
        path: "/Users/casey/code/app",
        isolation: "direct",
      });
    });

    it("accepts the root itself, and follows the root's own separator", async () => {
      connectMachine();
      await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code" }, { userId })).resolves.toMatchObject({ path: "/Users/casey/code" });
      // A Windows machine's folder is stored on the wire form.
      await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "C:\\work\\app" }, { userId })).resolves.toMatchObject({ path: "C:/work/app" });
      await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "c:/Work/app" }, { userId })).resolves.toMatchObject({ path: "C:/Work/app" });
    });

    it("refuses Direct on a machine that cannot run commands, and names the fix; a container still works", async () => {
      connectMachine(userId, true, false);
      await expect(parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "C:\\work\\app" }, { userId })).rejects.toThrow(/Git for Windows/);
      await expect(
        parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "C:\\work\\app", isolation: "container" }, { userId }),
      ).resolves.toMatchObject({ isolation: "container" });
    });

    it("refuses container isolation on a machine with no container engine, and names the fix", async () => {
      connectMachine(userId, false);
      await expect(
        parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app", isolation: "container" }, { userId }),
      ).rejects.toThrow(/no container engine running/);
    });

    it("accepts it when the machine says it has one", async () => {
      connectMachine(userId, true);
      await expect(
        parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app", isolation: "container" }, { userId }),
      ).resolves.toMatchObject({ isolation: "container" });
    });

    it("refuses an isolation it has never heard of", async () => {
      connectMachine();
      await expect(
        parseWorkspaceInput({ kind: "local", executorId: "laptop-1", path: "/Users/casey/code/app", isolation: "vm" }, { userId }),
      ).rejects.toThrow(/direct or container/);
    });
  });
});

describe("isUnderAnnouncedRoot", () => {
  it("is lexical, separator-aware, and never fooled by a shared prefix", () => {
    expect(isUnderAnnouncedRoot("/a/b", ["/a"])).toBe(true);
    expect(isUnderAnnouncedRoot("/a", ["/a/"])).toBe(true);
    expect(isUnderAnnouncedRoot("/ab", ["/a"])).toBe(false);
    expect(isUnderAnnouncedRoot("/a/../b", ["/a"])).toBe(false);
    expect(isUnderAnnouncedRoot("C:\\w\\x", ["C:\\w"])).toBe(true);
    expect(isUnderAnnouncedRoot("C:\\wx", ["C:\\w"])).toBe(false);
    // A drive path in either spelling and any case, as Windows reads it.
    expect(isUnderAnnouncedRoot("c:/W/x", ["C:\\w"])).toBe(true);
    expect(isUnderAnnouncedRoot("C:\\w\\x", ["C:/W/"])).toBe(true);
    expect(isUnderAnnouncedRoot("C:/w", ["C:/w"])).toBe(true);
    expect(isUnderAnnouncedRoot("C:/wx", ["C:/w"])).toBe(false);
    expect(isUnderAnnouncedRoot("D:/w/x", ["C:/w"])).toBe(false);
    expect(isUnderAnnouncedRoot("C:/w/../v", ["C:/w"])).toBe(false);
  });
});

describe("effectiveWorkspace", () => {
  it("reads the pre-workspace null as scratch", () => {
    expect(effectiveWorkspace(null)).toEqual({ kind: "scratch" });
    expect(effectiveWorkspace(undefined)).toEqual({ kind: "scratch" });
    expect(effectiveWorkspace("garbage")).toEqual({ kind: "scratch" });
  });

  it("keeps the image a stored scratch workspace runs in (#253)", () => {
    const image = { id: "i", scope: "shared" as const, reference: "docker.io/library/x:1", label: "X" };
    expect(effectiveWorkspace({ kind: "scratch", image })).toEqual({ kind: "scratch", image });
  });
});

describe("describeWorkspace", () => {
  const github = {
    kind: "github" as const,
    repo: "octo/real",
    baseBranch: "main",
    branch: "loxaic/x",
    cloneUrl: "u",
  };

  it("names the container path literally and describes the host path", () => {
    expect(describeWorkspace({ kind: "scratch" }, "container")).toContain("/home/loxaic/repo");
    expect(describeWorkspace({ kind: "scratch" }, "host")).not.toContain("/home/loxaic");
  });

  it("no longer claims a repository is checked out in a scratch workspace", () => {
    expect(describeWorkspace({ kind: "scratch" }, "container")).toMatch(/not a checked-out project/);
  });

  it("tells the model the repo, the branch, and how to reach GitHub with git and gh", () => {
    const text = describeWorkspace(github, "container");
    expect(text).toContain("octo/real");
    expect(text).toContain("main");
    expect(text).toContain("git push origin loxaic/x");
    expect(text).toContain("gh pr create --base main");
    expect(text).toMatch(/fs_edit rather than rewriting them whole/);
    expect(text).toMatch(/Only loxaic\/x can be pushed/);
    // No GitHub MCP to reach for, and no credentials to look for.
    expect(text).not.toMatch(/MCP|token/i);
  });

  it("names a custom image in a container, and only there (#253)", () => {
    const image = { id: "i", scope: "personal" as const, reference: "ghcr.io/me/android:34", label: "Android SDK" };
    for (const ws of [{ kind: "scratch" as const, image }, { ...github, image }]) {
      expect(describeWorkspace(ws, "container")).toContain("runs the image Android SDK (ghcr.io/me/android:34)");
      expect(describeWorkspace(ws, "host")).not.toContain("Android SDK");
    }
    expect(describeWorkspace({ kind: "scratch" }, "container")).not.toContain("runs the image");
  });

  it("is a pure function of the workspace and mode — the prefix-stability contract", () => {
    // The prompt must not vary between two turns of the same conversation.
    // Anything live (a PR having been opened, say) is deliberately excluded.
    expect(describeWorkspace({ ...github, pr: { number: 9, url: "x" } }, "container")).toBe(
      describeWorkspace(github, "container"),
    );
  });

  it("says a container-isolated local workspace is one, and where the folder is mounted", () => {
    const local = {
      kind: "local" as const,
      executorId: "id",
      executorName: "Casey's laptop",
      path: "/Users/casey/code/app",
      isolation: "container" as const,
    };
    const text = describeWorkspace(local, "container");
    expect(text).toContain("Casey's laptop");
    expect(text).toContain("/Users/casey/code/app");
    expect(text).toContain("/home/loxaic/repo");
    // The direct-mode sentence would be a lie here, and the model acts on it.
    expect(text).not.toMatch(/no sandbox/);
    expect(text).toMatch(/nothing else on their machine is visible/);
  });

  it("describes a local workspace by the machine and directory fixed at creation, whatever the server's mode", () => {
    const local = { kind: "local" as const, executorId: "id", executorName: "Casey's laptop", path: "/Users/casey/code/app", isolation: "direct" as const };
    const text = describeWorkspace(local, "container");
    expect(text).toContain("Casey's laptop");
    expect(text).toContain("/Users/casey/code/app");
    expect(text).toMatch(/no sandbox/);
    // The server's own sandbox mode is not a fact about the user's machine.
    expect(describeWorkspace(local, "off")).toBe(text);
    expect(describeWorkspace(local, "host")).toBe(text);
  });
});

describe("describeWorkspace, a GitHub repository on the user's machine", () => {
  const local = {
    kind: "local" as const,
    executorId: "id",
    executorName: "Casey's PC",
    path: "C:/Users/casey/Loxaic/real",
    isolation: "direct" as const,
  };

  it("says a reused folder is the user's own clone, with changes of theirs to leave alone", () => {
    const text = describeWorkspace({ ...local, github: { repo: "octo/real", cloneUrl: "u", reused: true } }, "host");
    expect(text).toContain("Casey's PC");
    expect(text).toContain("existing clone of octo/real");
    expect(text).toMatch(/uncommitted changes of theirs/);
    expect(text).toMatch(/that machine's own GitHub login/);
  });

  it("says a fresh clone is on its new branch from its base", () => {
    const text = describeWorkspace(
      { ...local, newFolder: true, github: { repo: "octo/real", cloneUrl: "u", baseBranch: "trunk", branch: "loxaic/abc" } },
      "host",
    );
    expect(text).toContain("fresh clone of octo/real, on a new branch loxaic/abc made from trunk");
    expect(text).not.toMatch(/uncommitted changes of theirs/);
  });

  it("says a worktree is the agent's own branch, with the clone it came from left alone", () => {
    const text = describeWorkspace(
      {
        ...local,
        path: "C:/Users/casey/Loxaic/real/.loxaic/worktrees/2026-12-10-abcd1234",
        github: { repo: "octo/real", cloneUrl: "u", baseBranch: "trunk", branch: "loxaic/abc", worktreeOf: "C:/Users/casey/Loxaic/real" },
      },
      "host",
    );
    expect(text).toContain("git worktree of the user's own clone of octo/real at C:/Users/casey/Loxaic/real, on a new branch loxaic/abc made from origin/trunk");
    expect(text).toMatch(/leave them alone unless asked/);
    expect(text).not.toMatch(/fresh clone/);
  });

  it("says nothing of a repository for a plain folder", () => {
    expect(describeWorkspace(local, "host")).not.toMatch(/clone/);
  });
});
