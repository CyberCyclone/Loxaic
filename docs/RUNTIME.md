# Runtime: container engine + inference backend

Loxaic runs two ways — see [`DEPLOY.md`](DEPLOY.md) for the full comparison:

- **Self-contained** (the packaged desktop app, or its `--headless` /
  `headless.js` entry): embeds its own Postgres, no container engine needed
  to chat at all. A container engine is only relevant for the **Code/Agent**
  feature's sandboxed tool execution — and even that has a no-isolation
  fallback that needs no engine (`SANDBOX_MODE=host`, see below).
- **Docker Compose**: containers for everything — Postgres, agent sandboxes,
  and (optionally) inference.

Either way, the pieces below — which container engine, and which inference
backend — are independent choices; pick what fits your hardware.

## Container engine (agent sandboxes)

The server talks to containers through [dockerode](https://github.com/apocas/dockerode),
which speaks the **Docker Engine API** — not "Docker" specifically. Any engine
that exposes that API works, and is **auto-discovered**: the default socket is
tried first, then common Podman locations (rootless on Linux, the
`podman machine` socket on macOS/Windows), then Colima's — re-probed live, so
starting the engine after Loxaic is already running needs no restart.

An admin can also pick the engine explicitly in the app (**Settings → Agent
Sandbox**): Docker and Podman are offered as choices, with whichever isn't
installed greyed out, plus a Custom option that takes a socket path. That
choice is stored server-side and applied without a restart. Setting
`CONTAINER_SOCKET` in `.env` (see [`.env.example`](../.env.example)) pins the
socket instead and makes the GUI control read-only — see
[Where settings live](#where-settings-live) below.

| Engine | Platforms | Socket | Notes |
|---|---|---|---|
| **Docker Desktop** | Mac, Windows, Linux | default | Easiest on Mac/Windows. Free for personal/small-business use. |
| **OrbStack** | Mac | default (drop-in) | Lighter/faster than Docker Desktop on Mac; fully compatible. |
| **Colima** | Mac, Linux | `~/.colima/default/docker.sock` | Free, open-source Docker Desktop alternative. |
| **Podman** | Linux, Mac, Windows | auto-discovered, or `podman machine inspect` prints it | Fully open-source, daemonless. Rootless by default. |
| **Docker Engine (native)** | Linux, Proxmox LXC/VM | default | What you're likely running on a Proxmox host or VM already. |

The `loxaic-sandbox` image is built automatically on first use if it isn't
already present (from `infra/docker/sandbox.Dockerfile`, or a copy the
packaged app ships) — nothing needs to build it ahead of time. Only agent
sandboxes need the engine — inference does not go through it (see below), so
this choice has no bearing on GPU access for the model.

### No engine? `SANDBOX_MODE`

`SANDBOX_MODE` picks how agent tool calls (bash, fs_read/write/edit, grep,
glob) actually run:

| Mode | Behavior |
|---|---|
| `container` (default) | Isolated via the engine above. If none is reachable, sandboxed tool calls fail with an instructive message (which engine/socket was tried, and the two ways to fix it) — chat and everything else keeps working. |
| `host` | **No isolation** — commands run directly on the machine Loxaic is on. An explicit opt-in: logs a prominent warning at boot and on first use. Only enable this if you trust everything the agent might be asked to run. |
| `off` | Sandboxed tools are disabled entirely; the agent falls back to read-only/no-tool behavior. |

`GET /v1/config` reports the current mode and whether it's actually usable
right now (`{"sandbox":{"mode":"container","available":false,"reason":"…"}}`)
— useful for a client to show *why* before a tool call fails mid-run.

### What a sandbox can and can't do

Agent tool calls run in a container that is deliberately unprivileged:

| | |
|---|---|
| **User** | non-root (`loxaic`, uid 1001) — cannot write the image's own `/usr/bin`, `/etc`, `/lib` |
| **Capabilities** | none at all (`CapDrop: ALL`), and `no-new-privileges` so none can be regained |
| **Network** | none, unless an admin enables it (see below) |
| **Memory / CPU / pids** | 512 MB, 1 CPU, 4096 processes |
| **Per user** | an allocation: 2.5 GB, 5 CPUs and 5 running sandboxes by default |

The root filesystem is deliberately *not* read-only: it would need tmpfs mounts for the working
directory and `/tmp`, whose pages count against the same memory limit, so a large repository
clone or document extraction would be killed rather than isolated — and every system directory
is already unwritable to a non-root user, so it would buy very little.

The per-user allocation exists because every other limit is per *container*: without it, one
person with many open conversations could hold several times the whole budget on a shared host.
A user's running sandboxes may together hold at most their allocation's memory and CPUs, and
there may be at most its number of them; paused sandboxes hold none of it. An admin sets the
default in Settings → Agent Sandbox and can override it for one person in Admin → Users (a
custom image whose limits exceed the default needs that). A start that would not fit is
refused, never made room for: the person pauses one of theirs in Settings → Sandboxes.
`SANDBOX_MAX_PER_USER` pins the number for everyone.

### Sandbox network access

Sandbox containers get **no network** by default (`NetworkMode: none`):
everything running in there was directed by the model, so an outbound
connection is an exfiltration path. An agent that needs to install
dependencies (`npm install`, `pip install`) needs it turned on — an admin can
do that in **Settings → Agent Sandbox**, or a deployment can pin it with
`SANDBOX_ALLOW_NETWORK=1`.

Two things to know: it takes effect on the *next* sandbox (a container's
network mode is fixed at creation, so changing the setting stops the running
ones), and it does not apply to host mode, where sandboxes always have the
host's own network. `web_fetch` is unaffected either way — it always runs on
the server, behind an SSRF guard, never in the sandbox.

**Starting an agent chat in a GitHub repository requires this.** The clone
happens inside the sandbox, and so does every `git push` and `gh` command, so a
deployment with network off cannot offer it; the workspace chooser says so and
points at this setting. `SANDBOX_EXTRA_HOSTS`
(`name:ip`, comma-separated; `host-gateway` is accepted as an ip) adds
`/etc/hosts` entries to networked sandboxes, for reaching a service on the host
machine by name from Linux or Podman. Which token that clone uses, and what it
has to be allowed to do, is the next section.

### Connecting GitHub (which token, and which permissions)

Agent chats that work in one of your repositories need a GitHub personal access
token, connected per user under **Settings → GitHub**. A token rather than a
GitHub app: there is nothing to register, no callback URL, and it works the same
for a deployment nobody outside it can reach.

**Both kinds of token work.**

| What Loxaic does | Fine-grained token | Classic token |
|---|---|---|
| List and find your repositories | Metadata: Read | `repo` |
| List branches, clone the repo | Contents: Read | `repo` |
| Push your branch | Contents: Read and write | `repo` |
| Open a pull request | Pull requests: Read and write | `repo` |
| Read issues with `gh issue view` | Issues: Read | `repo` |

Metadata: Read is mandatory and GitHub adds it for you as soon as you select any
other repository permission. In practice a fine-grained token wants **Contents:
Read and write** plus **Pull requests: Read and write**.

#### Two fine-grained settings that are easy to miss

- **Repository access.** Either "All repositories", or "Only select
  repositories" with every repo you intend to work in listed. A repo that is not
  on that list does not exist as far as the token is concerned.
- **Resource owner.** Yourself, for your own repos. For an organisation's repo
  you have to pick the organisation, that organisation has to allow fine-grained
  tokens at all, and an owner may have to approve your token before it starts
  working. Until then it is `pending` and answers as though it had no access.

#### Why "Connected" is not the same as "it works"

Connecting validates the token by asking GitHub who you are, and GitHub answers
that for a fine-grained token holding **no permissions whatsoever**. So a green
"Connected" proves the token is yours and nothing else. Two further things
compound it: fine-grained tokens report no scope list, so the connection screen
has nothing to show you, and listing a repository needs only Metadata, so a repo
you cannot actually clone still appears in the picker.

The clone is where it used to surface, inside a sandbox, minutes later, reported
only as GitHub's own misleading wording:

```
remote: Write access to repository not granted.
```

That message says *write* even when the missing permission is **Contents: Read**
and the operation was a read-only clone. Loxaic now checks Contents when you
pick a repository, so a token that cannot reach the code is refused up front,
naming the permission to add, rather than failing in a container later.

#### How a sandbox reaches GitHub without your token

The token never goes into a sandbox. The agent (and the Inspector's Git panel)
runs ordinary `git` and `gh` there, and Loxaic's server sits in between as a
proxy: it adds your token to requests for `github.com` and `api.github.com`,
and lets a GitHub workspace write only to its own branch and its own pull
request. Pushing to `main`, deleting a branch, merging or closing a pull
request, and anything in another repository are refused, and the agent is told
why. Reads reach whatever your token can read, so a fine-grained token limited
to the repositories you want an agent in is the safer choice. Only an agent
chat started in a GitHub workspace goes through the proxy; no other chat or
sandbox has GitHub access through Loxaic.

The proxy starts with the server. It listens on loopback, which Docker Desktop,
OrbStack and Colima containers reach as `host.docker.internal`; on Linux it also
listens on the Docker bridge's gateway (usually `172.17.0.1`), which is how
containers reach the host there. A host firewall that blocks containers from
reaching the host blocks this too.

| Variable | Default | What it does |
|---|---|---|
| `EGRESS_PROXY_BIND` | `127.0.0.1`, plus the bridge gateway on Linux | Addresses to listen on, comma-separated. Never a public one. |
| `EGRESS_PROXY_PORT` | an ephemeral port | Pin the port, for a firewall rule. |
| `EGRESS_PROXY_HOST` | the bridge gateway on Linux, else `host.docker.internal` | The address containers are told to use. |
| `EGRESS_CA_DIR` | `./egress-ca` (the desktop app: its data folder) | Where the proxy's certificate authority is kept. Its key is a secret. |
| `GITHUB_WEB_URL` | `https://github.com` | Where git traffic for github.com is sent. For testing only. |

In Docker Compose the server is itself a container. Compose sets up no sandbox
engine, so this only matters if you add one: then set `EGRESS_PROXY_BIND` to an
address the sandbox containers can reach, and `EGRESS_PROXY_HOST` to match.

A folder on your own machine (a local workspace) does not go through the proxy:
there the agent uses your own `git` and `gh` login, as you would.

#### There are no built-in GitHub tools any more

Earlier versions set up GitHub's MCP server when you connected a token. Agents
now use `git` and `gh` instead, and upgrading removes that server. If you want
GitHub's MCP tools in plain chats as well, add it yourself under **MCP
Servers** as an HTTP server (`https://api.githubcopilot.com/mcp/`) with an
`Authorization: Bearer <token>` secret.

### How long a workspace lasts

An agent's sandbox is where its work actually lives — the files it edited, the
repo it checked out, the dependencies it installed — so it is kept, not
cleaned up:

| After | What happens | Default | Setting |
|---|---|---|---|
| Idle for a while | The container **stops**. Nothing is lost; the next message starts it again exactly as it was | 4 hours | `idleStopMs` / `SANDBOX_IDLE_STOP_MS` |
| Unused for a long time | The workspace is **deleted**, along with anything uncommitted in it | 30 days | `reapAfterMs` / `SANDBOX_REAP_AFTER_MS` |
| The conversation is deleted | The workspace is deleted immediately | — | — |

Deleting on the long timer can be switched off entirely (`reapEnabled` /
`SANDBOX_REAP_ENABLED`), in which case workspaces are kept until their
conversation is. That trades disk for certainty, and which way to trade is a
deployment decision — a machine hosting a team accumulates a stopped container
per conversation that ever ran a tool.

Stopped workspaces cost disk, not memory or CPU, and do not count against the
per-user sandbox allocation, which is about running ones. The
retention terms are shown to users in the agent Inspector before they start
work, and a workspace nearing deletion says when.

Durations are stored and pinned in **milliseconds**; the settings screen shows
hours and days. `reapAfterMs` must be longer than `idleStopMs` — a workspace is
always paused before it can be deleted — and the API rejects a pair that isn't.

### How many chats can use the model at once

Local model servers cache the *prompt prefix* of the last request they served.
Two conversations taking turns therefore evict each other's cache and both pay
a full prompt re-evaluation on every message — on a 14.5k-token thread that is
the difference between 312 ms and 14.5 seconds, per step.

So runs queue. A chat beyond the limit waits and is shown its place ("Queued ·
#2") rather than appearing stuck. A run that stops to ask permission for a tool
gives its place up while it waits for you and takes it back first afterwards.

The limit follows the model server by default:

| Backend | Resolved limit |
|---|---|
| Host models, one enabled | Its *Max concurrent predictions* setting (llama.cpp's `--parallel`) — it really does keep that many prompt caches |
| Host models, several enabled | 1 — runs on two different models side by side would make llama.cpp swap models mid-reply |
| An added llama.cpp host (`--parallel N`) | N |
| LM Studio | 1 — it reports nothing about slots |
| Anything else | 1, or the provider's own setting |

An admin can pin a number in **Settings → Agent Sandbox → Concurrent runs**, or
a deployment can pin it with `INFERENCE_MAX_CONCURRENT_RUNS`. Setting it higher
than the server can actually hold makes *every* conversation slower and reports
no error, so raise it only to match what the model is configured for.

### Auto mode's permission check

In auto mode, a shell command that is not read-only runs without asking only in
a sealed sandbox (a container with networking off). Anywhere else — a GitHub
workspace, a networked sandbox, host mode, a folder on the user's own machine —
the model is asked first whether it may run. The check is shown the user's own messages, the agent's earlier tool
calls and the current contents of any script the command runs, but never the
agent's own words or any tool's output, so text the agent read cannot argue it
into running something. It never reads a file that may hold credentials (`.env`,
keys, dotfiles in the home folder), a link, or anything under `/proc`. It
answers with what the command will do, how risky it
is, which of the user's requests it serves, what it could not establish and
what it recommends.

The user's "Allowed" command rules do not skip the check. It is told which of
them cover the command, so a push or a pull request comment they allow can run
where it serves what they asked for, while deleting a repository under a broad
rule like `gh *` can still be stopped. A push, a GitHub write or `sudo` whose
output goes into `.git`, or anywhere outside the workspace but a temporary
folder, still asks the user. Pushing, GitHub writes and `sudo` that no
rule covers always ask the user, without a check, as do commands under an
"Always ask" rule. In manual mode a rule runs its command outright.

A clear yes runs the command. A no at low or medium risk goes back to the agent
with the reason, so it can find another way; the third in a row asks the user,
and the count starts again after that.
An answer that cannot be read is asked for once more, in the same check. A high
risk, or still no readable answer, asks the user at once. Every call the check
judged keeps its verdict and reason on its card, including what the user
answered.

A check has no time limit. While one runs, the chat shows which command it is
about and which model it is on, and the user can open it to watch it work, allow
or deny the command themselves, stop the check (which asks them), or change its
model and effort and check again. That change lasts for that chat, for the person
who made it. A check that failed or was stopped offers a retry beside the usual
answers. In a routine, the "Wait when nobody is there" setting covers the check
and the question after it together: when it runs out the command does not run and
the routine carries on. Each check is kept with the chat's sub-agents, under
**Permission checks**.

The check is a separate prompt of its own, a few thousand tokens with the
conversation's messages and calls in it. By default it runs on the run's own
model, asked to think as little as that model allows whatever the run itself
is set to. Each person can choose another model and effort for their own runs in
**Settings → Approvals & progress → Permission check**, including a model on
their own device, never one on someone else's. An admin sets the default for
everyone else in **Settings → Server → Auto mode permission check**. Another model
on a single-GPU llama.cpp host can unload the model the run is using.

### Runs nobody is watching

A sub-agent or a routine has no time limit. Progress checks decide whether it
carries on, and a model that sends nothing for an hour is given up on. That is
up to four hours where it may be writing a tool call, since not every server or
device passes one on as it is written. Two variables bound it further, in the
desktop app too:

| Variable | Default | Effect |
|---|---|---|
| `UNATTENDED_RUN_LIMIT_MS` | none | The most working time one gets, in milliseconds, before it is told to answer with what it has. `14400000` is four hours. |
| `UNATTENDED_REPLY_CHARS` | `400000` | The most one reply may write, thinking included (about 100,000 tokens). Past it the reply is cut and the run told to go another way; if the next reply does the same, with no step finished in between, it is told to answer. Not for a message that a person sends in a routine's conversation. |

### Hosting for others requires a container engine

The desktop app runs in one of three modes, chosen at first launch and stored
in `<dataDir>/config.json`:

| Mode | What it is | Container engine |
|---|---|---|
| **Solo** | The self-contained app for one person on one machine | Not required — `SANDBOX_MODE` stays fully flexible (`off`/`host`/`container`) |
| **Host** | The same stack, exposed so other people sign in and use its models | **Required.** The server refuses to boot otherwise |
| **Client** | No local stack; joins a host by URL | Not applicable |

The Host requirement is enforced in three places, so it can't be sidestepped:
onboarding won't complete without a reachable engine, a server started with
`LOXAIC_HOSTING=1` and a non-container sandbox mode **fails its boot** with a
named error, and `PATCH /v1/admin/settings/sandbox` refuses to switch away
while hosting.

The reason is narrow and worth stating plainly: hosting means running *other
people's* model-directed commands on your machine. `host` mode has no
isolation at all (it says so itself — commands run directly on the host, with
its filesystem and network), and `off` leaves no isolation story for a later
switch. Neither is defensible once the work isn't yours. A Solo install is
your own machine running your own commands, so it keeps the choice.

### The terminal

The agent screen has a terminal panel (the `>_` button in its header, once a
conversation has a workspace). It opens a shell **in that workspace**, wherever
it is: a container sandbox on the server, a host-mode directory, or a folder on
your own machine.

What you get depends on where it opened, and the panel says which:

| Workspace | Shell | What that means |
|---|---|---|
| Container sandbox | Real terminal (PTY) | Prompt, colour, `Ctrl-C`, arrow keys, `vim` — click into it and type |
| Host mode, or a local workspace | Bash over pipes | Commands run and output comes back, but there is **no prompt and nothing echoes**; use the line input at the bottom |

A local workspace with container isolation opens its shell *inside* that
container, so `pwd` is `/home/loxaic/repo` rather than the folder's path on
your machine — the folder is mounted there.

The pipe-mode limitation is deliberate rather than unfinished: a real terminal
on those two would need a native module (`node-pty`), and the packaged desktop
app runs its server and executor under Electron's own Node, where a binding
built for system Node will not load. A container gets a PTY for free because
the terminal lives inside the container.

Two more things worth knowing:

- The terminal opens where the agent's own commands run — the checkout, not the
  home directory above it. Under container mode that changed in #62; a
  `POST /v1/sandboxes/:id/exec` with no `workdir` now lands in
  `/home/loxaic/repo` too, matching host mode and the documented contract.
- Opening the panel never *creates* a workspace. If the conversation has not run
  a tool yet there is nothing to open, and it says so; a paused workspace is
  resumed.

### Local workspaces: an agent working in a folder on *your* machine

From the desktop app, an agent conversation can run in a folder on the machine
you are sitting at — even when the model and the server are somewhere else.
The desktop app keeps a small **executor** process connected to the server
(`/ws/executor`), and a conversation whose workspace is **Local** sends its
tool calls there instead of to a server sandbox.

- It works in every desktop mode, **Client included**: a laptop joined to a GPU
  box can have the agent edit a project on the laptop.
- Folders are chosen with the OS's own folder dialog, in the workspace chooser
  ("Choose a folder on this machine…"). Nothing else can add one — not the
  server, not a page. The executor refuses anything outside those folders,
  resolving symlinks, on every request.
- Two isolation choices, made at chat start and fixed afterwards:
  - **Direct** — commands run as you, in that folder, with no sandbox. Fast,
    and everything on your machine is reachable.
  - **Container** — the folder is mounted into a container on your machine and
    the agent sees it and nothing else of your filesystem. Offered only when
    Docker or Podman is running there; the first one builds the sandbox image,
    which takes a few minutes.
  Either way, anyone you share the chat with as an editor is running commands
  on your machine — the chooser says so.
- The server's own sandbox settings (`SANDBOX_MODE`, network access, the Host
  requirement above) do not apply: nothing runs on the server.
- Close the desktop app and the machine goes offline; a tool call then fails
  with "Your machine … is offline — open the Loxaic desktop app there and try
  again" rather than waiting. Nothing in the folder is ever deleted by Loxaic.
- Where things live: chosen folders in `<dataDir>/executor-roots.json`; the
  executor itself is `dist/executor.js` beside the bundled server, so a dev
  launch needs `pnpm --filter @loxaic/desktop build:server` first (the chooser
  says so if it is missing).

### Where settings live

Sandbox configuration resolves **environment variable > stored setting >
default**:

- **Stored** — what an admin sets in **Settings → Agent Sandbox**, saved in the
  `server_settings` table and applied at runtime (no restart). Requires the
  admin role; other users see a read-only status view.
- **Environment** — `SANDBOX_MODE`, `CONTAINER_SOCKET`, `SANDBOX_ALLOW_NETWORK`,
  `SANDBOX_IDLE_STOP_MS`, `SANDBOX_REAP_ENABLED`, `SANDBOX_REAP_AFTER_MS`, `SANDBOX_CUSTOM_IMAGES`,
  `INFERENCE_MAX_CONCURRENT_RUNS` pin their field. A pinned field is rejected by the API (`409`) and shown as
  "set by environment" in the GUI, so a Compose file, systemd unit, or the
  desktop supervisor stays authoritative when it sets something explicitly.

A deployment that sets none of these is fully configurable from the app; one
that sets all of them ignores the GUI entirely. Both are supported.

## Postgres

**Self-contained**: embedded automatically (via [`embedded-postgres`](https://www.npmjs.com/package/embedded-postgres)) —
data lives under the app's user-data directory, on an ephemeral localhost
port chosen at startup. No container engine, no separate install, nothing to
configure. See [`DEPLOY.md`](DEPLOY.md) for the exact data-dir/port defaults
and how they coexist with a dev stack on the same machine.

**Docker Compose**: unchanged — the `db` service (`postgres:17-alpine`), same
as always.

## Host models (llama.cpp)

Loxaic runs **llama.cpp itself**. An admin opens **Settings → Host models**,
searches HuggingFace, downloads a model, and switches it on; from then on it is
in everyone's model picker under *Built-in*. There is no backend URL to
configure. External backends (OpenRouter, OpenAI, another llama.cpp or LM Studio
host) are added separately under **Settings → Model Providers**.

A run told to stop, and each progress check, asks llama.cpp to end the model's
thinking after a set number of tokens (4,000 for the answer, 256 if it is asked
for a second time, 1,000 for a check). On a llama.cpp server you added yourself,
that replaces the server's own `--reasoning-budget` for those requests, even a
lower one: Loxaic cannot read the option there. For a model Loxaic runs, a lower
`reasoning-budget` set on the model wins.

### The runtime installs itself

The first time an admin opens Host models, Loxaic looks at the hardware, picks
the llama.cpp build that uses the GPU, downloads it from llama.cpp's GitHub
releases, checks it against a SHA-256 recorded in this repository, and starts
it. That is the same arrangement LM Studio uses for its runtimes, with one
difference: the build is **pinned** (`apps/server/src/llama/runtime-manifest.ts`)
rather than "whatever is newest", because it is a binary the server executes.
Updating llama.cpp is a reviewed change to that file.

| Machine | Build chosen automatically |
|---|---|
| **macOS (Apple Silicon)** | Metal |
| **Linux / Windows with NVIDIA** | CUDA 13 (driver 580+) or CUDA 12 (525+); Vulkan with an older driver |
| **Linux / Windows with AMD or Intel** | Vulkan — Linux needs the Vulkan loader (`libvulkan1`) |
| **ROCm** | Not chosen automatically; pick it under Runtime settings |

Runtime settings on the same screen override the backend and choose which GPUs
to use. **By default only GPUs with at least 4 GB free are used**, so neither a
small display card nor a card another program (LM Studio, a game) has already
filled ends up with part of a model.

**The CPU is never chosen automatically.** With no usable GPU, the screen says
so and offers the CPU as an explicit choice, with a warning that only small
models (a few billion parameters) reply at a usable speed. Choosing the CPU on a
machine that *has* a GPU gives a stronger warning naming the GPU that would sit
idle. `LLAMA_BACKEND=cpu` in the environment is the operator saying so directly.

Downloaded models and the runtime live under `LLAMA_DIR` — `<data dir>/llama`
in the desktop app, `./llama` beside a bare server (gitignored). Models are many
gigabytes; the screen shows free disk space and refuses a download that would
leave less than 2 GB. Installing a llama.cpp build keeps the same 2 GB free: it
stops, and removes what it wrote, if downloading or unpacking would go past it.

### Running another version of llama.cpp

**Change version** on the runtime card lists every official llama.cpp release,
newest first, with pre-releases labelled. Download one, then switch to it:
switching restarts the runtime and unloads every model. A chosen version stays
until you change it, across Loxaic updates; only the bundled version follows
Loxaic's own pin.

Loxaic is tested with the bundled version. Another one may not start, may ignore
some model settings, and shows no memory placement detail. If it will not
start, the card says why and offers **Switch back to the bundled version**;
nothing falls back on its own.

- **Official releases** are checked against the SHA-256 GitHub publishes for
  the file. A release with no published checksum is listed but cannot be
  installed.
- **Third-party builds** (a fork, or your own build) are added by a direct
  https link to an archive containing `llama-server`: `.tar.gz` or `.tar.xz`,
  and `.zip` on macOS and Windows. You may give its SHA-256; a download that
  does not match is discarded. Either way the hash of what was downloaded is
  shown. The server runs whatever the link serves, so add only builds from a
  source you trust. A Windows CUDA build must include its CUDA runtime DLLs.

| Variable | Effect |
|---|---|
| `LLAMA_RUNTIME_TAG` | `bundled` or a release tag such as `b11342`. Pins the version; the screen shows it read-only. |
| `LLAMA_CUSTOM_RUNTIMES` | `off` removes third-party builds: none can be added or run. |

With Docker Compose the server does not run llama.cpp itself, so there is no
version to choose on the screen: the version is the `inference` service's image
tag in the Compose file.

### Passing your own options to llama.cpp

For an option the settings do not cover, add it as a row under **Extra
llama.cpp options**: on a model's settings for that model, or under **Runtime
settings** on the runtime card for every model. A name is an option from
`llama-server --help` without its dashes (`keep`, `cache-reuse`, `ngl`); a switch
takes `true` or `false`. A model's own row wins over the same option set for
every model, and saving the runtime card's rows restarts the runtime.

Each name is checked against the running build's own option list, because
llama.cpp refuses to start at all on an option it does not know. Options Loxaic
sets itself, the router's own address and key, and anything that downloads,
serves files or changes the log are refused, with the reason. A value is not
checked until a model loads: one llama.cpp cannot read makes that model fail to
load, and its row shows llama.cpp's reason. After switching to a version that
does not have an option, the row is kept but not passed, and the screen says so.

### Choosing a model

Search by model name, by publisher, or both (`unsloth/qwen`). Every result and
every quant carries a **Will fit / Might fit / Won't fit** label: the model's
weights on the GPU, a KV cache for the context, against the memory of the GPUs
in use (or system RAM, on the CPU). A download labelled *Won't fit* asks first.
llama.cpp itself leaves layers on the CPU, in system RAM, when a model almost
fits, which is the *Might fit* band.

The weights on the GPU are **llama.cpp's own figure**, not the file size. Some
models keep large tensors off the GPU: Qwen4's n-gram table (10–20 GB) is read
from disk as needed, so a file far larger than the GPU can still fit. When a
quant list opens, Loxaic reads each quant's header from HuggingFace (about
11 MB for a large model, a few KB for a part holding only a table), lays it
out as a sparse file the size of the real one, and asks the running build's
`llama-fit-params` where each tensor would go; nothing is downloaded but the
headers, and the stand-in files are removed straight away. Downloaded models
are measured from their own files. Until a quant is measured, and whenever it
cannot be (no build installed yet, a disk without sparse files, a build too old
to load the model), its label is worked out from the whole file size and says
**(estimate)**; a build that cannot load the model also says why, in
llama.cpp's own words. A search result is labelled by its measured quants once
its list has been opened, and otherwise by an estimate for a typical 4-bit quant.

The GPU memory counted is what is **free right now** on the GPUs in use, added
across all of them, plus what Loxaic's own loaded models hold (they would be
unloaded to make room) — never another program's share. Each GPU row shows
"free of total", and a model's settings sheet says how the figure is made up,
including what other programs are using: two 30 GB cards with LM Studio holding
26 GB of one have about 34 GB to offer, not 60.

### Which models stay loaded

Several models can be loaded at once, as memory allows. When a model that is
not loaded is asked for and there is no room, Loxaic unloads the least recently
used models until it fits. **Pinning** a model (the *Keep loaded* switch)
keeps it loaded: it loads straight away, again after every restart, and is
never unloaded to make room. If pinned models leave no room for the model
someone chose, they are told so and asked to pick a loaded model or ask an
admin to unpin one; nothing else is unloaded. The model picker marks the models
that are loaded, since those answer without waiting for a load.

Downloads resume after a pause or a restart, and every file is checked against
HuggingFace's own SHA-256 before it is used. Gated models (Llama, Gemma and the
like) need a HuggingFace token — under Runtime settings, or `HF_TOKEN` — and
their terms accepted on huggingface.co.

### Loaded models, and where their memory is

The Downloaded list says which models are loaded, with a **Load** or
**Unload** button on each. A model kept loaded can't be unloaded until *Keep
loaded* is turned off. Saving a loaded model's settings reloads it with them
straight away, or once the reply it is giving ends. While llama.cpp restarts,
the runtime card says what it is doing until the kept-loaded models are back.

A loaded model shows a bar of where its memory is: on the GPUs (VRAM, or
unified memory on a Mac), in RAM, or read from the model file on the SSD as it
is needed. On Linux the GPU figures are measured from the process itself, so
memory the driver had to move out of VRAM (because two models were loaded
together, say) shows up as a warning. So does a model llama.cpp split into
more pieces than its GPUs need, which is what leaving *GPU layers* on
automatic did to Qwen3.8-Flash-Next. Set it to *All on GPU*.

Models with a **per-layer lookup table** (Qwen3.8-Flash-Next's is 27.5 GB) have
a *Lookup table* setting. **SSD** reads its rows from the model file as they are
needed, and the system keeps recent ones in spare RAM. **RAM** copies the whole
table into memory when the model loads. Both ran at the same speed on
Flash-Next. VRAM is not offered: the bundled llama.cpp stops loading the model
if the table is put on a GPU.

### Per-model settings

Each downloaded model has a Settings sheet with everything LM Studio offers when
loading a model: context length, GPU offload (how many layers on the GPU),
MoE experts on the CPU, KV cache offload and type, flash attention, threads,
batch sizes, parallel predictions, memory mapping, the vision projector, seed,
and default sampling (temperature, top-k/p, min-p, penalties). They are set once
by an admin and **apply every time the model loads, for everyone**. A live
estimate says whether the model still fits with what has been chosen. Blank
means llama.cpp's own default. A blank context length is the model's full
trained length when it fits on the GPU; when it does not, llama.cpp shortens it,
but never below 32,768 tokens for each conversation it serves at once (or the
trained length, if shorter): past that it moves weights to system RAM instead,
which is slower but keeps the context long enough for Loxaic's tools. Setting
GPU layers or MoE layers on the CPU turns that adjustment off: llama.cpp then
loads a blank context at the full trained length, as it does on the CPU. A
llama.cpp version too old to know the 32,768 floor shrinks to its own 4,096.

### Vision models

A vision model is the weights plus a small *projector* file. The download dialog
offers the projector alongside the model (on by default for a vision model), and
the model's settings can switch vision off to save memory. Without a projector,
image attachments are still saved but the model cannot see them, and the chat
says so.

### Multi-token prediction (MTP)

Some models were trained with a *multi-token-prediction head* that guesses the
next few tokens, which the model then checks in one pass. The replies are the
same and come faster, by about 1.3–1.7× on one conversation at a time. With
several conversations running at once it was measured *slower*, so it only pays
off with **Max concurrent predictions** at 1.

- **Turning it on.** It is a per-model setting in the model's Settings sheet,
  and is offered only to a model that has a head.
- **Where the head comes from.** Some models carry their head inside the model
  file (Qwen3.8-27B). Others publish it as a separate file in their repository's
  `MTP/` folder (Qwen3.8-Flash-Next). Download that file from the Settings sheet,
  or tick "Include MTP head" when downloading the model. The model stays usable
  while the head downloads.
- **Heads that cannot be used.** Heads with `shared` in their name borrow the
  model's own tensors, which the bundled llama.cpp cannot do yet, so they are
  listed but disabled.
- **When llama.cpp can't load a model with MTP on**, the chat says what stopped it
  and where to turn MTP off. The bundled llama.cpp crashes loading
  Qwen3.8-Flash-Next with unsloth's MTP head (ggml-org/llama.cpp#29811).
- **What to expect.** Qwen3.8-27B runs about 2.2–2.4× faster with MTP on (16 to
  35–39 tokens a second on three V620s), at 3 drafted tokens, which is
  llama.cpp's default.
- **Is it helping?** Each reply's usage line, and the Stats screen per model,
  say what share of the drafted tokens the model accepted.

### Docker Compose

In Compose the server does not run llama.cpp itself (`LLAMA_MODE=attach`): the
`inference` service runs it in router mode against the same `llama` volume, and
the server downloads into that volume and tells the router when to re-read its
model list. Give the container your GPU with the matching override:

```bash
docker compose -f docker-compose.yml -f docker-compose.vulkan.yml up -d   # AMD/Intel/NVIDIA via Vulkan
docker compose -f docker-compose.yml -f docker-compose.cuda.yml up -d     # NVIDIA via CUDA (Container Toolkit)
docker compose -f docker-compose.yml -f docker-compose.rocm.yml up -d     # AMD via ROCm (tuned for gfx1030)
```

Without one the container sees no GPU and runs models on the CPU, and the Local
models screen says so. The images are llama.cpp's `full-*` ones rather than
`server-*`: they carry `llama-fit-params` beside `llama-server`, which is how
the sidecar answers the server's fit questions (see *Choosing a model*). With a
`server-*` image the labels stay estimates. The router is never open: the server writes a key into
the shared volume (`router.key`) that the sidecar starts with, and port 4002 is
published on loopback only. Set `LLAMA_API_KEY` for both services to choose
the key yourself. **Containers on macOS cannot reach the GPU at all**, so
on a Mac run Loxaic itself natively (the desktop app, or `pnpm dev`) and let it
manage llama.cpp.

### Coming from `INFERENCE_BASE_URL`

`INFERENCE_BASE_URL` (and the desktop's `--inference-url`) used to name the
backend Loxaic talked to. It is no longer read. A deployment that still sets it
has that backend converted **once**, at the first boot of this version, into an
added provider called *Migrated backend*, and every conversation, routine and
recently-used entry that named one of its models is pointed at it. Nothing is
lost; remove the variable once you have seen the provider appear.

## Document attachments

Plain text, Markdown, CSV, JSON, HTML, and source-code attachments always
work — they're just UTF-8 bytes, decoded on the server with no parser
involved, so they need nothing extra beyond a running server.

**PDF and Office formats need a container sandbox.** DOCX, XLSX, PPTX, ODT,
RTF, EPUB, and PDF are all extracted inside the same `loxaic-sandbox` image
agent tool calls use, never on the server itself — so `SANDBOX_MODE` must be
`container`, with an engine actually reachable (see
[Container engine](#container-engine-agent-sandboxes) above).
`web_fetch` reads these formats the same way, up to 25 MB; without a container
the call fails with that reason and the run carries on.

**`host` does not count for this.** It runs tools directly on the machine, so a
parser reading an untrusted document there is reading it on the server, with the
host's own filesystem and network and none of the container's limits. Under
`host` or `off`, those uploads are rejected outright rather than stored as files
nothing can safely read, and the app shows a modal explaining why. Every text
format above still works regardless of the sandbox setting.

Nothing extra needs installing for this: the extraction tooling is baked into
the sandbox image, which builds itself on first use. The image tag is derived
from a hash of its build inputs, so changing the Dockerfile or the extraction
script rebuilds it automatically rather than leaving an already-built host on
a stale image.

The extracted text is what actually reaches the model — inlined as plain
text, the same way an OpenAI-compatible backend has no other way to accept a
document. Extraction is **text only**, matching what Claude does with the same
formats: images embedded in a document are not read or interpreted. There's no
rendering step and no `mmproj` equivalent for documents, so a scanned or
image-only PDF with no text layer — or a DOCX that is one big screenshot —
extracts to nothing useful, the same limitation the underlying tools have.

## Putting it together

```bash
# Self-contained app: no container engine needed at all to chat.
# For agent sandboxes, install Docker or Podman — nothing else to configure,
# it's auto-discovered. Without one, SANDBOX_MODE=host or =off still work.
open Loxaic.dmg   # or: ./loxaic --headless

# Docker Compose — Linux with a GPU: everything in Docker
docker compose -f docker-compose.yml -f docker-compose.vulkan.yml up -d

# Docker Compose — Proxmox / AMD ROCm
docker compose -f docker-compose.yml -f docker-compose.rocm.yml up -d

# Docker Compose — Podman anywhere
podman machine start
docker compose up -d   # CONTAINER_SOCKET is usually unnecessary now (auto-discovered);
                        # `docker compose` itself still needs DOCKER_HOST or podman-compose
```

See [`docs/REMOTE_ACCESS.md`](REMOTE_ACCESS.md) for exposing whichever setup
you land on to other devices.
