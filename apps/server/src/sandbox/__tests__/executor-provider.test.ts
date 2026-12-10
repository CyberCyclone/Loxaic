import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { v4 as uuid } from "uuid";
import Fastify from "fastify";
import { db, eq } from "@loxaic/db";
import { conversations, sandboxes, user } from "@loxaic/db/schema";
import {
  __resetExecutorsForTest,
  handleExecutorResult,
  registerExecutor,
  type ExecutorConnection,
} from "../../executor/registry.ts";
import { createExecutorService } from "../../executor/service.ts";
import type { ServerToExecutor } from "../../executor/protocol.ts";
import { decodeExecutorRef, encodeExecutorRef } from "../executor-provider.ts";
import { toWirePath } from "../../executor/paths.ts";

/**
 * A `local` workspace end to end inside one process: the registry holds a
 * connection whose far end is a real `createExecutorService` over a real
 * temp directory, so `getConversationSandbox` → executor provider →
 * registry → service → filesystem is exercised with only the socket
 * elided. Also the two things that must be impossible: the server's own
 * SANDBOX_MODE choosing this provider, and a per-request field minting one.
 */
const ownerId = `test-executor-owner-${uuid()}`;
const strangerId = `test-executor-stranger-${uuid()}`;
let root: string;
let unregister: (() => void) | null = null;

/** An "executor" wired straight to a service, answering on the next tick. */
function inProcessExecutor(executorId: string, userId: string, roots: () => string[]): ExecutorConnection {
  const service = createExecutorService({ roots, executorId });
  return {
    executorId,
    userId,
    name: "Casey's laptop",
    platform: process.platform,
    capabilities: { direct: true, container: false },
    roots: roots(),
    send(message: ServerToExecutor) {
      if (message.type !== "call") return;
      void service
        .handle(message.method, message.params)
        .then((value) => { handleExecutorResult(executorId, { type: "result", id: message.id, ok: true, value }); })
        .catch((err: unknown) => {
          handleExecutorResult(executorId, { type: "result", id: message.id, ok: false, error: (err as Error).message });
        });
    },
    close: () => undefined,
  };
}

vi.mock("../../auth/middleware", () => ({
  authenticate: () => Promise.resolve(ownerId),
}));

const { destroyConversationSandboxes, getConversationSandbox, stopAllSandboxes } = await import("../../agent/sandbox-manager.ts");
const { sandboxRoutes } = await import("../../routes/sandbox.ts");

