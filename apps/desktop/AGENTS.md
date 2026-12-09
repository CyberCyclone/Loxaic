# apps/desktop

The Electron app and its supervisor (`src/supervisor/`), which runs an embedded Postgres, the bundled server, the local executor and the tsnet sidecar with no Docker install. These rules cover instance config, IPC, the executor, Tailscale, packaging, updates and signing.

## Instance config and modes

- Instance mode lives in `<dataDir>/config.json` (`supervisor/config.js`), shared by `main.js` and `headless.js`. Its absence is the only first-run signal (onboarding, no stack started): anything that creates a data dir must seed one.
- config.json is renderer-readable: never put database credentials, auth secrets or keys in it. They live in `secrets.json` (0600) and are injected at spawn.
- The supervisor waits for the server's `LOXAIC_LISTENING <port>` stdout line (`supervisor/server.js`); don't change it on one side only.
- `solo` is forced to loopback in `buildConfig` whatever the caller asks; `host` requires a container sandbox.
- Derive `BETTER_AUTH_URL` from the advertised URL, never loopback (better-auth signs cookies for it), and pass `TRUSTED_ORIGINS` and `ADMIN_EMAILS` through to the server.

## IPC and the renderer

- **IPC channels are fixed names and none takes a path, URL or command from the renderer.** `loxaic:pickDirectory` takes no argument, `loxaic:executor.removeRoot` only narrows the list, and `openAuthUrl` opens only the link the sidecar printed.
- Wrap pushed listeners in `preload.cjs` so the renderer never receives Electron's `IpcRendererEvent` (its `sender` reaches back into the main process).
- `power.js` forwards `powerMonitor` events as `loxaic:power`; a wake counts only while the window is showing.
- Name every `BrowserWindow` with `nameWindow(win, appVariant().productName)` (`window-title.js`): otherwise Electron shows the page's `<title>`, which is "Loxaic" in every build, Loxaic Beta's included.

## Dev launch

- Keep `LOXAIC_DEV_STACK` (and any env the root `dev` script passes to a task) in `turbo.json`'s `dev.passThroughEnv`: turbo's strict env mode drops it silently, and the desktop then starts its own stack on :4100 against a different database.

## The local executor

- Folder paths reach the executor only from the native dialog, or as `~/<productName>` from `ensureDefaultFolder`, seeded once (a removed default stays removed). Nothing but `supervisor/executor-store.js` writes `<dataDir>/executor-roots.json` (0600), and every write keeps its other keys.
- `loxaic:executor.setNewAgentsHere` takes a boolean and nothing else; the folder a new agent uses is the main process's own.
- `LOXAIC_E2E_PICK_DIR` stands in for the dialog under test; read it only from the app's own env, with a loud one-time warning.
- Pass the executor's session token only on stdin, first line — never env, argv, disk or logs. `supervisor/executor.js` builds the child env from scratch, plus the fixed Windows names in `WINDOWS_ENV_NAMES` (never a token or credential); `executor.test.js` checks the token is absent. The one stored copy is a headless client's, in `secrets.json` `clientSession` (`supervisor/client-session.js`), filed under its host URL.
- A headless client (`supervisor/client-runtime.js`) makes every decision in `clientRuntimeStep`, mirroring main.js's `syncExecutor`/`syncNode`/`setRunModels`; change the two together. It exits 2 (`EXIT_NOT_SIGNED_IN`) only when nothing will work until someone runs `--join`, and never signs out on an unreachable host.
- `headless.js --join` takes the password only from the terminal (unechoed) or `--password-stdin`, never argv or env; it sends a password only to the scheme typed or https, never falling back to http.
- Change "Run models on this device" only through `setRunModels` in `main.js` (`withRunModels`); a request relayed by the executor goes through it with `remote: true`, which acts only when `remoteRunModelsAllowed`.
- Any of the owner's signed-in sessions (or a stolen token) can turn the node on from afar, with nobody at the machine asked: show `notifyRemoteRunModels` when one does, and never widen what a remote request may do.
- Answer every remote request (`pushNodeState({ force: true })`, past `setNodeState`'s dedup), and report the switch unavailable while suspended (`reportedNodeState`), or the owner waits for the server's timeout.

## Tailscale sidecar

- The auth key goes to the sidecar on stdin and is stored in `secrets.json`, never config.json/argv/env. `setMode` peels it with `extractAuthKey`; absent means keep, empty means forget; never send it back to the form.

## Packaging (`scripts/`)

- `build-server.mjs` must ship everything the server needs at runtime: `node_modules/yaml`, and every file `sandbox.Dockerfile` `COPY`s (e.g. `sandbox/extract.py`). Its required-file list is the check.
- A Windows upgrade runs the uninstaller of the version already installed: fix an upgrade in the new installer (`build/installer.nsh`), never only in the uninstaller. No test runs that script: after changing it, compile it and run its cleanup on throwaway folders, with a locked file, a path over 260 characters and an old uninstaller that fails.
- The installer ends processes only by full path under `$INSTDIR\` or `OLD_RESOURCES` (`endInstalledProcesses`), as given and as `finalPath` resolves them, never by image name (other software runs `postgres.exe`) and never only through PowerShell or `wmic`, which a machine may lack. Never resolve `OLD_RESOURCES` itself (only its parent), and resolve a program on a network or removable drive only when `$INSTDIR` is on one (`isLocalDisk`).
- Never `RMDir /r` a link: NSIS deletes what a junction points to. Check `oldResourcesIsLink` and remove a link with plain `RMDir`.
- After an embedded-postgres bump, run `collectNative` over every platform's tarball; Windows carries the most libraries and no local test sees it.
- Ship the server payload without links (`flatten-modules.mjs`); never deploy it with `node-linker=hoisted`; never follow links in a packaging check.

## Versions and variants

- `parseReleaseTag` accepts only `vX.Y.Z` and `vX.Y.Z-beta.N`; CI's `meta` job uses the same parser, so change both together.
- Electron's major decides the packaged server's Node (Electron 44 is Node 24, like dev; the Docker image is Node 22): bump it only in its own PR, after checking the server's runtime dependencies on that Node (e.g. `undici`, see `apps/server/src/inference/AGENTS.md`).

## Updater (`src/updates/`)

- Bound and catch `beforeInstall()`; the renderer bridge `.catch`es install failures into error state, never `void`s them.
- Updates are off when unpackaged, under `LOXAIC_DISABLE_UPDATES=1`/`--loxaic-no-updates`, or on Linux without `$APPIMAGE`. The Electron e2e must keep `LOXAIC_DISABLE_UPDATES=1`.
- Never verified: electron-updater against a real release, and Windows packaging. Don't claim either works.

## macOS signing

- Every nested Mach-O (embedded Postgres, `tsnet-proxy`) must be signed for notarization; verify with `codesign --verify --deep --strict`.
