# apps/server/src/permissions

Per-command `bash` permissions (`bash/`), command rules, isolation, and the model permission check for auto mode outside isolation. The command string is the model's, so every parser here takes hostile input.

## Parsing (`bash/parse.ts`)

- Judge `bash` per simple command: split across `&& || ; | &`, newlines, `( )`, `$( )` and backticks, in a single pass with the 16 KB and nesting caps.
- Anything not understood for certain (loops, `eval`, process substitution, a computed command name) is unparseable, and an unparseable command asks.

## Decision order (`bash/policy.ts`, `decideBash`)

- A command is only as allowed as its least allowed part. Per part: the person's deny rules, ask rules, allow rules, then built-in always-ask (`git push`, gh writes, non-GET `gh api`, `sudo`), then the built-in read-only set (`bash/readonly.ts`), then the mode: manual asks; auto runs it in an isolated sandbox, else goes to the permission check; planning refuses.
- In auto mode outside isolation an allow rule never skips the check: it lifts "always ask" and is sent to the check (`allowed`, `allowRules`), a redirect into a temporary folder included (`isCheckableRedirect`); one anywhere else outside the workspace, or into `.git`, still asks the person. Keep that a list of places allowed, never of places refused. A wholly read-only command still runs unchecked, rule or not.
- An ask the mode alone does not explain carries its `reason` to the client as `ask_reason`; never set it beside `check`.
- In planning, user allow rules do not count, and planning's refusal is judged before ask rules (an ask rule must not turn a refusal into an approvable prompt).

## Read-only set (`bash/readonly.ts`)

- Read-only decides who is asked; it is not containment. Never add `curl`, `wget`, `git ls-remote <url>`, `awk`, `xargs`, `tee` or an interpreter.
- A part qualifies only with: no write redirect (except `/dev/null`), nothing under `/dev/tcp`, a bare command name, only cosmetic env prefixes (never `PAGER`/`GIT_PAGER`/`GH_PAGER`), and none of `sed -i` or a `w`/`e` flag, `find -exec`, `sort -o`, `git -c`, `git diff --output`, `rg --pre`/`--pre-glob`/`--hostname-bin`, `gh api` with fields.
- **`ghApiIsReadOnly` is a flag allowlist**: every method given, in every form (`-X GET`, `-XDELETE`, `-X=DELETE`, combined shorthands, repeated `-X` where the last wins) must be GET; refuse method-override headers; any flag not on the list makes it not read-only.
- In auto mode outside isolation, `fs_write`/`fs_edit` into `.git`, outside the workspace, or under `~` goes to the permission check (`isSensitiveWrite` in `isolation.ts`).
- Known residual risk: git textconv and filter drivers in a model-written `.git/config` still run under read-only commands.

## Command rules (`bash/rules.ts`, `store.ts`)

- A rule is plain words with an optional trailing `*`, matched word by word against the unquoted argv.
- Allow rules match strictly: no unusual env prefix, no redirect outside the working directory or into `.git`. Deny and ask rules match loosely (basename, ignoring both) — erring there only asks more.
- The validator refuses `*` alone, shell syntax, and a wildcard on an interpreter or wrapper (`python *` allows every program).
- "Allow always" records only what the server proposed (`rules` on `approval.request`), never a client-named rule: command plus subcommand levels, or the exact command for `rm`/`curl`/interpreters. Offer nothing if any part needing approval lacks an exact rule.
- Rules are one row each in `command_rules`, read once per run; "Allow always" also adds to the run's in-memory list. Record only the run sender's "always".

## Isolation (`isolation.ts`)

- Isolated means a server container with no network: the sandbox row's `limits.network`, else the setting. GitHub workspaces, host mode, networked containers and local workspaces are never isolated.

## Permission check (`check.ts`)

