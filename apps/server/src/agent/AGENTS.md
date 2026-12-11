# apps/server/src/agent

The agent's server-side pieces: builtin tool execution (`executor.ts`), the per-conversation sandbox manager, file checkpoints, workspace prompts, and the project's own instructions file (`instructions.ts`, `instruction-imports.ts`, `instruction-updates.ts`). Rules here cover sandbox lifetime, untrusted repository content, and keeping the prompt prefix stable.

## Sandbox manager

- Only two things destroy a sandbox: deleting the conversation (`destroyConversationSandboxes`) and `reapAbandonedSandboxes` after `reapAfterMs` (plus an explicit `DELETE /v1/sandboxes/:id`). The idle timer, settings changes and boot sweep only stop.
- A row records the network it was created with (`limits.network` via `networkFor(kind)`); anything describing a workspace's network reads the row, not the current setting.
- `stopAllSandboxes` also sweeps every `running` row in the database; never call it from test cleanup. Use `destroyConversationSandboxes(id)`, and pass `ownerId`/`kind` to `reapAbandonedSandboxes` in tests.
- An entry in `active` is a claim; tests of sweep behaviour must evict it with `__forgetActiveSandboxForTest`.
- Every path that makes a sandbox running (create, resume, image switch, `POST /v1/sandboxes`) reserves its real limits with `reserveSandbox` and releases after the row says `running`; wake a paused sandbox only through `wake()`. Never pause a sandbox to make room (#254), and never pause one whose conversation, or a sub-agent working in it, has a run.
- A setting a container can't take in place is reported by `pendingSandboxChanges`, and applied only by the restart route (`replaceConversationSandbox` under the conversation's claim); keep Loxaic's own image out of it, since it moves with every upgrade.
- `pendingSandboxChanges` reports on `workingSandbox`'s row and refuses whatever `replaceConversationSandbox` and `createConfigFor` refuse; change one, change the other. A replace also waits for the conversation's sub-agents (`listChildRuns`), which the claim does not cover.
- `createConfigFor` names the conversation owner as the sandbox `ownerId` and egress identity, never the sender, and resolves a workspace's custom image against that owner too.

## Builtin tools (executor.ts)

- `web_fetch` always runs on the server behind the SSRF guard (DNS-resolve, reject private/loopback/link-local, re-check every redirect hop), never in a sandbox.
- `web_fetch` never hands binary to the model: documents go through `readDocument` (sandbox), everything else binary is a failed result (`classifyFetchBody`, and the NUL check for what is mislabelled).
- `resolvePath` is lexical, never a symlink boundary: POSIX for a POSIX root; for a Windows machine's (`C:/` root) it takes `C:`, `C:/` and `/c/` forms, refuses other drives, UNC and drive-relative paths, compares without case and answers `C:/…`.

## Checkpoints (checkpoints.ts)

- Restore takes each path's oldest record from that turn on, deletes paths that did not exist, and skips destinations that became a symlink or directory.
- Deleting a conversation calls `dropConversationCopies` first (from `destroyConversationSandboxes`). No executor-side sweep: several servers can share one `~/.loxaic`.

## Local workspaces (workspace.ts)

- A `newFolder` workspace's folder is named by the server (`newFolderName`) inside the executor's `defaultRoot`, never by the client.
- On an executor with `makeDir`, a folder outside its `defaultRoot` is only for a request from the session that registered it (`sessionId`, via `authenticateWithSession`); from any other session refuse it. It picks where work starts, not what its commands reach; never describe it as containing the agent.
- A local workspace's `github.reused` is accepted only when `listLocalRepos` (asked of the machine at creation) lists that exact folder with the same repository; its `cloneUrl` is `https://github.com/<repo>.git`, never the client's or the clone's own origin (that is broadcast with the conversation and can carry a token). A repository on a machine is direct only: refuse `isolation: "container"` with `github`, since the clone uses the machine's own GitHub login. A new clone is checked through `parseWorkspaceInput({kind:"github"})` and named by `newFolderName`.
- A folder or worktree Loxaic made on a person's machine is removed only when they ask (the delete dialog's `?folder=remove`, or Storage), never by destroying or reaping a sandbox. `workspace-storage.ts` decides from a fresh `listFolders`, never from a client's path; keeps anything `folderWork` finds work in (uncommitted, unpushed, stashed, files not in git, could not be checked) unless "Remove anyway" named it; removes a worktree with `--force` only for "Remove anyway", or when git refused one that a fresh status (submodules included) finds clean, so git's refusal still guards what changed since the check; shows a folder its check budget did not reach as `unchecked`, never as kept, since a clean-up checks it first; skips a folder a running chat uses; destroys the sandboxes of the chats using it first. Match chats against both the machine's real Loxaic folder path and the announced one (`otherChatsUsing`). Files git ignores do not count as work, and the dialogs say so. "Abandoned" means no live chat on this server uses it.
- A local workspace's `github.worktreeOf` is accepted only on the same `listLocalRepos` check as `reused`, with branches checked as for a new clone; its `path` is `worktreePath()` inside that clone, named by the server. `worktreeOnMachine` refuses a clone whose local config `unsafeGitConfig` flags or whose `remote.origin.url` is not that repository, fetches with nothing that can prompt, makes it with `gitSafeArgs` and `--no-track`, and takes an existing branch only if its `branch.<b>.loxaicworktree` names that worktree; never run `git worktree prune` in the person's clone.
- A device clone (`cloneOnMachine`) uses the machine's own git login with `GIT_TERMINAL_PROMPT=0`; never pass it the Loxaic GitHub token or the egress proxy.

## Workspace prompt (workspace.ts)

- `local` ignores the server's sandbox mode. Take `executorName` from the live executor at creation, never the client.
- Any run offered the `subagent` tool gets `SUBAGENT_SYSTEM_ADDENDUM` through `assembleSystemPrompt`; every untrusted-content wrapper needs its addendum.
- `parseWorkspaceInput` looks the repo up with the owner's token and takes `clone_url` and the default branch from GitHub's answer; ignore any client-sent `cloneUrl` or `pr` — a client-named URL could point the checkout anywhere.
- `REPO_RE` alone admits `..`: refuse traversal segments, and require the lookup's answer to describe a repository.

## Project instructions: reading

- **Never read a container-isolated workspace through the host folder ref (a symlink would read host files such as SSH keys), and never start a container just to read instructions.**
- Every exec read (root, nested, imports, `cksum`) confines by real path against `REAL_ROOT`, re-checked per chunk in `readChunked`; a candidate leading outside is passed over.
- Escape every path written into a block (NUL-separated lookup output, control characters replaced in the scope line).
- Neutralise the closing tag (zero-width space) in the file and everything between the tags, truncation note included.
- Repository files are hostile: code over them must be linear and must not throw (`parseHeadings` walks backwards once; never spread headings into `Math.min(...)`).

## Project instructions: rendering

- The import resolver refuses absolute, `~` and climbing paths lexically; on GitHub a JSON answer (directory, symlink) is not a file.
- Nested dedupe reads the messages being sent (no stored set) and counts only blocks this module appended: an `fs_read` result with the marker at a line start, keyed with its `cksum`.

## Project instructions: updates (instruction-updates.ts)

- A change after the snapshot reaches the model as an `instructions_update` block on the run's own user row (never a new row, never a system-prompt rewrite); `loadHistory` renders it first.
- Use checksums the workspace reported, never computed server-side.