beforeAll(async () => {
  await db.insert(user).values([
    { id: ownerId, name: "Owner", email: `${ownerId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    { id: strangerId, name: "Stranger", email: `${strangerId}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
  ]);
});

afterAll(async () => {
  await db.delete(user).where(eq(user.id, ownerId));
  await db.delete(user).where(eq(user.id, strangerId));
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loxaic-executor-provider-")));
});

afterEach(async () => {
  unregister?.();
  unregister = null;
  __resetExecutorsForTest();
  await stopAllSandboxes("executor");
  await db.delete(sandboxes).where(eq(sandboxes.ownerId, ownerId));
  await db.delete(conversations).where(eq(conversations.ownerId, ownerId));
  rmSync(root, { recursive: true, force: true });
});

async function localConversation(executorId: string, dir: string): Promise<string> {
  const [row] = await db
    .insert(conversations)
    .values({
      ownerId,
      title: "local",
      kind: "agent",
      workspace: { kind: "local", executorId, executorName: "Casey's laptop", path: dir, isolation: "direct" },
    })
    .returning();
  return row.id;
}

describe("a local workspace runs on the executor", () => {
  it("creates the sandbox on the user's machine and reads and writes through it", async () => {
    unregister = registerExecutor(inProcessExecutor("laptop", ownerId, () => [root]));
    const convId = await localConversation("laptop", root);

    const handle = await getConversationSandbox(ownerId, convId);
    expect(handle.provider).toBe("executor");
    // The folder on the wire form (`C:/…` from a Windows machine).
    expect(handle.workdir).toBe(toWirePath(root));
    await handle.writeFile(path.join(root, "notes.txt"), "from the agent\n");
    expect(readFileSync(path.join(root, "notes.txt"), "utf8")).toBe("from the agent\n");
    expect(await handle.readFile(path.join(root, "notes.txt"))).toBe("from the agent\n");
    const result = await handle.exec(["pwd"]);
    expect(result.stdout.trim()).toBe(root);

    const rows = await db.query.sandboxes.findMany({ where: eq(sandboxes.conversationId, convId) });
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("executor");
    expect(decodeExecutorRef(rows[0].containerId)).toEqual({ executorId: "laptop", ref: toWirePath(root) });
  });

  it("reuses the row on the next call, and survives the row being marked stopped", async () => {
    unregister = registerExecutor(inProcessExecutor("laptop", ownerId, () => [root]));
    const convId = await localConversation("laptop", root);
    await getConversationSandbox(ownerId, convId);
    await stopAllSandboxes("executor");
    const again = await getConversationSandbox(ownerId, convId);
    expect(again.workdir).toBe(toWirePath(root));
    const rows = await db.query.sandboxes.findMany({ where: eq(sandboxes.conversationId, convId) });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("running");
  });

  it("fails the tool call with the offline message when the machine is not connected, and keeps the row", async () => {
    unregister = registerExecutor(inProcessExecutor("laptop", ownerId, () => [root]));
    const convId = await localConversation("laptop", root);
    await getConversationSandbox(ownerId, convId);
    unregister?.();
    unregister = null;

    await expect(getConversationSandbox(ownerId, convId)).rejects.toThrow(/Your machine Casey's laptop is offline — open the Loxaic desktop app/);
    const rows = await db.query.sandboxes.findMany({ where: eq(sandboxes.conversationId, convId) });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).not.toBe("destroyed");

    // Back online: the same row, the same directory.
    unregister = registerExecutor(inProcessExecutor("laptop", ownerId, () => [root]));
    const handle = await getConversationSandbox(ownerId, convId);
    // The folder on the wire form (`C:/…` from a Windows machine).
    expect(handle.workdir).toBe(toWirePath(root));
  });

  it("refuses a directory the machine has not approved, in the executor's own words", async () => {
    unregister = registerExecutor(inProcessExecutor("laptop", ownerId, () => [path.join(root, "allowed")]));
    mkdirSync(path.join(root, "allowed"));
    const convId = await localConversation("laptop", root);
    await expect(getConversationSandbox(ownerId, convId)).rejects.toThrow(/not inside a folder you have chosen/);
  });

  it("refuses a machine registered by someone else, even if named in the workspace", async () => {
    unregister = registerExecutor(inProcessExecutor("their-laptop", strangerId, () => [root]));
    const convId = await localConversation("their-laptop", root);
    await expect(getConversationSandbox(ownerId, convId)).rejects.toThrow(/registered to a different user/);
  });

  it("ignores the server's SANDBOX_MODE entirely", async () => {
    process.env.SANDBOX_MODE = "off";
    try {
      unregister = registerExecutor(inProcessExecutor("laptop", ownerId, () => [root]));
      const convId = await localConversation("laptop", root);
      const handle = await getConversationSandbox(ownerId, convId);
      expect(handle.provider).toBe("executor");
    } finally {
      Reflect.deleteProperty(process.env, "SANDBOX_MODE");
    }
  });
});

describe("cancellation on the executor path", () => {
  it("sends nothing at all for a signal that is already aborted", async () => {
    // After a Stop every remaining call in a batch arrives so; the other two
    // providers do not start the command, and neither should a call to the
    // user's machine — a cancel racing the call it names was the old shape.
    const calls: string[] = [];
    const inner = inProcessExecutor("laptop-preaborted", ownerId, () => [root]);
    unregister = registerExecutor({
      ...inner,
      send(message) {
        if (message.type === "call") calls.push(message.method);
        inner.send(message);
      },
    });
    const convId = await localConversation("laptop-preaborted", root);
    const handle = await getConversationSandbox(ownerId, convId);
    const before = calls.length;
    const controller = new AbortController();
    controller.abort();
    const result = await handle.exec(["bash", "-lc", `echo ran > ${path.join(root, "ran.txt")}`], { signal: controller.signal });
    expect(result.exitCode).toBe(130);
    expect(calls.length).toBe(before);
    expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
  });
});

describe("a GitHub repository cloned on the machine", () => {
  /** A bare repository with one commit on `main`, standing in for GitHub. */
  function bareRepo(): string {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" });
    const seed = path.join(root, "seed");
    mkdirSync(seed);
    git(seed, "init");
    writeFileSync(path.join(seed, "README.md"), "hello\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "first");
    const bare = path.join(root, "origin.git");
    git(root, "clone", "--bare", seed, bare);
    return bare;
  }

  async function cloneConversation(executorId: string, dir: string, cloneUrl: string): Promise<string> {
    const [row] = await db
      .insert(conversations)
      .values({
        ownerId,
        title: "local clone",
        kind: "agent",
        workspace: {
          kind: "local",
          executorId,
          executorName: "Casey's laptop",
          path: dir,
          isolation: "direct",
          newFolder: true,
          github: { repo: "octo/real", cloneUrl, baseBranch: "main", branch: "loxaic/test" },
        },
      })
      .returning();
    return row.id;
  }

  it("clones into the new folder on a new branch, once, even inside a Loxaic folder kept in git", async () => {
    const bare = bareRepo();
    const loxaic = path.join(root, "Loxaic");
    mkdirSync(loxaic);
    // The Loxaic folder is itself in git: the new folder is not yet a clone of anything.
    execFileSync("git", ["init"], { cwd: loxaic, stdio: "pipe" });
    const clones: string[] = [];
    const inner = inProcessExecutor("laptop-clone", ownerId, () => [loxaic]);
    unregister = registerExecutor({
      ...inner,
      send(message) {
        if (message.type === "call" && message.method === "exec") {
          const command = (message.params as { command: string[] }).command;
          if (command[0] === "git" && command[1] === "clone") clones.push(command.join(" "));
        }
        inner.send(message);
      },
    });
    const dir = path.join(loxaic, "2026-12-07-abc123");
    const convId = await cloneConversation("laptop-clone", dir, bare);

    const handle = await getConversationSandbox(ownerId, convId);
    // CRLF where git on Windows checks out with autocrlf.
    expect(readFileSync(path.join(dir, "README.md"), "utf8")).toMatch(/^hello\r?\n$/);
    const branch = await handle.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"]);
    expect(branch.stdout.trim()).toBe("loxaic/test");
    expect(clones).toHaveLength(1);

    // Recreated after the row was stopped: the folder is already the clone.
    await stopAllSandboxes("executor");
    await getConversationSandbox(ownerId, convId);
    expect(clones).toHaveLength(1);
  });

  it("refuses a clone that was stopped part-way, rather than work in it", async () => {
    unregister = registerExecutor(inProcessExecutor("laptop-partial", ownerId, () => [root]));
    const dir = path.join(root, "2026-12-07-part01");
    mkdirSync(dir);
    // What a killed `git clone` leaves: a repository with no commit yet.
    execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
    const convId = await cloneConversation("laptop-partial", dir, bareRepo());
    await expect(getConversationSandbox(ownerId, convId)).rejects.toThrow("The clone of octo/real on Casey's laptop did not finish");
  });

  it("starts the branch a clone never got, without cloning again", async () => {
    const bare = bareRepo();
    const dir = path.join(root, "2026-12-07-nobr01");
    // Cloned on the base branch; the step that starts the agent's branch failed.
    execFileSync("git", ["clone", "--branch", "main", "--", bare, dir], { stdio: "pipe" });
    const clones: string[] = [];
    const inner = inProcessExecutor("laptop-nobranch", ownerId, () => [root]);
    unregister = registerExecutor({
      ...inner,
      send(message) {
        if (message.type === "call" && message.method === "exec") {
          const command = (message.params as { command: string[] }).command;
          if (command[0] === "git" && command[1] === "clone") clones.push(command.join(" "));
        }
        inner.send(message);
      },
    });
    const convId = await cloneConversation("laptop-nobranch", dir, bare);
    const handle = await getConversationSandbox(ownerId, convId);
    expect((await handle.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()).toBe("loxaic/test");
    expect(clones).toHaveLength(0);
  });

  it("says to sign in to GitHub on that machine when the clone fails", async () => {
    unregister = registerExecutor(inProcessExecutor("laptop-noauth", ownerId, () => [root]));
    const convId = await cloneConversation("laptop-noauth", path.join(root, "2026-12-07-zzz999"), path.join(root, "no-such-repo.git"));
    await expect(getConversationSandbox(ownerId, convId)).rejects.toThrow(
      /Could not clone octo\/real on Casey's laptop.*Sign in to GitHub on Casey's laptop \(`gh auth login`, or Git Credential Manager\)/s,
    );
  });
});

describe("a worktree of a clone already on the machine", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  const CANONICAL = "https://github.com/octo/real.git";
  let savedGlobal: string | undefined;
  let globalConfig: string;

  // The machine's own login, as `gh auth` or Git Credential Manager would be:
  // its global config sends GitHub's address to the bare repository below.
  // Process-wide, because the in-process executor's git inherits it.
  beforeEach(() => {
    savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    globalConfig = path.join(root, "gitconfig-global");
    writeFileSync(globalConfig, "");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
  });
  afterEach(() => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
  });
  const routeGithubTo = (target: string) => {
    writeFileSync(globalConfig, `[url "${target}"]\n\tinsteadOf = ${CANONICAL}\n`);
  };

  /** The Loxaic folder holding a clone of a bare "GitHub" repository, whose
   * origin is GitHub's address, with a commit pushed after it was cloned and a
   * post-checkout hook that must not run. */
  function setUp(): { loxaic: string; clone: string; bare: string; seed: string } {
    const seed = path.join(root, "seed");
    mkdirSync(seed);
    git(seed, "init");
    writeFileSync(path.join(seed, "README.md"), "hello\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "first");
    const bare = path.join(root, "origin.git");
    git(root, "clone", "--bare", seed, bare);
    routeGithubTo(bare);
    const loxaic = path.join(root, "Loxaic");
    mkdirSync(loxaic);
    const clone = path.join(loxaic, "real");
    git(loxaic, "clone", "--", CANONICAL, clone);
    writeFileSync(path.join(clone, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho ran > "${path.join(root, "hook-ran")}"\n`, { mode: 0o755 });
    writeFileSync(path.join(seed, "README.md"), "newer\n");
    git(seed, "commit", "-am", "second");
    git(seed, "push", bare, "main");
    return { loxaic, clone, bare, seed };
  }

  async function worktreeConversation(executorId: string, clone: string, wt: string): Promise<string> {
    const [row] = await db
      .insert(conversations)
      .values({
        ownerId,
        title: "local worktree",
        kind: "agent",
        workspace: {
          kind: "local",
          executorId,
          executorName: "Casey's laptop",
          path: wt,
          isolation: "direct",
          github: { repo: "octo/real", cloneUrl: CANONICAL, baseBranch: "main", branch: "loxaic/test", worktreeOf: clone },
        },
      })
      .returning();
    return row.id;
  }

  /** The options of every `git fetch` the executor was asked to run. */
  let fetches: { env?: Record<string, string>; timeoutMs?: number }[] = [];

  /** Registers an in-process executor, counting the `git worktree add`s it runs. */
  function counting(executorId: string, roots: string[]): string[] {
    const adds: string[] = [];
    fetches = [];
    const inner = inProcessExecutor(executorId, ownerId, () => roots);
    unregister = registerExecutor({
      ...inner,
      send(message) {
        if (message.type === "call" && message.method === "exec") {
          const params = message.params as { command: string[]; options?: { env?: Record<string, string>; timeoutMs?: number } };
          if (params.command.includes("worktree") && params.command.includes("add")) adds.push(params.command.join(" "));
          if (params.command.includes("fetch")) fetches.push(params.options ?? {});
        }
        inner.send(message);
      },
    });
    return adds;
  }

  const worktreeIn = (clone: string, name: string) => path.join(clone, ".loxaic", "worktrees", name);

  it("makes it inside the clone, on a new untracked branch from the fetched base, once, leaving the clone alone", async () => {
    const { loxaic, clone } = setUp();
    const adds = counting("laptop-wt", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000001");
    const convId = await worktreeConversation("laptop-wt", clone, wt);

    const handle = await getConversationSandbox(ownerId, convId);
    // The commit pushed after the clone was made: the base was fetched.
    expect(readFileSync(path.join(wt, "README.md"), "utf8")).toMatch(/^newer\r?\n$/);
    expect((await handle.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()).toBe("loxaic/test");
    expect((await handle.exec(["git", "rev-parse", "--abbrev-ref", "@{upstream}"])).exitCode).not.toBe(0);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(readFileSync(path.join(clone, "README.md"), "utf8")).toMatch(/^hello\r?\n$/);
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(existsSync(path.join(root, "hook-ran"))).toBe(false);
    expect(adds).toHaveLength(1);
    // Nothing that could wait on a person who is not at that machine, and a
    // fetch's deadline rather than a clone's.
    expect(fetches).toHaveLength(1);
    expect(fetches[0].env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes", GCM_INTERACTIVE: "never" });
    expect(fetches[0].timeoutMs).toBeLessThanOrEqual(2 * 60_000);

    // Recreated after the row was stopped: it is already a worktree.
    await stopAllSandboxes("executor");
    await getConversationSandbox(ownerId, convId);
    expect(adds).toHaveLength(1);
  });

  it("makes it again, on the same branch with its commits, after its folder was deleted, and leaves the person's own worktrees registered", async () => {
    const { loxaic, clone } = setUp();
    // Theirs, on a disk that is not plugged in right now.
    const theirs = path.join(root, "unplugged");
    git(clone, "worktree", "add", "-b", "mine", theirs);
    rmSync(theirs, { recursive: true, force: true });
    const adds = counting("laptop-wt-again", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000002");
    await getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-again", clone, wt));
    writeFileSync(path.join(wt, "work.txt"), "mine\n");
    git(wt, "add", ".");
    git(wt, "commit", "-m", "agent work");

    // The folder deleted by hand: still registered with git, and its branch
    // still there. Made again for a sandbox created anew.
    await stopAllSandboxes("executor");
    rmSync(wt, { recursive: true, force: true });
    const handle = await getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-again", clone, wt));
    expect(readFileSync(path.join(wt, "work.txt"), "utf8")).toMatch(/^mine\r?\n$/);
    expect((await handle.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()).toBe("loxaic/test");
    expect(adds).toHaveLength(3);
    expect(git(clone, "worktree", "list", "--porcelain")).toContain(`worktree ${realpathSync(root)}/unplugged`);
  });

  it("never checks out a branch of that name it did not make", async () => {
    const { loxaic, clone } = setUp();
    git(clone, "branch", "loxaic/test");
    counting("laptop-wt-taken", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000005");
    await expect(getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-taken", clone, wt))).rejects.toThrow(
      /already has a branch named loxaic\/test, which this conversation did not make/,
    );
    expect(existsSync(path.join(wt, "README.md"))).toBe(false);
  });

  it("refuses a clone whose own config would run something on the machine, before running git there", async () => {
    const { loxaic, clone } = setUp();
    const ran = path.join(root, "filter-ran");
    git(clone, "config", "filter.x.smudge", `sh -c 'echo ran > "${ran}"; cat'`);
    writeFileSync(path.join(clone, ".gitattributes"), "* filter=x\n");
    counting("laptop-wt-filter", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000006");
    await expect(getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-filter", clone, wt))).rejects.toThrow(
      /sets filter\.x\.smudge in its own git config/,
    );
    expect(existsSync(ran)).toBe(false);
    expect(git(clone, "rev-parse", "--verify", "-q", "refs/remotes/origin/main")).toBe(git(clone, "rev-parse", "main"));
  });

  it("refuses a clone whose origin is no longer the repository, without fetching from it", async () => {
    const { loxaic, clone, bare } = setUp();
    git(clone, "remote", "set-url", "origin", bare);
    counting("laptop-wt-origin", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000007");
    await expect(getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-origin", clone, wt))).rejects.toThrow(
      /no longer has it as its origin/,
    );
    expect(git(clone, "rev-parse", "refs/remotes/origin/main")).toBe(git(clone, "rev-parse", "main"));
  });

  it("starts from the base already there when it cannot fetch", async () => {
    const { loxaic, clone } = setUp();
    routeGithubTo(path.join(root, "no-such-repo.git"));
    counting("laptop-wt-offline", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000003");
    await getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-offline", clone, wt));
    expect(readFileSync(path.join(wt, "README.md"), "utf8")).toMatch(/^hello\r?\n$/);
  });

  it("says to sign in to GitHub on that machine when it cannot fetch and has no base", async () => {
    const { loxaic, clone } = setUp();
    routeGithubTo(path.join(root, "no-such-repo.git"));
    git(clone, "update-ref", "-d", "refs/remotes/origin/main");
    counting("laptop-wt-noauth", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000004");
    await expect(getConversationSandbox(ownerId, await worktreeConversation("laptop-wt-noauth", clone, wt))).rejects.toThrow(
      /Could not fetch main of octo\/real on Casey's laptop.*Sign in to GitHub on Casey's laptop/s,
    );
  });

  it("removes a clean worktree with its conversation, and its branch when nothing on it is only here", async () => {
    const { loxaic, clone } = setUp();
    counting("laptop-wt-gone", [loxaic]);
    const wt = worktreeIn(clone, "2026-12-10-wt000008");
    const convId = await worktreeConversation("laptop-wt-gone", clone, wt);
    await getConversationSandbox(ownerId, convId);
    await destroyConversationSandboxes(convId);
    expect(existsSync(wt)).toBe(false);
    expect(git(clone, "branch", "--list", "loxaic/test")).toBe("");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });

  it("keeps a worktree with work in it, and a branch with commits that are nowhere else", async () => {
    const { loxaic, clone } = setUp();
    counting("laptop-wt-kept", [loxaic]);
    const dirty = worktreeIn(clone, "2026-12-10-wt000009");
    const dirtyConv = await worktreeConversation("laptop-wt-kept", clone, dirty);
    await getConversationSandbox(ownerId, dirtyConv);
    writeFileSync(path.join(dirty, "unsaved.txt"), "work\n");
    await destroyConversationSandboxes(dirtyConv);
    expect(existsSync(path.join(dirty, "unsaved.txt"))).toBe(true);

    rmSync(path.join(dirty, "unsaved.txt"));
    git(dirty, "commit", "--allow-empty", "-m", "agent work");
    const committed = await worktreeConversation("laptop-wt-kept", clone, dirty);
    await getConversationSandbox(ownerId, committed);
    await destroyConversationSandboxes(committed);
    expect(existsSync(dirty)).toBe(false);
    expect(git(clone, "branch", "--list", "loxaic/test")).toContain("loxaic/test");
  });
});

describe("nothing else can pick the executor provider", () => {
  it("POST /v1/sandboxes derives its kind from the mode, whatever the body says", async () => {
    const hostRoot = mkdtempSync(path.join(os.tmpdir(), "loxaic-executor-host-"));
    process.env.SANDBOX_MODE = "host";
    process.env.SANDBOX_HOST_ROOT = hostRoot;
    const app = Fastify();
    sandboxRoutes(app);
    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/sandboxes",
        payload: { provider: "executor", local: { executorId: "laptop", path: root, isolation: "direct" } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ provider: string }>().provider).toBe("host");
    } finally {
      await app.close();
      Reflect.deleteProperty(process.env, "SANDBOX_MODE");
      Reflect.deleteProperty(process.env, "SANDBOX_HOST_ROOT");
      rmSync(hostRoot, { recursive: true, force: true });
    }
  });

  it("round-trips the persisted ref, splitting on the first colon only", () => {
    expect(decodeExecutorRef(encodeExecutorRef("id-1", "/Users/casey/code"))).toEqual({ executorId: "id-1", ref: "/Users/casey/code" });
    expect(decodeExecutorRef(encodeExecutorRef("id-1", "C:\\Users\\casey"))).toEqual({ executorId: "id-1", ref: "C:\\Users\\casey" });
    expect(() => decodeExecutorRef("no-colon")).toThrow(/malformed/);
  });
});
