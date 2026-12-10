# apps/server/src/executor

The local executor: `main.ts` is a second tsup entry (`dist/executor.js`) that the desktop app runs on the user's own machine, dialling `/ws/executor` to run a `local` workspace's tools, terminals and optional container. `registry.ts` and `protocol.ts` are the server side. Rules here cover the trust boundary in both directions.

## Trust

- **The executor does not trust the server.** `service.ts` re-checks every `ref` and path in every call against the user's chosen roots by `realpath`; the server's `resolvePath` is lexical and repositories contain symlinks out.
- Judge a not-yet-existing path by its nearest existing ancestor's real path. A removed root is revoked on the next call.
- Realpath confinement applies to direct refs only (`confined` in `service.ts`); inside a container, the container is the boundary.
- The roots bound the file verbs and where commands start, not what `exec` runs: a direct workspace runs the model's shell commands as the user. Never claim otherwise in code comments, UI or docs.
- An executor id belongs to the user who first registered it: `registerExecutor` replaces a same-user connection and refuses a cross-user claim with 4003. The id is not a secret.
- The session token arrives on stdin, first line only; never put it in env, argv, logs or the persisted config.
- The executor never acts on `node.set` (#371): it prints `LOXAIC_EXECUTOR_RUN_MODELS on|off` only while the desktop says the switch is available, and the desktop decides.
- Send nothing but the hello until the welcome: the server closes a socket whose first frame is anything else, and the hello waits on the container probe. State that changed meanwhile (`node`) is sent on the welcome.

## Import isolation

- The executor's import graph must not reach the database, settings, the server entry, fastify or dockerode; `__tests__/isolation.test.ts` enforces it. `sandbox/provider.ts` may only be `import type`d.
- Use `sandbox/container-engine.ts` for container mechanics, never `container-provider.ts` (it reads settings).

## Local containers (container.ts)

- Attaching requires the `loxaic.executor` label, so a server cannot exec into arbitrary containers, and re-checks `loxaic.localFolder` against the current roots.
- Resolve `stop`/`destroy` "for release" (label check only), never gated on folder approval, so a withdrawn folder's container stays removable.
- Shape-check a server-supplied container id (`CONTAINER_ID_RE`, `[0-9a-f]{12,64}`) before it enters an Engine API path.
- At most `MAX_LOCAL_CONTAINERS` (8) per machine, counted by label.
- Network is on for local containers, deliberately: the user already chose to run commands on their own machine.
- A container-isolated workspace bind-mounts only the chosen folder (at `/home/loxaic/repo`); never mount anything else from the host.

## Windows

- Every path on the wire from a Windows machine is `C:/…` (`paths.ts` `toWirePath`): refs, roots, attach and fileTree answers; either separator is accepted coming in.
- `bash`/`sh` run only as the Git Bash `findShell` found (`usr/bin/bash.exe`), never anything under `%SystemRoot%` (the WSL launcher) or `WindowsApps`; with none, refuse with `NO_SHELL_MESSAGE` and announce `shell: false`.
- On Windows spawn with `windowsHide` and no `detached`, and end a command with `taskkill /T /F` (`killTree`): there are no process groups. A taskkill that fails must throw, so `killGroup` falls back to killing the child.
- Merge environments with `mergeEnv`: `Path` and `PATH` are one variable there.
- `readLines`/`grep`/`glob` (`files.ts`) run on a resolved path, never follow a symlink, and are offered only for direct refs and only to a server told `files: true`.
- Announce `files` only on win32 (`helloCapabilities`); macOS and Linux keep the server's rg and awk.
- Never test a model's regex on this thread: `grepFiles` runs it in the eval'd `GREP_WORKER`, terminated at `GREP_DEADLINE_MS` or on abort. Every file answer stays capped in matches, bytes and line length.

- `create` with `makeDir` makes one folder (`NEW_FOLDER_RE`, one segment) directly inside an approved one, then re-checks it; nothing else makes a directory.
- `removeFolder` is the executor's only delete, and decides for itself: a real (not linked) folder named `LOXAIC_FOLDER_RE` directly inside an approved root, or `<child of a root>/.loxaic/worktrees/<LOXAIC_FOLDER_RE>`, never a root; `rm` without following links. `listFolders` follows the `listRepos` rules below and bounds its size walk by time and entries (`null`, never a guess).
- `listRepos` reads only the immediate children of an approved folder, never through a symlink, capped at `MAX_LISTED_REPOS`; the server only ever asks it of `defaultRoot`. It reads `.git/HEAD` and `.git/config` as files and never runs git there: a clone's own config (`core.fsmonitor`, filters) would run a container-isolated agent's commands on the host. Strip credentials from any origin it returns. A new optional capability is copied in `validateHello` (`ws/executor.ts`) or the server never sees it.

## Terminals (terminal.ts)

- Terminals stream over the executor's existing socket keyed by `terminalId`; opening requires an approved directory re-checked at open time, and at most `MAX_TERMINALS` (8) are open.
