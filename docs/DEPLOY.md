# Deploying the app

Two ways to run Loxaic — **self-contained** (one binary, brings its own
Postgres; recommended) or **Docker Compose** (containers for everything; the
dev workflow, and an alternative if you'd rather manage Postgres yourself).
Both serve the same frontend: one universal Expo codebase (`apps/mobile`)
targeting iOS, Android, Web, and (via the web export) Electron.

## Self-contained app (desktop + headless)

One distributable, two invocations:

```bash
cd apps/desktop
pnpm dev         # dev: brings up the embedded stack, loads Metro's web build at localhost:8081
pnpm package     # prod: full build — mac dmg, linux AppImage + deb, windows nsis (untested)
pnpm package:dir # prod, unpacked (skips the installer step — faster iteration)
```

### Desktop (GUI)

**First launch asks what this machine should be**, and the answer is stored in
`<dataDir>/config.json`:

- **Just this machine (Solo)** — the self-contained stack for you alone:
  embedded Postgres + the bundled server on loopback. No Docker/Podman needed.
- **Host for others** — the same stack, bound to your network so other people
  sign in and use its models. You give it a **name**, which is what appears
  against its models in everyone's model picker. Requires Docker or Podman:
  hosting runs other people's agent commands, and the server refuses to start
  without container isolation (see [RUNTIME.md](RUNTIME.md)).
- **Connect to a host** — no local stack at all; the app points at a Loxaic
  running elsewhere.

Settings has a **Server** section for changing a Solo/Host's port, bind
(LAN vs this machine only), public address, and Tailscale exposure later —
Save restarts the embedded stack on the new settings, without an app
restart. A Client can likewise change or re-probe which host it points at
from the same section. (An external PostgreSQL, instead of the embedded one,
has no GUI yet at all — first setup or later.)

A Host can **expose itself on Tailscale** from the same form, with no
Tailscale app installed: the desktop bundles a `tsnet` node that publishes
the server at `https://<name>.<tailnet>.ts.net` (optionally to the public
internet via Funnel), and a Client can connect through the same node. See
[REMOTE_ACCESS.md](REMOTE_ACCESS.md) — including the one-time browser
approval, the MagicDNS/HTTPS prerequisites, and why a tailnet host's first
start briefly restarts its server.

On launch the main process resolves how to reach a server, in order:
`--remote=<url>` / `LOXAIC_REMOTE_URL` (connect to a server elsewhere, skip
everything below) → the embedded-Tailscale proxy (`TSNET_TARGET`) → a
LAN/tailnet candidate that answers `/health` → in dev, a running `pnpm dev`
server on :4000 → **the stored instance mode** → otherwise, first-run
onboarding. Those environment overrides deliberately outrank the stored mode,
so a scripted or test launch always wins. The renderer has no server at its
own origin (`app://` in prod, `localhost:8081` in dev) so the resolved URL is
handed to it via a `contextBridge` preload script — see
[REMOTE_ACCESS.md](REMOTE_ACCESS.md#electron-desktop-app) for the
embedded-Tailscale sidecar.

### Headless (no window)

For server installs — a Proxmox VM/LXC, a bare Linux box, anything you'd
rather not put a display on. Two equivalent ways to invoke it:

- **Convenience, on a machine with a display**: `Loxaic --headless`.
  The GUI binary re-execs itself as plain Node running `headless.js` before
  touching Electron/Chromium at all — best-effort, since a truly
  display-less machine may not let the GUI binary get that far.
- **The real headless path, for systemd**: set `ELECTRON_RUN_AS_NODE=1` and
  invoke `headless.js` inside the packaged app directly. This never
  initialises Chromium, so it needs no display and no `xvfb`, ever.

On Debian or Ubuntu, `infra/proxmox/install.sh` does all of the following
for you (it is what the Proxmox script below runs inside its container):

```bash
curl -fsSL https://raw.githubusercontent.com/CyberCyclone/Loxaic/master/infra/proxmox/install.sh | sudo bash
```

By hand, for the stable app's `.deb` (Loxaic Beta installs to `/opt/Loxaic
Beta/loxaic-beta`): create a system user that owns nothing but its data
directory, add it to the `docker` group (a host refuses to start without a
container engine), and give it a unit. Postgres refuses to run as root, so
the unit must not either.

```ini
# /etc/systemd/system/loxaic.service
[Unit]
Description=Loxaic
Wants=network-online.target docker.service
After=network-online.target docker.service

[Service]
User=loxaic
Group=loxaic
StateDirectory=loxaic
Environment=ELECTRON_RUN_AS_NODE=1
Environment=HOME=/var/lib/loxaic
ExecStart=/opt/Loxaic/loxaic /opt/Loxaic/resources/app/src/headless.js \
  --data-dir=/var/lib/loxaic --port=4100 --as-host --bind lan
KillMode=mixed
TimeoutStopSec=60
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --user-group --home-dir /var/lib/loxaic --no-create-home --shell /usr/sbin/nologin loxaic
sudo usermod -aG docker loxaic
sudo systemctl daemon-reload && sudo systemctl enable --now loxaic
```

The packaged binary also loads `libasound.so.2` and `libgbm.so.1`, which the
`.deb` does not declare: on a minimal server install `libasound2t64` (or
`libasound2`) and `libgbm1`. Local models need `libgomp1`, which every
llama.cpp build links, and on a GPU host `libvulkan1` and `mesa-vulkan-drivers`.

A headless instance reads the same `config.json` the GUI writes, so a machine
set up through the app can be moved to a systemd unit without reconfiguring
it. On a box that has never seen the GUI, add `--as-host` (with optional
`--host-name`, `--bind`, and `--advertise-url`) to configure and start it as
a Host in one step.

#### Joining a host (headless client)

A machine with no screen can also join a host instead of being one: a GPU box
whose models you want in your Loxaic, listed under Settings › Devices like any
desktop. Sign it in once from a terminal, as the service's user and with the
service's data directory, so the unit below finds the session; the password is
asked for and never echoed, and never accepted on the command line:

```bash
ssh -t box 'sudo -u loxaic ELECTRON_RUN_AS_NODE=1 HOME=/var/lib/loxaic /opt/Loxaic/loxaic /opt/Loxaic/resources/app/src/headless.js --data-dir=/var/lib/loxaic --join https://your-host.example --run-models'
```

Type the host's scheme: an address without one is tried over https only, and
a plain-HTTP host must be joined as `http://…` (the password then crosses the
network unencrypted).

It asks for your email and password (and, if the install was a Host or Solo,
to type `yes`: whoever used it loses access; its data stays on disk and its
settings are kept in `config.before-join.json`, which you copy back over
`config.json` to go back), then exits. Stop the install's service first if it is running one. Then run the
same unit with no `--as-host` flags, and with exit code 2 excluded from
restarts:

```ini
ExecStart=/opt/Loxaic/loxaic /opt/Loxaic/resources/app/src/headless.js --data-dir=/var/lib/loxaic
RestartPreventExitStatus=2
```

Started that way it runs no server of its own. It connects out to the host,
offering this machine's folders to agents and, with `--run-models`, its own
llama.cpp models, which you manage from the host under Settings › Devices ›
Manage models. A Host keeps its model library when it joins. You can turn
"Run models" on and off from the host; on the machine, `--run-models` and
`--no-run-models` move it.

The session is kept in the data directory's `secrets.json` (mode 0600) and
shown to the host every hour, which keeps it from expiring. If the host signs
it out (a sign-out everywhere, a password change, a suspended account), the
client stops with exit code 2 within the hour, or as soon as it reconnects;
run `--join` again. `--sign-out` signs it out from the machine. `--password-stdin`
(with `--email`) reads the password from stdin for scripted setups. A headless
client reaches its host by URL (https, or a LAN address); joining through the
app's embedded Tailscale is not supported here.

For the AppImage, extract it first — `./Loxaic.AppImage --appimage-extract`
— and point `ExecStart` at `squashfs-root/loxaic` and
`squashfs-root/resources/app/src/headless.js`. The `.deb` build gives a
stable install path (`/opt/Loxaic` by default) without that extraction
step, which is why the unit above assumes one.

Flags: `--port` (default 4100, or `$LOXAIC_PORT`), `--host` (default
`0.0.0.0`), `--data-dir` (default the platform user-data dir, or
`$LOXAIC_DATA_DIR`), `--as-host`, `--host-name`, `--bind` (`lan` or
`localhost`, persisted with `--as-host`; default `lan`), `--advertise-url`
(persisted with `--as-host` — a reverse proxy or domain other machines
should use instead of this one's own LAN address), `--inference-url`
(deprecated: local models now run in the built-in llama.cpp runtime, and a URL
given here is converted once into an added provider — see
[docs/RUNTIME.md](RUNTIME.md#coming-from-inference_base_url)),
`--mock-inference`, `--reset-password <email>` (see "Resetting a password"
below), `--help`. The GUI's `--loxaic-port`/`--loxaic-data-dir`
names are accepted too, so one set of flags works with either entry point.

The GUI and the headless server share the same data directory by default (an
account created in one signs in from the other) — a machine can move between
"desktop app you look at" and "background service" without a migration step.
`Ctrl-C`/`SIGTERM` drains the server and shuts Postgres down cleanly before
exiting; a `systemctl restart` (or replacing the binary — see Upgrading
below) reuses the existing database.

### Proxmox VE (LXC)

Run one command on the Proxmox host, as root. It creates an unprivileged
Ubuntu 24.04 container, installs Loxaic in it as a headless host, and prints
the address:

```bash
# Loxaic (stable releases)
bash -c "$(curl -fsSL https://raw.githubusercontent.com/CyberCyclone/Loxaic/master/infra/proxmox/create-lxc.sh)"
# Loxaic Beta
bash -c "$(curl -fsSL https://raw.githubusercontent.com/CyberCyclone/Loxaic/beta/infra/proxmox/create-lxc.sh)" -- --channel beta
```

Each channel's scripts are fetched from its release branch (`master` for
stable, `beta` for beta), which only a release moves, so a host only ever runs
an installer that shipped. Stable has no release yet; until it does, use the
beta line.

What the container gets:

- **Docker**, for agent sandboxes and document extraction: the container has
  `nesting=1,keyctl=1`, and the install stops if `docker run hello-world`
  fails, because a host will not start without it.
- **GPUs** (`--gpu auto`, the default, passes every one it finds):
  - AMD and Intel `/dev/dri/renderD*` and `/dev/kfd`, owned by the
    container's `render` group, with the Vulkan loader installed.
  - NVIDIA: every `/dev/nvidia*` node, plus that exact driver version's
    user-space libraries, downloaded from NVIDIA with no kernel module. The
    host needs the NVIDIA driver installed and working (`nvidia-smi`), and
    `/dev/nvidia-uvm` must exist before the container starts, so load it at
    boot on the host (`nvidia-modprobe -u -c=0`).
- **No AppArmor profile for the app.** The `.deb` ships one for Chromium's
  sandbox, and inside a container the kernel enforces it so that the server
  cannot open a socket; a headless install never starts Chromium, so the
  installer disables it when it gets in the way.
- **A data directory** at `/var/lib/loxaic` (`/var/lib/loxaic-beta`),
  untouched by upgrades. One channel per container: the installer refuses
  to put the other beside it.

`create-lxc.sh --help` lists the options: container ID, storage, disk size
(default 64 GB, since models are large), cores, memory, bridge, static
address, `--gpu dri|nvidia|none`, `--version`, `--advertise-url`,
`--tailscale`, `--funnel`. Without a terminal it asks nothing and takes the
defaults.

**Create your account straight away.** The first account becomes the admin,
and sign-up is open to anyone who can reach the address until then.

**Reaching it from anywhere.** `--tailscale` puts Loxaic on your tailnet at
`https://<name>.<tailnet>.ts.net`, through the app's own Tailscale node, so the
container needs no Tailscale install and no TUN device. The name defaults to
`loxaic-<hostname>`, or set it with `--tailscale-name`. The installer prints a
link to approve the machine and waits up to 10 minutes for it. `--funnel` also
publishes that address to the internet with Tailscale Funnel, so a phone
without the Tailscale app can connect. Your tailnet policy must allow Funnel
(the `funnel` node attribute).

While Funnel is on, creating accounts is switched off, because the address is
public (scanners find new Funnel names within minutes). A new install keeps
Funnel off until you have made your account and run `--funnel` again. Both
work on an existing container too, and a plain upgrade keeps the setting:

```bash
pct exec <ctid> -- /usr/local/sbin/loxaic-install --funnel        # publish
pct exec <ctid> -- /usr/local/sbin/loxaic-install --no-funnel     # e.g. to add an account
pct exec <ctid> -- /usr/local/sbin/loxaic-install --no-tailscale  # tailnet off
```

In the Tailscale admin console, turn off key expiry for the machine, or it
leaves the tailnet after about 180 days and needs approving again.

**Upgrading** installs the newest release of the container's channel and
restarts the service, keeping the port, `--advertise-url` and `--host-name` the
install already has. It does nothing when that release is already installed.
The package is checked against the sha512 in its release's feed, which catches
a corrupted download but is not a signature: the feed comes from the same
release.

```bash
pct exec <ctid> -- /usr/local/sbin/loxaic-install
pct exec <ctid> -- /usr/local/sbin/loxaic-install --version 0.0.1-beta.19   # roll back
```

(`pct exec` runs with a `PATH` that leaves out `/usr/local/sbin`, hence the
full path; inside `pct enter`, plain `loxaic-install` works.)
`loxaic-install` is the copy of `install.sh` that was current when the
container was made. To pick up a newer installer, run it from the branch
instead: `pct exec <ctid> -- bash -c "$(curl -fsSL
https://raw.githubusercontent.com/CyberCyclone/Loxaic/beta/infra/proxmox/install.sh)"`.

### Ports and data

| | Server port | Postgres | Data directory |
|---|---|---|---|
| **Self-contained** (GUI or headless) | `4100` default — `LOXAIC_PORT` / `--loxaic-port` | embedded, ephemeral localhost port chosen at startup | platform user-data dir, named for the variant (`Loxaic` / `Loxaic Beta`) — `LOXAIC_DATA_DIR` / `--loxaic-data-dir` |
| **Dev** (`pnpm dev` + Compose) | `4000` | Compose, `localhost:5432` | Compose volume |

A self-contained release build and a dev checkout run **simultaneously on the
same host with zero collisions** — different ports, different Postgres,
separate data. Neither needs the other stopped; quitting either leaves the
other untouched.

### Upgrading

The GUI app updates itself — see "Desktop auto-update" below. For a headless
install, or an install from a `.deb`, replace the binary/`.app`/AppImage with
the new version. Either way the data directory
(embedded Postgres + generated secrets) is untouched, and migrations apply
automatically on next start — a failed migration is a **fatal boot error**
in this mode (`MIGRATIONS_STRICT=1`), not a silent skip, so a broken upgrade
can't leave the app quietly running against a stale schema. No separate
"run migrations" step.

### Resetting a password

There is no email reset. A forgotten password is reset in one of two ways,
and both do the same thing: the account's password is replaced with a
temporary one, every device it was signed in on is signed out, and the next
sign-in with the temporary password goes straight to a "choose a new
password" screen that nothing else can be reached past.

- **An admin resets someone else's**: Admin → Users → **Reset password**. The
  temporary password is shown once, on that screen, for the admin to pass on.
- **Whoever runs the server resets anyone's, admins included** — the way back
  in for an admin who has forgotten their own. Run one of these on the machine
  that hosts the server; it prints the temporary password:

  ```bash
  # Desktop app or headless install (safe while it is running)
  Loxaic --headless --reset-password alice@example.com
  # …or for a systemd install, with the same flags the unit uses:
  ELECTRON_RUN_AS_NODE=1 /opt/loxaic/loxaic /opt/loxaic/resources/app/src/headless.js \
    --data-dir=/var/lib/loxaic --reset-password alice@example.com

  # Docker Compose
  docker compose exec server node dist/reset-password.js alice@example.com

  # A dev checkout
  pnpm --filter @loxaic/server reset-password alice@example.com
  ```

  Run it from a shell, not from a service unit: the password goes to stdout,
  and a journal would keep it. The server must have started once on a version
  with this feature, because the column it sets comes from that version's
  migrations; an older database is refused with a message saying so.

## Docker Compose (alternative / dev)

The stack from `docker-compose.yml` — Postgres, the server, optionally
inference — is unchanged, and is still the dev workflow
(`pnpm dev` + `docker compose up db redis`, or the whole stack via
`docker compose up --build`). See [RUNTIME.md](RUNTIME.md) for the
container-engine and inference matrices, and [`.env.example`](../.env.example)
for every variable either deployment reads.

## Website — served by the Loxaic server

The Fastify server serves the Expo web export on the **same origin as the
API** — no CORS, no mixed content, one URL for everything (LAN or tailnet).
This is true for both deployment shapes above; the self-contained app just
does the build-and-serve step for you.

```bash
# 1. Build the web app
pnpm --filter @loxaic/mobile export:web

# 2. (Re)start the server — it auto-detects apps/mobile/dist
pnpm --filter @loxaic/server dev
```

Then open `http://<lan-ip>:4000` on your network (`:4100` for a
self-contained build), or `https://<machine>.<tailnet>.ts.net` from anywhere
on your tailnet (see [REMOTE_ACCESS.md](REMOTE_ACCESS.md)).

Override the build location with `WEB_DIST_DIR` if you deploy the export
somewhere else. Without a build present, the server runs API-only.

## Expo Go on your phone

**Reviewing a pull request, or the trunk, without running anything locally:**
`scripts/envs.sh` keeps a preview slot and a dev stack on a machine you own,
each with its own Metro server, so a pull request can be opened in Expo Go from
anywhere on your tailnet. See [ENVIRONMENTS.md](ENVIRONMENTS.md).

**Dev iteration** (with your dev machine running):

```bash
cd apps/mobile && npx expo start --tunnel
```

Scan the QR with Expo Go. The app auto-detects the server endpoint
(LAN first, then the tailnet URL — Settings override always wins).

> **Prerequisites (macOS):** raise the file-descriptor limit before starting
> Metro — this monorepo has ~22 k directories (almost all `node_modules`) and
> macOS defaults to 256 descriptors, so Metro's watcher dies with
> `EMFILE: too many open files`:
>
> ```bash
> ulimit -n 130000   # add to ~/.zshrc to make it permanent
> ```
>
> Watchman is the "official" alternative, but on this machine it fails with
> `FSEventStreamStart failed` (macOS FSEvents/TCC); it would need Full Disk
> Access to work. The `ulimit` route needs no daemon and no permissions.
>
> Tunnel mode also needs `@expo/ngrok` (`npm i -g @expo/ngrok`). If the phone
> is on your tailnet or LAN, skip the tunnel: plain `npx expo start`.

### Android emulator

The emulator often can't route to the host's LAN IP, so point it at
localhost over adb instead:

```bash
adb reverse tcp:8081 tcp:8081   # Metro
adb reverse tcp:4000 tcp:4000   # API server
adb shell am start -a android.intent.action.VIEW \
  -d "exp://127.0.0.1:8081" host.exp.exponent
```

(The app's own endpoint detection already falls back to `10.0.2.2:4000`,
the emulator's alias for the host, so the API works without the reverse
tunnel — but Metro needs it.)

**Expo Go runs Metro only.** It cannot open a published EAS update — a
published update is built for a *runtime version* that only a real build of
this app has. To try the current state of `dev` without a dev machine,
install a development or preview build (see Releases below) rather than
reaching for Expo Go.


## Releases and updates

A release is a git tag. Nothing else is committed: `apps/desktop/package.json`,
`apps/server/package.json` and `apps/mobile/app.json` all hold `0.0.0` in the
repository, and `apps/desktop/scripts/stamp-version.mjs` writes the real number
into all three during the release run.

Releases are cut with `scripts/release.sh`, which works out the next version
from the tags that exist and pushes it — nothing is typed by hand and nothing
is committed:

```bash
./scripts/release.sh beta        # next beta of the next patch
./scripts/release.sh beta:minor  # ...of the next minor, or beta:major
./scripts/release.sh promote     # release the beta that is under test
./scripts/release.sh patch       # a release with no beta before it
./scripts/release.sh --dry-run beta
```

| You run | Tag | Mobile | Desktop | Branch moved |
|---|---|---|---|---|
| merge a PR | — | `dev` channel update; the dev stack redeploys | — | `dev` |
| `release.sh beta` | `vX.Y.Z-beta.N` | `beta` channel; when the runtime is new, Loxaic Beta builds → TestFlight + Play internal | Loxaic Beta installers, GitHub pre-release | `beta` |
| `release.sh promote` or `patch`/`minor`/`major` | `vX.Y.Z` | `production` **and** `beta` channels; new-runtime builds → App Store Connect + Play internal | **both** variants' installers, GitHub release | `master` and `beta` |

A release tag publishes to beta as well, so beta is always a superset of
production. Someone who opted in must never end up on an older build than a
stable release — and on the desktop that means the **beta variant is built for
a stable tag too**, because a beta install only ever reads `beta*.yml`.

`promote` tags the commit the beta was cut at, not `dev`'s head: promoting
means releasing exactly what the beta testers have been running, and taking
whatever landed since would ship code nobody tested.

The branch pointers move **after** the release publishes, from the workflow
using `GITHUB_TOKEN` — so `master` means "this shipped" rather than "someone
merged this", and the push cannot trigger another CI run.

A tag builds desktop installers for macOS (arm64), Linux and Windows into a
**draft** release, and only undrafts it once every platform has finished
uploading and the mobile update has published. GitHub's `/releases/latest` and
its Atom feed both skip drafts, so no installed app can see a half-published
release.

### Three apps, one codebase

Dev, beta and production are **separate apps**, not one app in three moods.
Each has its own identity and follows its own update channel, so all three can
sit on one device at once and none of them can be switched onto another's
channel from inside the app:

| `APP_VARIANT` | Name on the device | Identifier | Scheme | Channel | Who gets it |
|---|---|---|---|---|---|
| `dev` | Loxaic Dev | `com.loxaic.app.dev` | `loxaic-dev` | `dev` | you, privately |
| `beta` | Loxaic Beta | `com.loxaic.app.beta` | `loxaic-beta` | `beta` | anyone who installs the beta |
| `production` (default) | Loxaic | `com.loxaic.app` | `loxaic` | `production` | everyone |

`apps/mobile/app.config.js` is where that table lives. It overlays `app.json`
rather than replacing it, because `apps/desktop/scripts/stamp-version.mjs`
writes the release version into that JSON and needs a file to write to; the
config passes `version` straight through. An unset `APP_VARIANT` — `expo
start`, Expo Go, a plain `expo export` — is production, and an unrecognised
one throws rather than quietly building production under a name nobody meant
to ship.

The build profile in `eas.json` carries the matching `APP_VARIANT`, so
`--profile beta` is the only thing that has to be right; the variant, the
channel and the identifiers all follow from it. **A build and an `eas update`
that disagree on `APP_VARIANT` produce an update nobody receives** — the
channel is embedded in the binary, and `expo-updates` only honours a channel
the build already has.

Each variant is also its own **runtime version**: the fingerprint policy hashes
native config, and the bundle identifier is native config. So a release builds
and gates natives per platform *per variant*, and an update published for one
variant's runtime is invisible to the others.

**Beta and production build App Bundles and go to Google Play; only `dev`
builds an APK.** Play has required an App Bundle for new apps since 2021, so
the store profiles take EAS's default rather than naming a `buildType`. The dev
app is the exception because it is never submitted — it is installed from a
link, which needs an installable APK.

Because the variants have different package names, they are **two Play
listings**, not two tracks of one: `com.loxaic.app` and `com.loxaic.app.beta`.
That is what lets a tester keep both installed and update independently, the
same as on iOS and the desktop. A single listing with a `beta` track would mean
one package name and one installable app, which is the model this deliberately
does not use.

### One-time setup

On the Expo account that owns the project:

```bash
cd apps/mobile
npx --yes eas-cli@latest login
npx --yes eas-cli@latest channel:create dev
npx --yes eas-cli@latest channel:create beta
npx --yes eas-cli@latest channel:list   # expect dev→dev, beta→beta, production→production
```

The dev app talks to the dev stack on the box, and that address is baked in at
build time from EAS's own `development` environment rather than from this
repository — so the build and the over-the-air bundle read the same value and
cannot drift:

```bash
npx --yes eas-cli@latest env:set --environment development --scope project \
  --visibility plaintext --name EXPO_PUBLIC_API_URL --value http://<your-box>.<tailnet>.ts.net:43000
```

Whoever installs it can still point it somewhere else from the sign-in screen;
the stored override wins over any baked-in default (see "Endpoint resolution
order" below).

`npx`, rather than a bare `eas`, for two reasons that both bite in practice. A
global `npm install -g eas-cli` lands in the bin directory of whichever Node
version nvm had selected at the time, so it silently disappears from `PATH` the
next time you switch versions — which reads as "command not found" with the
binary still sitting on disk. And `eas.json` here requires `>= 13.0.0`, so a
global copy left over from an older project is refused by this one anyway.
Going through `npx` sidesteps both: it ignores whatever `eas` is on `PATH`
and fetches a current CLI each time — `@latest` is a floating tag, the
opposite of a pin, and that is the point. CI is unaffected:
`expo/expo-github-action` puts a current `eas` on `PATH` itself, which is why
the workflows call it directly.

Secret `EXPO_TOKEN` (an Expo access token) is what lets CI publish; the publish
step fails without one. Both workflows skip themselves entirely on a fork, so a
fork's `dev` never tries to publish to this project.

### Before the first release: credentials EAS has to hold

CI runs `eas build` with `--non-interactive`, which **cannot create
credentials** — it can only use ones that already exist. So each of these is
run once, by hand, from a machine signed in to EAS, and never again.

**Android** needs three things, in this order:

1. **Play Console listings**, one per variant, because they are separate
   packages: `com.loxaic.app` and `com.loxaic.app.beta`.
2. **The first release of each uploaded by hand**, to the **internal testing**
   track. Play refuses an API upload to an app that has never had a release, so
   the very first App Bundle goes through the Play Console UI. The bundle
   itself comes from the bootstrap build below — this step cannot be completed
   until that has run, which is why it is described here and performed after.
   Every later upload can be automated; this is the single most common reason a
   first automated submission fails.
3. **A service account key**, so EAS can upload on your behalf. In Google Cloud
   Console, enable the *Google Play Android Developer API*, create a service
   account, and download a JSON key for it. In Play Console → **Users and
   permissions**, invite the service account's email and grant it release
   permissions on each listing it will upload to (Expo's guide grants Admin on
   the app; the exact minimum is not verified here). Then hand the key to EAS,
   once per variant — CI cannot do this step ("Google Service Account Keys cannot
   be set up in --non-interactive mode"):

   ```bash
   cd apps/mobile
   APP_VARIANT=beta npx --yes eas-cli@latest credentials --platform android
   APP_VARIANT=production npx --yes eas-cli@latest credentials --platform android
   ```

   For each: *Google Service Account* → the **Play Store submissions** entry (not
   FCM V1) → upload the JSON. The same key can serve both listings if it has
   access to both. Without a key, every Android build finishes and never reaches
   Play. A key EAS holds but Play has not authorised fails differently — "The
   service account is missing the necessary permissions" — meaning the app
   permissions above are missing, or a new service account's access has not taken
   effect yet, which can take up to a day.

The first interactive build per variant is also what makes EAS generate and
store the upload keystore, so run one before relying on CI. **Android's first
build must not auto-submit** — Play refuses an API upload to an app that has
never had a release, which is the whole reason for the by-hand step above:

```bash
cd apps/mobile
APP_VARIANT=beta npx --yes eas-cli@latest build --platform android --profile beta
APP_VARIANT=production npx --yes eas-cli@latest build --platform android --profile production
```

Download each `.aab` from the build page and upload it in Play Console, on the
**internal testing** track — the same track `eas.json` pins every later
submission to, so nothing reaches users until you promote it yourself. Play's
new-app flow steers a first release towards *Production*, and for
`com.loxaic.app` that would put the very first Loxaic build in front of every
user, from a step whose purpose is only to register an upload key. From then on
`--auto-submit-with-profile` works, and CI uses it.

**Getting that binary into the store is not optional**, whichever way it gets
there. A release tag cut at the same fingerprint finds this build already
finished and therefore builds and submits nothing — correctly, since the binary
would be identical — so if the bootstrap build never reached the store, the
store stays empty and the first release looks like it did nothing.

To retry a submission that genuinely failed — **not** a first upload Play
refused for having no prior release, which only the manual upload above fixes —
name the build rather than re-running a release:

```bash
cd apps/mobile && npx --yes eas-cli@latest submit --platform <ios|android> --profile beta --id <build-id>
```

`--id` re-sends that exact build, so it is the wrong tool for anything the
store has already accepted: Apple answers ITMS-4238 and Play refuses a reused
`versionCode`.

**iOS** needs an Apple Developer account, and four things set up in this
order:

1. **App Store Connect records**, one per variant, because they are separate
   apps: `com.loxaic.app` ("Loxaic") and `com.loxaic.app.beta` ("Loxaic
   Beta"). A submission cannot create them. **Copy each record's Apple ID into
   `apps/mobile/eas.json` as `submit.<variant>.ios.ascAppId`** — App Store
   Connect → Apps → the app → App Information → Apple ID, a number, not a
   secret. Non-interactive `eas submit` cannot find the record from the bundle
   identifier, so CI refuses to submit without it ("Set ascAppId in the submit
   profile (eas.json) or re-run this command in interactive mode"), and because
   submission happens server-side after the build, the release run can still go
   green. `submit.beta.ios` has Loxaic Beta's; `submit.production.ios` stays
   empty until the Loxaic record exists, and the first stable tag's iOS
   submission fails until it is filled in.
2. **An App Store Connect API key** (Users and Access → Integrations → App
   Store Connect API, role App Manager). Download the `.p8` — Apple lets you
   download it exactly once.
3. **Credentials, uploaded to EAS rather than to GitHub**, per variant:

   ```bash
   cd apps/mobile
   APP_VARIANT=beta npx --yes eas-cli@latest credentials --platform ios
   APP_VARIANT=production npx --yes eas-cli@latest credentials --platform ios
   ```

   For each: a **Distribution Certificate** and an **App Store provisioning
   profile**, then *App Store Connect API Key* → upload the `.p8`.

4. **One bootstrap build per variant**, for the same reason as Android — it is
   what registers the certificate and profile against a real build, and it is
   what puts a binary in TestFlight for the first release to find:

   ```bash
   cd apps/mobile
   APP_VARIANT=beta npx --yes eas-cli@latest build --platform ios --profile beta --auto-submit-with-profile beta
   APP_VARIANT=production npx --yes eas-cli@latest build --platform ios --profile production --auto-submit-with-profile production
   ```

EAS holding the key is the point: no Apple credential reaches this
repository's CI. The alternative —
`ascApiKeyPath`/`ascApiKeyId`/`ascApiKeyIssuerId` in `eas.json`, or the
`EXPO_ASC_*` environment variables with the `.p8` as a GitHub secret — would
put one there for no benefit. The mobile side of a release run therefore needs
exactly one secret: `EXPO_TOKEN`.

**What a release then does:** `eas build --auto-submit-with-profile` hands each
finished build to its store — iOS to TestFlight (beta) or App Store Connect
(production), Android to that variant's Play listing on the **internal testing
track**.

Nothing goes live without you. EAS *uploads*; it does not release. An external
TestFlight group needs a Beta App Review, an App Store release needs the button
in App Store Connect, and a Play release means promoting the internal build to
production in Play Console. That is deliberate: a tag push should never reach
every user unreviewed.

A JS-only release produces **no new store build at all**, which is correct and
worth expecting: the runtime version has not moved, so everyone gets the update
over the air and the TestFlight and Play version numbers stay where they are.

### Over-the-air updates are not signed

EAS restricts update code signing to its **Enterprise** plan, so on any other
plan the apps trust whatever bundle EAS serves for their channel. That leaves
two things as the whole defence for every installed app:

- **2FA on the Expo account** that owns the project.
- **`EXPO_TOKEN`**, which can publish to every channel — beta and production
  included. Treat a leak as "someone can run code on every phone with Loxaic
  installed": revoke the token in your Expo account settings under Access
  tokens, create a new one, and `gh secret set EXPO_TOKEN` again.

Signing is possible without Enterprise only by serving updates ourselves —
expo-updates speaks a published protocol, and a self-hosted update server can
sign with a key it holds. That is a project, not a setting. Do not add
`codeSigningCertificate` to the app config while updates come from EAS: a build
that embeds a certificate rejects every unsigned update for as long as it is
installed.

### Native builds

`runtimeVersion` uses the `fingerprint` policy, so a change to native code or
dependencies produces a new runtime version and an update published for it
reaches no existing binary. Runtime versions are **per platform** as well as per
variant — the fingerprint hashes native config, which differs between iOS and
Android — so one `eas update` publishes two updates for two runtimes. The
release workflow asks EAS, for each platform separately, whether a finished
build of that variant already exists for the runtime that platform's update was
just published for, and starts one only when none does — a JS-only release costs
no build. Force one with the `force_native_build` input on a `workflow_dispatch`
run.

Stamping never changes the runtime version by itself: `stamp-version.mjs`
writes only `version` fields, and the fingerprinter ignores
`version`/`buildNumber`/`versionCode`.

### Desktop auto-update

The desktop app checks GitHub Releases for a newer build, downloads it, and offers a restart
from Settings → Updates. There is nothing to choose: **Loxaic and Loxaic Beta are separate
applications**, each following its own releases, and a beta tester installs the beta app rather
than flipping a switch inside the stable one.

| | `LOXAIC_VARIANT` | Installs as | Bundle id | Data directory | Follows |
|---|---|---|---|---|---|
| Stable | `production` (default) | Loxaic | `com.loxaic.desktop` | `…/Loxaic` | `/releases/latest` |
| Beta | `beta` | Loxaic Beta | `com.loxaic.desktop.beta` | `…/Loxaic Beta` | every release's `beta*.yml` |

The separate data directory is not cosmetic: one directory shared by two installs would be two
servers on one embedded Postgres, and a beta able to corrupt the stable install's database is
not a beta anyone should run.

**Upgrading past this change signs you out once.** Electron keeps its renderer profile —
session, theme, local preferences — in `userData`, which is derived from the app's name. That
name was previously missing and fell back to the package name, so an older build stored it
under `Application Support/@loxaic/desktop` and a newer one reads `Application
Support/Loxaic`. Your **database is untouched** and all conversations are intact; you simply
have to sign in again. Nothing has been released yet, so this affects development builds only.

**Why the beta variant is built for stable tags too.** With `allowPrerelease` alone,
electron-updater walks the releases feed, takes the newest entry *whether or not it is a
prerelease*, and asks that release for `latest*.yml` — so a beta install would replace itself
with the stable app the first time a release tag landed. The beta variant therefore publishes
its own `beta*.yml` on **every** tag, and pins `autoUpdater.channel = "beta"` so that is what
it asks for. A beta tester receives every release, always as the beta app.

Neither variant ever walks backwards: `allowDowngrade` stays false. (Assigning `channel` sets
it true as a side effect, so the code puts it back immediately afterwards — order matters, and
there is a test for it.)

Nothing installs itself behind your back: the download is automatic, the restart is a button.

**What the channel verifies, and what it does not.** On macOS a signed, notarized build is
verified by the OS on install. On Windows and Linux the installers are **not signed**, so the
only integrity check on a downloaded update is the `sha512` in `latest.yml`/`beta.yml` — a file written
and uploaded by the same CI job, into the same GitHub release, as the installer it describes.
That means anyone who can write an asset to a release (a compromised `GITHUB_TOKEN` or runner,
a hijacked build-time dependency with an install script, a stolen maintainer token) can ship a
trojaned installer with a matching hash, and every install would fetch it automatically and run
it on the next restart. Until Windows signing exists, treat desktop auto-update on Windows as
convenient rather than trustworthy, and keep the release workflow's write access as narrow as
it is.

**The account name is part of that trust.** Every installed desktop app fetches updates from
`CyberCyclone/Loxaic`, the name in `apps/desktop/src/updates/release-repo.cjs`, baked into each
build's `app-update.yml` when it is packaged. Nobody else can create a repository under an
account you hold, so the exposure is the account itself. Renaming or deleting `CyberCyclone`
frees that name for anyone to register. Whoever does can create `Loxaic` under it, which ends
GitHub's redirect: every installed app then follows their releases, and downloads and runs one
on its next restart, with nothing here compromised. Never rename or give up the `CyberCyclone`
account. If it ever has to change, register the old name again straight away (a new
organisation is enough) and keep it.

**Checks are off** — with the reason shown in Settings rather than a silent no-op — in a
development build, when `LOXAIC_DISABLE_UPDATES=1` or `--loxaic-no-updates` is given, and on
Linux unless the app is running as an AppImage. A `.deb` is owned by the package manager;
update it the way you installed it.

Restarting into an update stops the embedded Postgres, the server, the executor and the
Tailscale sidecar first, and waits for them — the installer is about to replace the binary
those children were spawned from.

### macOS: signing and notarization

A macOS release build is signed with a Developer ID Application certificate and notarized by
Apple, so Gatekeeper opens it without a right-click-Open workaround. Both are driven entirely
by environment variables — nothing in `apps/desktop/package.json` names a certificate or an
Apple account:

| Secret | What it's for |
|---|---|
| `CSC_LINK` | The `.p12` certificate (base64-encoded, or a URL electron-builder can fetch) |
| `CSC_KEY_PASSWORD` | The passphrase the `.p12` was exported with |
| `APPLE_ID` | The Apple ID to submit the notarization request as |
| `APPLE_APP_SPECIFIC_PASSWORD` | An [app-specific password](https://support.apple.com/en-us/102654) for that Apple ID — never the account password |
| `APPLE_TEAM_ID` | The Developer Team ID the certificate belongs to |

#### Where these go

**The `.p12` file is never put anywhere in this repository, and there is no env file to edit.**
Both of those are the obvious guesses and both are wrong, so, concretely:

- **The `.p12`** stays outside the checkout — your home directory, or a password manager. It is
  read exactly once, by the `base64` command below, and nothing in the project ever refers to a
  path to it. Note that `.gitignore` does *not* cover `*.p12`: a certificate dropped into the
  checkout would be committable, which is reason enough to keep it elsewhere.
- **The five variables** are **GitHub Actions repository secrets**, not shell exports and not a
  file. GitHub injects them into the release build; `.github/workflows/release.yml` already
  reads all five in its `desktop` job. Add them at
  **Settings → Secrets and variables → Actions → New repository secret**
  (`https://github.com/CyberCyclone/Loxaic/settings/secrets/actions`), or from a terminal:

  ```bash
  # CSC_LINK is the certificate itself, base64-encoded — not a path to it.
  base64 -i ~/DeveloperID.p12 | gh secret set CSC_LINK

  # The remaining four prompt for the value, so it stays out of shell history.
  gh secret set CSC_KEY_PASSWORD
  gh secret set APPLE_ID
  gh secret set APPLE_APP_SPECIFIC_PASSWORD
  gh secret set APPLE_TEAM_ID
  ```

  Confirm with `gh secret list`, which shows names and update times and never values.

  **Know what a repository secret is.** It is readable by a workflow run on *any* branch — by
  anyone with write access who pushes a branch whose workflow echoes it somewhere they control,
  and by any compromised third-party action already in the dependency graph. What these five
  authorise is signing software as you, which is a materially different thing to hand out than
  a test API key. To narrow that, `release.yml`'s `desktop` job names a GitHub Actions
  **environment** called `release`: create it under **Settings → Environments**, move the five
  secrets into it, add required reviewers, and limit its deployment branches to tags. Only a run
  someone approved can then reach the key. Until you do that, the line is inert and the secrets
  resolve from the repository as before.

  **If the certificate ever leaks**, revoke it at [developer.apple.com](https://developer.apple.com/account/resources/certificates)
  → Certificates, then issue a new one and replace `CSC_LINK`. Knowing that ahead of time is
  the difference between a bad hour and a bad week.

Nothing local needs configuring for the everyday case: with **no** Developer ID certificate in
your keychain, `pnpm --filter @loxaic/desktop package` falls back to an unsigned build with a
warning rather than failing. If you *do* have one, electron-builder discovers it automatically
and will sign — and, with `notarize: true`, submit to Apple — so pass
`CSC_IDENTITY_AUTO_DISCOVERY=false` for that one command to keep a local build deliberately
unsigned. To sign with a *specific* certificate instead, pass the same variables for that one
command — there is still no file, and the password is read without echo so it never lands in
your shell history:

```bash
read -rs "?Certificate password: " CSC_KEY_PASSWORD   # zsh; bash: read -rsp "Certificate password: " CSC_KEY_PASSWORD
export CSC_KEY_PASSWORD
CSC_LINK=$(base64 -i ~/DeveloperID.p12) pnpm --filter @loxaic/desktop package
```

The `$(base64 …)` form is the one part that looks safe and isn't quite: it puts the whole
certificate into the environment of that command and every child of it, readable by any
process running as you and captured by anything that dumps the environment on a crash.
Harmless on a personal laptop; on a shared build box, prefer a file your user alone can read
and `CSC_LINK=/path/to/DeveloperID.p12`, which electron-builder also accepts.

Set as repository secrets, they take effect automatically in `release.yml`'s macOS build —
electron-builder imports the certificate into its own throwaway keychain and submits for
notarization once packaging finishes. Missing all five is not an error: a contributor's local
`pnpm --filter @loxaic/desktop package:dir` produces an unsigned build with a log warning, which
is what makes local development possible with no Apple account at all. Missing *some* of the
three notarization variables **is** an error, deliberately — a half-configured secret set should
fail loudly rather than notarize incorrectly.

To build unsigned on a machine that happens to have some other certificate in its keychain, set
`CSC_IDENTITY_AUTO_DISCOVERY=false` rather than editing the config — it's a per-invocation
choice, not a committed one.

Verifying a real signed, notarized build (needs a release actually built with the secrets
above):

```bash
codesign --verify --deep --strict Loxaic.app   # every nested binary signed, recursively
codesign -d --entitlements :- Loxaic.app         # confirm the three hardened-runtime grants
spctl -a -vv -t install Loxaic.app               # "accepted", source=Notarized Developer ID
xcrun stapler validate Loxaic.app                # the notarization ticket is stapled on
```

## Endpoint resolution order (native apps)

1. Settings → endpoint override (never probed, always wins)
2. `EXPO_PUBLIC_LAN_API_URL` — probed via `GET /health` (1.5 s timeout)
3. `EXPO_PUBLIC_API_URL` (tailnet) — probed the same way
4. Platform default (`localhost:4000`, Android emulator `10.0.2.2:4000`)

Web builds skip probing: they're same-origin with the API.