- The check is one message from `permissionCheckPrompt`: the policy, environment facts (`isolationFor`'s `where`, roots), and in per-check nonce fences the person's own messages (`personRequests`: `user` rows with an author, text blocks only), their allow rules that cover the action, the agent's earlier tool calls (`priorCalls`: name and arguments), the scripts the command runs (`scriptsForCheck`) and the action. Never add the agent's prose, a tool's output, a file it read or a progress note, and never send it `tools` or a `conversationId`.
- Read a script for the check only through the run's own shell (`readForCheck`, `READ_FOR_CHECK_SCRIPT`), with the path as an argument and `READ_ONLY_BASH_ENV`, capped at `SCRIPT_MAX_BYTES` (`cutToBytes`); say when it is missing, cut or changed earlier in the same command. Read only a regular file that is not a link, never under `/proc`, `/sys` or `/dev`, never a home dotfile outside the workspace (compared by real path, whatever form a path is written in), and never one whose name or real path `mayHoldSecrets`.
- Resolve a script's path through the command's `cd`/`pushd` (`follow`, on `Segment.flow`): only a `cd` certain to have happened in that shell counts (`&&`, or `|| exit`). After any other, or for a path with a variable in it, mark it `unresolved` and read nothing. After a git command that can change the working tree (`rewritesTree`), every later script is `modifiedBefore`.
- Never let something that runs go unsaid: count scripts past `SCRIPTS_MAX` (`notRead`), read preloaded files (`preloadsOf`), show a project script with its `pre` and `post` (`packageScriptLines`). Leave one out only where package.json says it does not run (`notRun` in `scriptsForCheck`), before the limit is applied.
- `priorCalls` stops at the call being checked, found in the newest message with its id: call ids repeat between messages.
- The history gets only what the rest of the prompt leaves of the check model's window (`historyBudget`). Say what `historyText` and `requestsText` leave out.
- Only a `VERDICT: ALLOW` in the reply text allows, and reasoning is never read. `parseVerdict` reads every drift toward asking: disagreeing or unreadable `VERDICT:` lines are unparseable; the risk is the worst `RISK:` line anywhere, and HIGH or an unreadable `RISK:` line asks; a missing risk is absent, never low. `SERVES`, `UNSURE` and `RECOMMEND` are shown to the person and never change the verdict. Ask once more, and only once, for a reply that cannot be read (`canAskAgain`), in the same check conversation, and never send that reply back; an ALLOW then stands only if the first reply was empty or a bare ALLOW (`NOTHING_AGAINST`), never by a list of objections. A stop records the call as stopped.
- An ASK at low or medium risk is refused back to the agent (`checked-refused`, `checkRefusalText`); the third in a row (`CHECK_REFUSALS_BEFORE_ASKING`, reset by any call that runs and whenever the person is asked) asks the person. HIGH, an unreadable reply, an error or a check a person stopped asks the person at once, with `check` on the approval saying why.
- Pass the check's judgement (`judgementFields`) on `check` (asked), on `permission` (`classifier`, `checked-refused`) and, once the person answers, on `permission` as `asked` with their `answer`. Keep `scripts` off a stored result, and their contents out of the check's own stored prompt (`permissionCheckRequest`).
- Show the check what an action does, since its `effect` is shown as fact: a write's content (`writeAction`, capped), a fetch's URL. Tell it where the action runs: `WHERE_FETCH` for `web_fetch`, never the sandbox's network.
- In auto mode, `web_fetch` is checked whatever the isolation, unless `toolset.trusted()`: on the allowlist the run began with.
- "Allow always" on an approval the check sent (`gate.check`) grants nothing beyond `bash`'s proposed rules; never trust the whole tool from it.
- Choose its model and effort only through `chooseReviewer` (`reviewer-choice.ts`), read when the check is made (`chatCheckPick`, `loadReviewerPicks`), never captured at the run's start and never the run's own thinking level. Refuse any model `isOnOthersDevice`, whoever chose it. One that cannot be used asks the person at once (`assertModelUsable`); never check on the run's own model instead.
- On the run's own model it runs under the run's slot. On another, give that slot back first (`runCheck`): two runs each holding one while waiting for the other's never end. Its usage row has `purpose = 'permission_check'`, no `message_id`, and the check's own conversation.
- Give the check no time limit. Only `watchCheck` (`streams/runs/checkRun.ts`) ends one early, and the first ending wins: after `checkOrAsk` awaits anything, take `watch.close()`'s ending over the verdict. A routine's `approvalDeadline` covers the check and the question after it as one wait (`callWait`).
- Every exit of a check says exactly one `check.end` (`openCheck`'s `end`).
- Offer a retry (`setRunCheck`) only while checking or on a question whose check gave no verdict, never on a deliberate ASK. A retry puts `refusals.consecutive` back to what it was.
- `conversations.permission_check_choice` holds every person's choice by user id: read only the asker's (`storedChatPick`), and never send the column (`publicConversation`).
