# infra

Dockerfiles and container entrypoints (`docker/`), the Proxmox install scripts (`proxmox/`), the sandbox image and its document extractor (`docker/sandbox.Dockerfile`, `docker/sandbox/extract.py`), the environments' Compose file (`envs/compose.yml`), and the Go `tsnet-proxy` sidecar the desktop embeds. These rules cover what other code depends on in each.

## Sandbox image

- The image needs util-linux `setsid -w` for killing a command's process group (absent from busybox/Alpine); re-check it on any base-image change.
- The image tag is a hash of `sandbox.Dockerfile` and everything under `sandbox/`, so editing either rebuilds every deployment's image once. Anything the Dockerfile `COPY`s must also be staged by `apps/desktop/scripts/build-server.mjs`, or packaged installs fail to build the image.

## Dev image (`docker/dev/`, #320)

- `loxaic-dev` is built `FROM sandbox` (`docker-bake.hcl`'s named context), never by copying `sandbox.Dockerfile`; run `selftest.sh` after any change, under the flags in its header.
- Keep `loxaic-test.sh` the agent's only way to run a lane: detached, one at a time, egress variables stripped for test runs. Its lane names are documented in `docs/developing-loxaic-in-loxaic.md`.
- Pin Chrome for Testing and the Android packages by version (and the command-line tools by SHA-1), never `latest`.

## Document extraction (`docker/sandbox/extract.py`)

- **Run the zip decompression-bomb guard (entry count, total declared size, per-entry ratio, read from the central directory) before opening any zip-based format.** Every format except PDF and RTF is a zip; never inflate to decide.
- Extraction reads and never executes: no macros, embedded scripts or PDF JavaScript.

## llama.cpp sidecar (`docker/llama-router.sh`, attach mode)

- The server mints `router.key` (0600) in `LLAMA_DIR`; `llama-router.sh` waits for it before starting the router with it. Without the key the router answers any browser tab.
- Compose publishes 4002 on loopback only (`127.0.0.1:4002`); never bind it to `0.0.0.0`.
- The script writes `--list-devices` to `router-devices.txt`, `--help` to `router-help.txt` and `--version` to `router-version.txt` in the shared volume; the server reads all three (CPU warning, extra-option checks, the weight-measurement cache key). Keep the file names in step with the server.
- Use llama.cpp's `full-*` images: `server-*` lack `llama-fit-params`, which the `fit-requests/` loop runs. That loop takes one relative path per request and builds every argument itself (devices from the preset); never let a request supply a flag.
- The models volume is mounted at the same path in the server and the sidecar, because the preset names model files absolutely.

## Environments (`envs/compose.yml`)

- Slot containers get no Docker socket and no host credentials; never mount `/var/run/docker.sock` (it hands the deployed code the daemon). `scripts/envs.sh` sends this file from the workstation, not from the deployed commit.

## Proxmox scripts (`proxmox/`)

- Users run `create-lxc.sh` as root on their Proxmox host straight from `raw.githubusercontent.com`; each channel's scripts come from its release branch (`script_ref`: stable→`master`, beta→`beta`), never `dev`.
- `install.sh` checks a `.deb` against the sha512 in its release's feed before `apt-get install`; keep `feed_deb_entry` in step with electron-builder's feed (fixture: `apps/desktop/scripts/__tests__/fixtures/proxmox/`).
- One channel per machine: each has its own `/opt` directory, user, unit and `/var/lib` data directory, and `install.sh` refuses the other beside it.
- Keep both scripts runnable under macOS's bash 3.2 (no `mapfile`, no associative arrays, guard empty-array expansion); `proxmox.test.js` runs them there.
- Run `main` behind `LOXAIC_SOURCE_ONLY`, never a `BASH_SOURCE` check: under `curl | bash` that check is false and nothing runs.
- Every path the scripts inspect goes through `$ROOT` (`LOXAIC_TEST_ROOT`), and every command is one a test can fake on `PATH`.
- Values written into the unit's `ExecStart` must exclude `%` and `$`, which systemd expands.
- Print `pct exec <ctid> -- /usr/local/sbin/loxaic-install` with its full path: `pct exec`'s `PATH` has no `/usr/local/sbin`.
- `install.sh` edits only `host.tailnet` in the app's `config.json`, rewritten in place (owner and 0600 kept); never a Tailscale auth key, which belongs in `secrets.json`. Keep the log lines `wait_for_tailnet` matches in step with `apps/desktop/src/headless.js`.

## tsnet-proxy

- Its stdout line protocol (`AUTH_URL`, `LISTENING`, `SERVING`, `STATUS`) is parsed by `apps/desktop/src/supervisor/tsnet.js`; change both together.
- The auth key arrives only on stdin (`--auth-key-stdin`), never argv or env.
