import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * infra/proxmox/{create-lxc,install}.sh run as root on a Proxmox host and in
 * the container it makes. Every Proxmox, apt, systemd and network command is
 * a fake on PATH that logs its argv, and every absolute path the scripts
 * touch sits under LOXAIC_TEST_ROOT — so each decision the scripts make is
 * pinned here without a Proxmox host. The real run is checked by hand on one.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const INSTALL = path.join(REPO_ROOT, "infra/proxmox/install.sh");
const CREATE = path.join(REPO_ROOT, "infra/proxmox/create-lxc.sh");
const FIXTURES = path.join(HERE, "fixtures/proxmox");
const GH = "https://github.com/CyberCyclone/Loxaic";
const API = "https://api.github.com/repos/CyberCyclone/Loxaic";
const RAW = "https://raw.githubusercontent.com/CyberCyclone/Loxaic";

// Each script run spawns a few dozen fake commands: about 2 s on macOS.
const SLOW = { timeout: 30_000 };

// Every test here is synchronous (spawnSync), so without this the worker never
// reaches the event loop between tests and cannot answer vitest's RPC. Past
// 60 s for the file, that fails the run with "Timeout calling onTaskUpdate".
afterEach(() => new Promise((resolve) => { setImmediate(resolve); }));

/** The disable/ symlink points at the real /etc path, so it dangles here. */
const isLink = (file) => {
  try { return lstatSync(file).isSymbolicLink(); } catch { return false; }
};

const urlKey = (url) => url.replace(/[^A-Za-z0-9]/g, "_");

/** The logging preamble every fake shares. */
const FAKE_HEAD = `#!/bin/bash\nprintf '%s\\n' "$(basename "$0") $*" >> "$FAKE_LOG"\n`;

const CURL = `${FAKE_HEAD}
out=""; fmt=""; url=""; fail=0
while [ $# -gt 0 ]; do
  case $1 in
    -o) out=$2; shift 2 ;;
    -w) fmt=$2; shift 2 ;;
    --retry|--max-time) shift 2 ;;
    http*) url=$1; shift ;;
    --*) shift ;;
    -*) case $1 in *f*) fail=1 ;; esac; shift ;;
    *) shift ;;
  esac
done
src="$FAKE_URLS/$(printf '%s' "$url" | tr -c 'A-Za-z0-9' '_')"
# A URL given a status (sb.status) answers with it and no body.
if [ -f "$src.status" ]; then
  [ -n "$fmt" ] && cat "$src.status"
  [ "$fail" = 1 ] && exit 22
  exit 0
fi
if [ -f "$src" ]; then
  if [ -n "$out" ]; then cp "$src" "$out"; else cat "$src"; fi
  [ -n "$fmt" ] && printf 200
  exit 0
fi
[ -n "$fmt" ] && printf 404
[ "$fail" = 1 ] && exit 22
exit 0
`;

class Sandbox {
  constructor() {
    this.dir = mkdtempSync(path.join(os.tmpdir(), "loxaic-proxmox-"));
    this.bin = path.join(this.dir, "bin");
    this.root = path.join(this.dir, "root");
    this.urls = path.join(this.dir, "urls");
    this.logFile = path.join(this.dir, "log");
    for (const d of [this.bin, this.root, this.urls]) mkdirSync(d, { recursive: true });
    writeFileSync(this.logFile, "");
    this.env = {};
    this.fake("curl", CURL.slice(FAKE_HEAD.length));
    this.fake("sleep", "");
  }

  fake(name, body) {
    const file = path.join(this.bin, name);
    writeFileSync(file, FAKE_HEAD + body + "\n");
    chmodSync(file, 0o755);
  }

  /** Makes `url` answer with HTTP `code` and no body. */
  status(url, code) {
    writeFileSync(path.join(this.urls, `${urlKey(url)}.status`), String(code));
  }

  url(url, content) {
    writeFileSync(path.join(this.urls, urlKey(url)), content);
  }

  file(rel, content = "") {
    const file = path.join(this.root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  read(rel) {
    return readFileSync(path.join(this.root, rel), "utf8");
  }

  get log() {
    return readFileSync(this.logFile, "utf8").split("\n").filter(Boolean);
  }

  run(script, args = [], env = {}) {
    const res = spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      stdin: "ignore",
      env: {
        PATH: `${this.bin}:${process.env.PATH}`,
        HOME: this.dir,
        TMPDIR: this.dir,
        FAKE_LOG: this.logFile,
        FAKE_URLS: this.urls,
        LOXAIC_TEST_ROOT: this.root,
        ...this.env,
        ...env,
      },
    });
    return { code: res.status, out: res.stdout + res.stderr };
  }

  destroy() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Runs one of the scripts' functions with the script sourced, not executed. */
function call(script, fn, args = [], env = {}) {
  const res = spawnSync("bash", ["-c", `source "$0"; ${fn} "$@"`, script, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, LOXAIC_SOURCE_ONLY: "1", ...env },
  });
  return { code: res.status, out: res.stdout.trimEnd(), err: res.stderr };
}

const sha512 = (content) => createHash("sha512").update(content).digest("base64");
const sha256 = (content) => createHash("sha256").update(content).digest("hex");

// ── install.sh ───────────────────────────────────────────────────────────────

const PRODUCTS = {
  stable: { product: "Loxaic", exe: "loxaic", feed: "latest-linux.yml", prefix: "Loxaic" },
  beta: { product: "Loxaic Beta", exe: "loxaic-beta", feed: "beta-linux.yml", prefix: "Loxaic-Beta" },
};

/** A container with the fakes install.sh needs, as a fresh Ubuntu 24.04 CT. */
function installSandbox() {
  const sb = new Sandbox();
  sb.file("etc/os-release", 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\n');
  sb.fake("id", `if [ "$1" = -u ] && [ -n "$2" ]; then grep -qx "$2" "$FAKE_USERS" 2>/dev/null; exit; fi\necho "\${FAKE_UID:-0}"`);
  sb.fake("dpkg", 'echo "${FAKE_ARCH:-amd64}"');
  sb.fake("apt-cache", '[ "$2" = libasound2t64 ] && [ "${FAKE_NO_T64:-}" != 1 ]');
  // Installing a .deb lays down the app as the real package would.
  sb.fake(
    "apt-get",
    `for a in "$@"; do case $a in *.deb)
  d="$LOXAIC_TEST_ROOT/opt/$FAKE_PRODUCT"; mkdir -p "$d/resources/app"
  printf '{\\n  "name": "@loxaic/desktop",\\n  "version": "%s"\\n}\\n' "$FAKE_DEB_VERSION" > "$d/resources/app/package.json"
  cp "$FAKE_APP_BIN" "$d/$FAKE_EXE"
  # The real package ships an AppArmor profile for Chromium's sandbox.
  mkdir -p "$LOXAIC_TEST_ROOT/etc/apparmor.d"
  echo "profile $FAKE_EXE flags=(unconfined) { userns, }" > "$LOXAIC_TEST_ROOT/etc/apparmor.d/$FAKE_EXE" ;;
esac; done`,
  );
  // Starting the service is what creates its database, and the app's first
  // start writes config.json (headless.js --as-host).
  sb.fake(
    "systemctl",
    `case $1 in
  is-active) exit "\${FAKE_INACTIVE:-0}" ;;
  show) echo "inv-1" ;;
  start|restart)
    mkdir -p "$LOXAIC_TEST_ROOT/var/lib/$2/postgres"
    [ -f "$LOXAIC_TEST_ROOT/var/lib/$2/config.json" ] || printf '%s\\n' "$INITIAL_CONFIG" > "$LOXAIC_TEST_ROOT/var/lib/$2/config.json" ;;
esac`,
  );
  sb.env.INITIAL_CONFIG = JSON.stringify(INITIAL_CONFIG, null, 2);
  sb.fake("hostname", 'echo "${FAKE_HOSTNAME:-loxaic}"');
  sb.fake("docker", 'exit "${FAKE_DOCKER_EXIT:-0}"');
  sb.fake("ldd", 'printf "%s\\n" "${FAKE_LDD:-libc.so.6 => /lib/libc.so.6}"');
  sb.fake("useradd", `echo "\${@: -1}" >> "$FAKE_USERS"`);
  sb.fake("usermod", "");
  sb.fake("getent", '[ "$1" = group ] && case $2 in docker|render|video) echo "$2:x:44:" ;; *) exit 2 ;; esac');
  sb.fake("nvidia-smi", 'echo "${FAKE_NVIDIA_SMI:-}"');
  // The service's own log, read by invocation: one snapshot per read, in the
  // order journal() gave them, then the last one again.
  sb.fake(
    "journalctl",
    `if [ "$1" = "_SYSTEMD_INVOCATION_ID=inv-1" ] && [ -n "\${FAKE_JOURNAL_DIR:-}" ]; then
  n=$(( $(cat "$FAKE_JOURNAL_DIR/n") + 1 )); echo "$n" > "$FAKE_JOURNAL_DIR/n"
  f="$FAKE_JOURNAL_DIR/$n"; [ -f "$f" ] || f="$FAKE_JOURNAL_DIR/last"
  cat "$f"
else
  echo "last journal lines"
fi`,
  );
  sb.fake(
    "ip",
    `cat <<'EOF'
2: eth0    inet 192.168.1.50/24 brd 192.168.1.255 scope global dynamic eth0\\       valid_lft 86313sec
3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever
EOF`,
  );
  sb.fake("apparmor_parser", "");
  // The installed app binary, run as Node to try a listen. FAKE_APPARMOR_BLOCKS
  // is a container whose kernel enforces the package's profile; FAKE_NO_SOCKETS
  // is one where sockets fail for some other reason.
  sb.env.FAKE_APP_BIN = path.join(sb.dir, "app-binary");
  writeFileSync(
    sb.env.FAKE_APP_BIN,
    `${FAKE_HEAD}if [ "\${FAKE_NO_SOCKETS:-}" = 1 ] || { [ "\${FAKE_APPARMOR_BLOCKS:-}" = 1 ] && [ -f "$LOXAIC_TEST_ROOT/etc/apparmor.d/$FAKE_EXE" ] && [ ! -L "$LOXAIC_TEST_ROOT/etc/apparmor.d/disable/$FAKE_EXE" ]; }; then
  echo "listen EACCES: permission denied 127.0.0.1" >&2; exit 1
fi\n`,
  );
  chmodSync(sb.env.FAKE_APP_BIN, 0o755);
  sb.env.FAKE_USERS = path.join(sb.dir, "users");
  sb.url("http://127.0.0.1:4100/health", JSON.stringify({ status: "ok", services: { database: "ok" } }));
  return sb;
}

/**
 * Publishes a release of `channel` at `version` in the sandbox's fake GitHub:
 * its feed (the real electron-builder shape, from the fixture) and its .deb,
 * whose sha512 the feed carries unless `badSha` is set.
 */
function publish(sb, channel, version, { badSha = false } = {}) {
  const p = PRODUCTS[channel];
  const deb = `${p.prefix}-${version}-linux-amd64.deb`;
  const body = `deb of ${channel} ${version}`;
  const feed = readFileSync(path.join(FIXTURES, p.feed), "utf8")
    .replace(/^version: .*$/m, `version: ${version}`)
    .replace(/url: \S+\.deb\n {4}sha512: \S+/, `url: ${deb}\n    sha512: ${badSha ? sha512("something else") : sha512(body)}`);
  sb.url(`${GH}/releases/download/v${version}/${p.feed}`, feed);
  sb.url(`${GH}/releases/download/v${version}/${deb}`, body);
  return { deb, feed };
}

/** What headless.js --as-host writes on its first start. */
const INITIAL_CONFIG = {
  version: 1,
  mode: "host",
  instanceId: "7f81b518-ef9c-4f01-9d6b-757afee068b0",
  host: { name: "loxaic", port: 4100, bind: "lan", db: { kind: "embedded" } },
};

// The lines headless.js and its Tailscale sidecar print, as `journalctl -o cat` shows them.
const AUTH_LINK = "https://login.tailscale.com/a/gd67c07c76e962b0b";
const SIDECAR_NOISE = `[tsnet:serve] tsnet-proxy: [tsnet] To start this tsnet server, restart with TS_AUTHKEY set, or go to: ${AUTH_LINK}`;
const NEEDS_APPROVAL = `${SIDECAR_NOISE}\nTailscale needs approval for this machine: ${AUTH_LINK}`;
const REACHABLE = "Reachable on the tailnet at https://loxaic.tail47eac7.ts.net\n[stack] server now advertises https://loxaic.tail47eac7.ts.net";
const EXPIRED = "Tailscale: This machine was not approved on the tailnet in time. Open the approval link and try again.";

/** The service's log as the installer polls it: one snapshot per poll. */
function journal(sb, ...snapshots) {
  const dir = path.join(sb.dir, "journal");
  mkdirSync(dir, { recursive: true });
  snapshots.forEach((text, i) => { writeFileSync(path.join(dir, String(i + 1)), text + "\n"); });
  writeFileSync(path.join(dir, "last"), snapshots.at(-1) + "\n");
  writeFileSync(path.join(dir, "n"), "0");
  sb.env.FAKE_JOURNAL_DIR = dir;
}

function useChannel(sb, channel, debVersion) {
  sb.env.FAKE_PRODUCT = PRODUCTS[channel].product;
  sb.env.FAKE_EXE = PRODUCTS[channel].exe;
  sb.env.FAKE_DEB_VERSION = debVersion;
}

const releasesJson = (...releases) =>
  JSON.stringify(
    releases.map(([tag, { draft = false, assets = ["beta-linux.yml"] } = {}]) => ({
      tag_name: tag,
      draft,
      assets: assets.map((name) => ({ name })),
    })),
  );

describe("install.sh: feed and version parsing", () => {
  it("reads the .deb entry, not the AppImage's, from electron-builder's real feed", () => {
    const feed = path.join(FIXTURES, "beta-linux.yml");
    expect(call(INSTALL, "feed_deb_entry", [feed]).out).toBe(
      "Loxaic-Beta-0.0.1-beta.20-linux-amd64.deb 2hSp/1KW7bjkxbSYNdYXmDu5iRLwgnTA8MJ4Y3AXiruznK6e6LtwPnzhWZb5RVpc6M8pfACYB2P41Y2vA1bEAA==",
    );
    expect(call(INSTALL, "feed_version", [feed]).out).toBe("0.0.1-beta.20");
  });

  it("accepts release versions and nothing that could reach a URL or path", () => {
    for (const ok of ["1.2.3", "0.0.1-beta.20"]) expect(call(INSTALL, "valid_version", [ok]).code).toBe(0);
    for (const bad of ["1.2", "v1.2.3", "1.2.3-rc.1", "1.2.3/../x", "1.2.3; rm"]) {
      expect(call(INSTALL, "valid_version", [bad]).code).not.toBe(0);
    }
  });

  it("names the machine on the tailnet the way the desktop app does", () => {
    const name = (host) => call(INSTALL, `hostname() { echo "${host}"; }; default_tailnet_name`).out;
    expect(name("nuke")).toBe("loxaic-nuke");
    expect(name("Rack_GPU.local")).toBe("loxaic-rack-gpu-local");
    expect(name("loxaic")).toBe("loxaic");
    expect(name("")).toBe("loxaic");
    expect(name("x".repeat(80))).toHaveLength(63);
    for (const ok of ["loxaic-nuke", "a", "0box"]) expect(call(INSTALL, "valid_tailnet_name", [ok]).code).toBe(0);
    for (const bad of ["Loxaic", "-x", "x-", "a b", "a.b", "x".repeat(64)]) expect(call(INSTALL, "valid_tailnet_name", [bad]).code).not.toBe(0);
  });

  it("reads the host's NVIDIA driver version from both kernel module banners", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "nv-"));
    const file = path.join(dir, "version");
    writeFileSync(file, "NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  580.95.05  Release Build  (dvs-builder@U16)\n");
    expect(call(INSTALL, "nvidia_driver_version", [file]).out).toBe("580.95.05");
    writeFileSync(file, "NVRM version: NVIDIA UNIX x86_64 Kernel Module  550.54.14  Thu Feb 22 01:44:30 UTC 2024\n");
    expect(call(INSTALL, "nvidia_driver_version", [file]).out).toBe("550.54.14");
    rmSync(dir, { recursive: true });
  });
});

describe("install.sh", SLOW, () => {
  let sb;
  beforeEach(() => { sb = installSandbox(); });
  afterEach(() => { sb.destroy(); });

  it("installs the newest beta as a headless host under its own user and data directory", () => {
    sb.url(`${API}/releases?per_page=30`, releasesJson(["v0.0.2-beta.1", { draft: true }], ["v0.0.1-beta.20"], ["v0.0.1-beta.19"]));
    const { deb } = publish(sb, "beta", "0.0.1-beta.20");
    useChannel(sb, "beta", "0.0.1-beta.20");

    const { code, out } = sb.run(INSTALL, ["--channel", "beta"]);
    expect(out).toContain("Loxaic Beta 0.0.1-beta.20 is running");
    expect(code).toBe(0);

    const unit = sb.read("etc/systemd/system/loxaic-beta.service");
    expect(unit).toContain("User=loxaic-beta");
    expect(unit).toContain("Environment=ELECTRON_RUN_AS_NODE=1");
    expect(unit).toContain(
      'ExecStart="/opt/Loxaic Beta/loxaic-beta" "/opt/Loxaic Beta/resources/app/src/headless.js" --data-dir=/var/lib/loxaic-beta --port=4100 --as-host --bind lan\n',
    );
    const log = sb.log;
    // A draft is never installed, even when it is the newest.
    expect(log.some((l) => l.includes("v0.0.2-beta.1"))).toBe(false);
    expect(log.some((l) => l.startsWith("apt-get install") && l.endsWith(`/${deb}`))).toBe(true);
    expect(log).toContain("useradd --system --user-group --home-dir /var/lib/loxaic-beta --no-create-home --shell /usr/sbin/nologin loxaic-beta");
    expect(log).toContain("usermod -aG docker loxaic-beta");
    expect(log).toContain("systemctl restart loxaic-beta");
    expect(out).toContain("http://192.168.1.50:4100");
    // Docker's bridge is not an address anyone else can use.
    expect(out).not.toContain("172.17.0.1");
    expect(out).toContain("the first account made becomes the admin");
  });

  it("installs the stable app from /releases/latest", () => {
    const { feed } = publish(sb, "stable", "1.0.0");
    sb.url(`${GH}/releases/latest/download/latest-linux.yml`, feed);
    useChannel(sb, "stable", "1.0.0");

    const { code, out } = sb.run(INSTALL, []);
    expect(out).toContain("Loxaic 1.0.0 is running");
    expect(code).toBe(0);
    expect(sb.read("etc/systemd/system/loxaic.service")).toContain('ExecStart="/opt/Loxaic/loxaic" ');
    expect(sb.log.some((l) => l.includes("api.github.com"))).toBe(false);
  });

  it("says there is no stable release yet rather than failing on a 404", () => {
    const { code, out } = sb.run(INSTALL, ["--channel", "stable"]);
    expect(code).not.toBe(0);
    expect(out).toContain("Loxaic has no stable release yet. Use --channel beta");
  });

  it("installs a pinned version without asking the API which is newest", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "v0.0.1-beta.19"]);
    expect(out).toContain("Loxaic Beta 0.0.1-beta.19 is running");
    expect(code).toBe(0);
    expect(sb.log.some((l) => l.includes("api.github.com"))).toBe(false);
  });

  it("never installs a .deb whose sha512 differs from its feed", () => {
    publish(sb, "beta", "0.0.1-beta.19", { badSha: true });
    useChannel(sb, "beta", "0.0.1-beta.19");
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]);
    expect(code).not.toBe(0);
    expect(out).toContain("does not match the sha512 in its release feed");
    expect(sb.log.some((l) => l.startsWith("apt-get install") && l.endsWith(".deb"))).toBe(false);
    expect(existsSync(path.join(sb.root, "etc/systemd/system/loxaic-beta.service"))).toBe(false);
  });

  it("fails, naming them, when the app needs libraries the system lacks", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], {
      FAKE_LDD: "libc.so.6 => /lib/libc.so.6\nlibasound.so.2 => not found\nlibgbm.so.1 => not found",
    });
    expect(code).not.toBe(0);
    expect(out).toContain("needs libraries this system lacks: libasound.so.2 libgbm.so.1");
  });

  it("disables the package's AppArmor profile when it blocks sockets inside a container", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_APPARMOR_BLOCKS: "1" });
    expect(out).toContain("Loxaic Beta 0.0.1-beta.19 is running");
    expect(code).toBe(0);
    expect(isLink(path.join(sb.root, "etc/apparmor.d/disable/loxaic-beta"))).toBe(true);
    expect(sb.log).toContain("apparmor_parser -R /etc/apparmor.d/loxaic-beta");
  });

  it("leaves the profile alone where sockets work", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
    expect(isLink(path.join(sb.root, "etc/apparmor.d/disable/loxaic-beta"))).toBe(false);
    expect(sb.log.some((l) => l.startsWith("apparmor_parser"))).toBe(false);
  });

  it("fixes the profile on a container already on the newest version", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
    writeFileSync(sb.logFile, "");
    const { code } = sb.run(INSTALL, ["--version", "0.0.1-beta.19"], { FAKE_APPARMOR_BLOCKS: "1", FAKE_INACTIVE: "3" });
    expect(code).toBe(0);
    expect(isLink(path.join(sb.root, "etc/apparmor.d/disable/loxaic-beta"))).toBe(true);
    expect(sb.log).toContain("systemctl start loxaic-beta");
  });

  it("says why, before starting anything, when the app cannot open a socket", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_NO_SOCKETS: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain("Loxaic Beta cannot open a network socket here: listen EACCES: permission denied 127.0.0.1");
    expect(sb.log.some((l) => l.startsWith("systemctl restart"))).toBe(false);
  });

  it("still warns about the first account after a failed first run left the package installed", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    // The first run installed the package, then failed before the server ever started.
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_NO_SOCKETS: "1" }).code).not.toBe(0);
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_INACTIVE: "3" });
    expect(code).toBe(0);
    expect(out).toContain("the first account made becomes the admin");
  });

  it("refuses to install one channel beside the other", () => {
    sb.file("etc/systemd/system/loxaic-beta.service", "[Unit]\n");
    const { code, out } = sb.run(INSTALL, ["--channel", "stable"]);
    expect(code).not.toBe(0);
    expect(out).toContain("already runs Loxaic Beta; install Loxaic in a separate container");
    expect(sb.log.some((l) => l.startsWith("apt-get"))).toBe(false);
  });

  it("upgrades the installed channel when run bare, and restarts it", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);

    sb.url(`${API}/releases?per_page=30`, releasesJson(["v0.0.1-beta.20"], ["v0.0.1-beta.19"]));
    publish(sb, "beta", "0.0.1-beta.20");
    sb.env.FAKE_DEB_VERSION = "0.0.1-beta.20";
    writeFileSync(sb.logFile, "");
    const { code, out } = sb.run(INSTALL, []);
    expect(out).toContain("Loxaic Beta 0.0.1-beta.20 is running");
    expect(code).toBe(0);
    expect(sb.log).toContain("systemctl restart loxaic-beta");
    // An upgrade is not a fresh install: no first-account warning.
    expect(out).not.toContain("first account");
  });

  it("does nothing when the newest release is already installed and running", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);

    writeFileSync(sb.logFile, "");
    const { code, out } = sb.run(INSTALL, ["--version", "0.0.1-beta.19"]);
    expect(code).toBe(0);
    expect(out).toContain("Already current: Loxaic Beta 0.0.1-beta.19.");
    expect(sb.log.some((l) => l.startsWith("curl") && l.includes(".deb"))).toBe(false);
    expect(sb.log.some((l) => l.startsWith("systemctl restart"))).toBe(false);
  });

  it("starts an installed but stopped service without reinstalling it", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
    writeFileSync(sb.logFile, "");
    const { code } = sb.run(INSTALL, ["--version", "0.0.1-beta.19"], { FAKE_INACTIVE: "3" });
    expect(code).toBe(0);
    expect(sb.log).toContain("systemctl start loxaic-beta");
    expect(sb.log.some((l) => l.startsWith("curl") && l.includes(".deb"))).toBe(false);
  });

  it("rewrites the unit and restarts when an option changes", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
    writeFileSync(sb.logFile, "");
    const args = ["--version", "0.0.1-beta.19", "--advertise-url", "https://loxaic.example.com", "--host-name", "Rack GPU"];
    expect(sb.run(INSTALL, args).code).toBe(0);
    expect(sb.read("etc/systemd/system/loxaic-beta.service")).toContain(
      ' --as-host --bind lan "--host-name=Rack GPU" --advertise-url=https://loxaic.example.com\n',
    );
    expect(sb.log).toContain("systemctl restart loxaic-beta");
  });

  it("keeps the port, address and name an earlier run set when upgraded bare", () => {
    sb.url("http://127.0.0.1:8080/health", JSON.stringify({ status: "ok", services: { database: "ok" } }));
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    const first = ["--channel", "beta", "--version", "0.0.1-beta.19", "--port", "8080", "--advertise-url", "https://loxaic.example.com", "--host-name", "Rack GPU"];
    expect(sb.run(INSTALL, first).code).toBe(0);
    const unit = sb.read("etc/systemd/system/loxaic-beta.service");

    sb.url(`${API}/releases?per_page=30`, releasesJson(["v0.0.1-beta.20"], ["v0.0.1-beta.19"]));
    publish(sb, "beta", "0.0.1-beta.20");
    sb.env.FAKE_DEB_VERSION = "0.0.1-beta.20";
    const { code, out } = sb.run(INSTALL, []);
    expect(code).toBe(0);
    expect(sb.read("etc/systemd/system/loxaic-beta.service")).toBe(unit);
    expect(unit).toContain(' --port=8080 --as-host --bind lan "--host-name=Rack GPU" --advertise-url=https://loxaic.example.com\n');
    expect(out).toContain("http://192.168.1.50:8080");
    expect(out).toContain("https://loxaic.example.com");

    // Given again, an option still wins; an empty address clears it.
    expect(sb.run(INSTALL, ["--port", "4100", "--advertise-url", ""]).code).toBe(0);
    expect(sb.read("etc/systemd/system/loxaic-beta.service")).toContain(' --port=4100 --as-host --bind lan "--host-name=Rack GPU"\n');
  });

  it("rolls back to an older release, which apt refuses under -y without --allow-downgrades", () => {
    sb.url(`${API}/releases?per_page=30`, releasesJson(["v0.0.1-beta.20"]));
    publish(sb, "beta", "0.0.1-beta.20");
    useChannel(sb, "beta", "0.0.1-beta.20");
    expect(sb.run(INSTALL, ["--channel", "beta"]).code).toBe(0);
    publish(sb, "beta", "0.0.1-beta.19");
    sb.env.FAKE_DEB_VERSION = "0.0.1-beta.19";
    writeFileSync(sb.logFile, "");
    expect(sb.run(INSTALL, ["--version", "0.0.1-beta.19"]).code).toBe(0);
    const install = sb.log.find((l) => l.startsWith("apt-get install") && l.endsWith(".deb"));
    expect(install?.split(" ")).toContain("--allow-downgrades");
    expect(install).toMatch(/Loxaic-Beta-0\.0\.1-beta\.19-linux-amd64\.deb$/);
  });

  it("says which option is missing its value instead of exiting silently", () => {
    for (const option of ["--version", "--port", "--channel", "--tailscale-name"]) {
      const { code, out } = sb.run(INSTALL, [option]);
      expect(code).not.toBe(0);
      expect(out).toContain(`${option} needs a value`);
    }
  });

  it("refuses option values systemd would expand", () => {
    for (const args of [["--host-name", "a$HOME"], ["--host-name", "50%"], ["--advertise-url", "https://x.com/path"]]) {
      const { code } = sb.run(INSTALL, args);
      expect(code).not.toBe(0);
    }
    expect(sb.log.some((l) => l.startsWith("apt-get"))).toBe(false);
  });

  it("fails with the journal when the server never becomes healthy", () => {
    rmSync(path.join(sb.urls, urlKey("http://127.0.0.1:4100/health")));
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { LOXAIC_HEALTH_TIMEOUT: "0" });
    expect(code).not.toBe(0);
    expect(out).toContain("last journal lines");
    expect(out).toContain("did not become healthy within 0s");
  });

  it("stops before installing when Docker cannot run a container", () => {
    const { code, out } = sb.run(INSTALL, ["--channel", "beta"], { FAKE_DOCKER_EXIT: "125" });
    expect(code).not.toBe(0);
    expect(out).toContain("features nesting=1,keyctl=1");
    expect(sb.log.some((l) => l.includes("api.github.com"))).toBe(false);
  });

  it("refuses non-root, other distributions and other architectures", () => {
    expect(sb.run(INSTALL, [], { FAKE_UID: "1000" }).out).toContain("run this as root");
    expect(sb.run(INSTALL, [], { FAKE_ARCH: "arm64" }).out).toContain("amd64 only");
    sb.file("etc/os-release", "ID=fedora\n");
    expect(sb.run(INSTALL, []).out).toContain("Debian and Ubuntu only");
  });

  it("installs ALSA under its pre-t64 name on releases without the t64 package", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_NO_T64: "1" }).code).toBe(0);
    const line = sb.log.find((l) => l.startsWith("apt-get install") && l.includes("docker.io"));
    expect(line.split(" ")).toContain("libasound2");
    expect(line).not.toContain("libvulkan1");
  });

  it("installs OpenMP for llama.cpp even with no GPU passed through", () => {
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
    const line = sb.log.find((l) => l.startsWith("apt-get install") && l.includes("docker.io"));
    expect(line.split(" ")).toContain("libgomp1");
  });

  it("adds the Vulkan loader when a GPU is passed through", () => {
    sb.file("dev/dri/renderD128");
    publish(sb, "beta", "0.0.1-beta.19");
    useChannel(sb, "beta", "0.0.1-beta.19");
    expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
    const line = sb.log.find((l) => l.startsWith("apt-get install") && l.includes("docker.io"));
    expect(line).toContain("libvulkan1 mesa-vulkan-drivers");
    expect(sb.log).toContain("usermod -aG render loxaic-beta");
  });

  describe("Tailscale", () => {
    const config = () => JSON.parse(sb.read("var/lib/loxaic-beta/config.json"));
    const restarts = () => sb.log.filter((l) => l === "systemctl restart loxaic-beta").length;
    const install = (args, env) => sb.run(INSTALL, ["--version", "0.0.1-beta.19", ...args], env);
    const installed = () => {
      expect(install(["--channel", "beta"]).code).toBe(0);
      writeFileSync(sb.logFile, "");
    };
    beforeEach(() => {
      publish(sb, "beta", "0.0.1-beta.19");
      useChannel(sb, "beta", "0.0.1-beta.19");
    });

    it("puts a new install on the tailnet once its first start has written config.json, showing the approval link once", () => {
      journal(sb, NEEDS_APPROVAL, NEEDS_APPROVAL, `${NEEDS_APPROVAL}\n${REACHABLE}`);
      const { code, out } = install(["--channel", "beta", "--tailscale"]);
      expect(out).toContain("https://loxaic.tail47eac7.ts.net");
      expect(code).toBe(0);
      expect(config()).toEqual({
        ...INITIAL_CONFIG,
        host: { ...INITIAL_CONFIG.host, tailnet: { enabled: true, hostname: "loxaic", funnel: false } },
      });
      // Installed and started, then restarted onto the edited config.
      expect(restarts()).toBe(2);
      expect(out.split(AUTH_LINK).length - 1).toBe(1);
      expect(out).toContain("Approve this machine on your tailnet within 10 minutes");
    });

    it("keeps Funnel off on a new install until the first account exists, then publishes it", () => {
      journal(sb, REACHABLE);
      const first = install(["--channel", "beta", "--funnel"]);
      expect(first.code).toBe(0);
      expect(config().host.tailnet).toEqual({ enabled: true, hostname: "loxaic", funnel: false });
      expect(first.out).toContain("Funnel stays off until you have an account");
      expect(first.out).toContain("/usr/local/sbin/loxaic-install --funnel");

      writeFileSync(sb.logFile, "");
      journal(sb, REACHABLE);
      const second = install(["--funnel"]);
      expect(second.code).toBe(0);
      expect(config().host.tailnet.funnel).toBe(true);
      expect(second.out).toContain("is on the internet (Tailscale Funnel), so creating accounts");
      expect(second.out).not.toContain("first account");
      expect(restarts()).toBe(1);
      expect(sb.log.some((l) => l.startsWith("curl") && l.includes(".deb"))).toBe(false);
    });

    it("leaves the setting alone on a plain upgrade, and turns it off without losing the name", () => {
      installed();
      journal(sb, REACHABLE);
      expect(install(["--tailscale-name", "loxaic-nuke", "--funnel"]).code).toBe(0);
      const before = sb.read("var/lib/loxaic-beta/config.json");

      writeFileSync(sb.logFile, "");
      const bare = install([]);
      expect(bare.out).toContain("Already current");
      expect(sb.read("var/lib/loxaic-beta/config.json")).toBe(before);
      expect(restarts()).toBe(0);

      expect(install(["--no-funnel"]).code).toBe(0);
      expect(config().host.tailnet).toEqual({ enabled: true, hostname: "loxaic-nuke", funnel: false });
      writeFileSync(sb.logFile, "");
      const off = install(["--no-tailscale"]);
      expect(off.code).toBe(0);
      expect(config().host).toEqual({ ...INITIAL_CONFIG.host, tailnet: { enabled: false, hostname: "loxaic-nuke", funnel: false } });
      expect(restarts()).toBe(1);
      expect(off.out).not.toContain("Joining your tailnet");
    });

    it("adds nothing to config.json for --no-funnel on an install that never used Tailscale", () => {
      installed();
      expect(install(["--no-funnel"]).code).toBe(0);
      expect(config()).toEqual(INITIAL_CONFIG);
      expect(restarts()).toBe(0);
    });

    it("restarts once for a new link when the last one expired unapproved", () => {
      installed();
      journal(sb, REACHABLE);
      expect(install(["--tailscale"]).code).toBe(0);
      writeFileSync(sb.logFile, "");
      journal(sb, `${NEEDS_APPROVAL}\n${EXPIRED}`, NEEDS_APPROVAL, REACHABLE);
      const { code, out } = install(["--tailscale"]);
      expect(code).toBe(0);
      expect(restarts()).toBe(1);
      expect(out).toContain("The last approval link expired");
      expect(out).toContain("https://loxaic.tail47eac7.ts.net");
    });

    it("stops with Tailscale's own reason, and after a second expired link", () => {
      installed();
      journal(sb, "Tailscale: tailnet policy does not allow Funnel for this node");
      const denied = install(["--tailscale"]);
      expect(denied.code).not.toBe(0);
      expect(denied.out).toContain("Tailscale: tailnet policy does not allow Funnel for this node");

      writeFileSync(sb.logFile, "");
      journal(sb, EXPIRED);
      const expired = install(["--tailscale"]);
      expect(expired.code).not.toBe(0);
      expect(expired.out).toContain("not approved on the tailnet in time");
      expect(restarts()).toBe(1);
    });

    it("gives up after its timeout, having shown the link and how to get a new one", () => {
      journal(sb, NEEDS_APPROVAL);
      const { code, out } = install(["--channel", "beta", "--tailscale"], { LOXAIC_TAILNET_TIMEOUT: "0" });
      expect(code).not.toBe(0);
      expect(out).toContain(AUTH_LINK);
      expect(out).toContain("Run this again with --tailscale for a new approval link");
    });

    it("refuses contradictory options and names Tailscale would reject, before installing anything", () => {
      for (const args of [["--no-tailscale", "--funnel"], ["--tailscale", "--no-tailscale"], ["--funnel", "--no-funnel"], ["--tailscale-name", "Loxaic Box"], ["--tailscale-name", "-x"]]) {
        expect(install(args).code, args.join(" ")).not.toBe(0);
      }
      expect(sb.log.some((l) => l.startsWith("apt-get"))).toBe(false);
    });
  });

  describe("NVIDIA", () => {
    const V = "580.95.05";
    const RUN_URL = `https://download.nvidia.com/XFree86/Linux-x86_64/${V}/NVIDIA-Linux-x86_64-${V}.run`;
    const RUN = 'printf "%s\\n" "nvidia-installer $*" >> "$FAKE_LOG"\n';
    beforeEach(() => {
      sb.file("dev/nvidiactl");
      sb.file("proc/driver/nvidia/version", `NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  ${V}  Release Build\n`);
      publish(sb, "beta", "0.0.1-beta.19");
      useChannel(sb, "beta", "0.0.1-beta.19");
    });

    it("installs the host driver's user-space half, with no kernel module", () => {
      sb.url(RUN_URL, RUN);
      sb.url(`${RUN_URL}.sha256sum`, `${sha256(RUN)}  NVIDIA-Linux-x86_64-${V}.run\n`);
      expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]).code).toBe(0);
      expect(sb.log).toContain("nvidia-installer --silent --no-kernel-modules --no-questions --ui=none");
    });

    it("never runs an installer that differs from NVIDIA's checksum", () => {
      sb.url(RUN_URL, RUN);
      sb.url(`${RUN_URL}.sha256sum`, `${sha256("other")}  NVIDIA-Linux-x86_64-${V}.run\n`);
      const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]);
      expect(code).not.toBe(0);
      expect(out).toContain("does not match NVIDIA's published sha256");
      expect(sb.log.some((l) => l.startsWith("nvidia-installer"))).toBe(false);
    });

    it("never runs an unchecked installer when the checksum could not be fetched", () => {
      sb.url(RUN_URL, RUN);
      sb.status(`${RUN_URL}.sha256sum`, 503);
      const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]);
      expect(code).not.toBe(0);
      expect(out).toContain("could not fetch NVIDIA's checksum");
      expect(sb.log.some((l) => l.startsWith("nvidia-installer"))).toBe(false);
    });

    it("goes on without a checksum only when NVIDIA has none (404)", () => {
      sb.url(RUN_URL, RUN);
      const { code, out } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"]);
      expect(code).toBe(0);
      expect(out).toContain("NVIDIA publishes no checksum");
      expect(sb.log).toContain("nvidia-installer --silent --no-kernel-modules --no-questions --ui=none");
    });

    it("restarts the server after updating the libraries, even when the app is current", () => {
      expect(sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_NVIDIA_SMI: V }).code).toBe(0);
      // The host's driver was upgraded: the container's libraries no longer match.
      sb.url(RUN_URL, RUN);
      sb.url(`${RUN_URL}.sha256sum`, `${sha256(RUN)}  NVIDIA-Linux-x86_64-${V}.run\n`);
      writeFileSync(sb.logFile, "");
      const { code, out } = sb.run(INSTALL, ["--version", "0.0.1-beta.19"], { FAKE_NVIDIA_SMI: "570.1.1" });
      expect(code).toBe(0);
      expect(out).not.toContain("Already current");
      expect(sb.log).toContain("systemctl restart loxaic-beta");
    });

    it("skips the driver when the container already has that version", () => {
      const { code } = sb.run(INSTALL, ["--channel", "beta", "--version", "0.0.1-beta.19"], { FAKE_NVIDIA_SMI: V });
      expect(code).toBe(0);
      expect(sb.log.some((l) => l.includes("download.nvidia.com"))).toBe(false);
    });
  });
});

// ── create-lxc.sh ────────────────────────────────────────────────────────────

const TEMPLATES = [
  "system          debian-12-standard_12.7-1_amd64.tar.zst",
  "system          ubuntu-24.04-standard_24.04-2_amd64.tar.zst",
  "system          ubuntu-24.04-standard_24.04-10_amd64.tar.zst",
  "system          ubuntu-22.04-standard_22.04-1_amd64.tar.zst",
].join("\n");

function hostSandbox() {
  const sb = new Sandbox();
  sb.fake("id", 'echo "${FAKE_UID:-0}"');
  sb.fake("uname", 'echo "${FAKE_UNAME:-x86_64}"');
  sb.fake("pveversion", 'echo "${FAKE_PVE:-pve-manager/8.2.4/faa83925c9641325 (running kernel: 6.8.8-2-pve)}"');
  sb.fake("pvesh", "echo 105");
  sb.fake(
    "pvesm",
    `case "$*" in
  *rootdir*) printf 'Name Type Status\\nlocal-lvm lvmthin active\\nfast zfspool active\\n' ;;
  *vztmpl*) printf 'Name Type Status\\nlocal dir active\\n' ;;
esac`,
  );
  sb.fake(
    "pveam",
    `case $1 in
  available) cat "$FAKE_TEMPLATES" ;;
  list) echo "\${FAKE_PVEAM_LIST:-}" ;;
esac`,
  );
  sb.fake(
    "pct",
    `case $1 in
  status) [ -n "\${FAKE_CT_EXISTS:-}" ]; exit ;;
  exec)
    case "$*" in
      *"getent group render"*) echo "render:x:993:" ;;
      *"getent hosts"*) exit "\${FAKE_NO_NET:-0}" ;;
      *loxaic-install*) exit "\${FAKE_INSTALL_EXIT:-0}" ;;
    esac ;;
esac`,
  );
  sb.fake("nvidia-smi", 'exit "${FAKE_NVIDIA_EXIT:-1}"');
  sb.fake("nvidia-modprobe", "");
  sb.env.FAKE_TEMPLATES = path.join(sb.dir, "templates");
  writeFileSync(sb.env.FAKE_TEMPLATES, TEMPLATES + "\n");
  for (const ref of ["master", "beta"]) sb.url(`${RAW}/${ref}/infra/proxmox/install.sh`, `# install.sh from ${ref}\n`);
  return sb;
}

describe("create-lxc.sh: decisions", () => {
  it("needs Proxmox VE 8.1 or newer for device passthrough", () => {
    for (const v of ["pve-manager/8.1.3/x", "pve-manager/8.2.4/x (running kernel: 6.8)", "pve-manager/9.0.3/x"]) {
      expect(call(CREATE, "pve_version_ok", [v]).code).toBe(0);
    }
    for (const v of ["pve-manager/8.0.9/x", "pve-manager/7.4.3/x", "garbage"]) {
      expect(call(CREATE, "pve_version_ok", [v]).code).not.toBe(0);
    }
  });

  it("takes the newest Ubuntu 24.04 template, by version rather than by text", () => {
    const res = spawnSync("bash", ["-c", 'source "$0"; pick_template', CREATE], {
      input: TEMPLATES,
      encoding: "utf8",
      env: { PATH: process.env.PATH, LOXAIC_SOURCE_ONLY: "1" },
    });
    expect(res.stdout.trim()).toBe("ubuntu-24.04-standard_24.04-10_amd64.tar.zst");
  });

  it("fetches each channel's installer from its release branch, never dev", () => {
    expect(call(CREATE, "script_ref", ["stable"]).out).toBe("master");
    expect(call(CREATE, "script_ref", ["beta"]).out).toBe("beta");
    expect(call(CREATE, "script_ref", ["beta"], { LOXAIC_SCRIPT_REF: "feat/x" }).out).toBe("feat/x");
  });

  it("gives DRI nodes the container's render group and NVIDIA nodes an open mode", () => {
    expect(call(CREATE, "device_spec", ["/dev/dri/renderD128", "993"]).out).toBe("/dev/dri/renderD128,gid=993,mode=0660");
    expect(call(CREATE, "device_spec", ["/dev/kfd", "993"]).out).toBe("/dev/kfd,gid=993,mode=0660");
    expect(call(CREATE, "device_spec", ["/dev/nvidia0", ""]).out).toBe("/dev/nvidia0,mode=0666");
  });
});

describe("create-lxc.sh", SLOW, () => {
  let sb;
  beforeEach(() => { sb = hostSandbox(); });
  afterEach(() => { sb.destroy(); });

  const pctCreate = () => sb.log.find((l) => l.startsWith("pct create"));

  it("creates an unprivileged container Docker can run in, then installs the channel from its branch", () => {
    const { code, out } = sb.run(CREATE, ["--channel", "beta", "--version", "0.0.1-beta.19", "--gpu", "none"]);
    expect(out).toContain("Container 105 is ready");
    expect(code).toBe(0);

    const create = pctCreate();
    expect(create).toContain("pct create 105 local:vztmpl/ubuntu-24.04-standard_24.04-10_amd64.tar.zst");
    expect(create).toContain("--unprivileged 1");
    expect(create).toContain("--features nesting=1,keyctl=1");
    expect(create).toContain("--rootfs local-lvm:64");
    expect(create).toContain("--net0 name=eth0,bridge=vmbr0,ip=dhcp");
    expect(create).toContain("--onboot 1");
    const log = sb.log;
    expect(log).toContain("pveam download local ubuntu-24.04-standard_24.04-10_amd64.tar.zst");
    expect(log.some((l) => l.startsWith("curl") && l.includes(`${RAW}/beta/infra/proxmox/install.sh`))).toBe(true);
    expect(log.some((l) => /^pct push 105 \S+ \/usr\/local\/sbin\/loxaic-install --perms 0755$/.test(l))).toBe(true);
    expect(log).toContain("pct exec 105 -- /usr/local/sbin/loxaic-install --channel beta --version 0.0.1-beta.19");
    // --gpu none: no passthrough, so no stop-and-restart either.
    expect(log.some((l) => l.startsWith("pct set") || l.startsWith("pct stop"))).toBe(false);
  });

  it("passes the Tailscale options to the installer", () => {
    expect(sb.run(CREATE, ["--gpu", "none", "--channel", "beta", "--tailscale-name", "loxaic-nuke", "--funnel"]).code).toBe(0);
    expect(sb.log).toContain("pct exec 105 -- /usr/local/sbin/loxaic-install --channel beta --tailscale-name loxaic-nuke --funnel");
  });

  it("installs stable from master, and reuses a template that is already downloaded", () => {
    const { code } = sb.run(CREATE, ["--gpu", "none"], { FAKE_PVEAM_LIST: "local:vztmpl/ubuntu-24.04-standard_24.04-10_amd64.tar.zst" });
    expect(code).toBe(0);
    expect(sb.log.some((l) => l.startsWith("curl") && l.includes(`${RAW}/master/infra/proxmox/install.sh`))).toBe(true);
    expect(sb.log).toContain("pct exec 105 -- /usr/local/sbin/loxaic-install --channel stable");
    expect(sb.log.some((l) => l.startsWith("pveam download"))).toBe(false);
  });

  it("passes AMD/Intel render nodes and /dev/kfd through with the container's render gid", () => {
    sb.file("dev/dri/renderD128");
    sb.file("dev/dri/card0");
    sb.file("dev/kfd");
    expect(sb.run(CREATE, []).code).toBe(0);
    const log = sb.log;
    expect(log).toContain("pct set 105 --dev0 /dev/dri/renderD128,gid=993,mode=0660");
    expect(log).toContain("pct set 105 --dev1 /dev/kfd,gid=993,mode=0660");
    expect(log.some((l) => l.includes("card0"))).toBe(false);
    // The devices are set on a stopped container, and it is started again.
    const stop = log.indexOf("pct stop 105");
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(log.indexOf("pct set 105 --dev0 /dev/dri/renderD128,gid=993,mode=0660"));
    expect(log.lastIndexOf("pct start 105")).toBeGreaterThan(stop);
  });

  it("passes the NVIDIA nodes llama.cpp needs through, and never the MIG capability nodes", () => {
    for (const d of ["nvidia0", "nvidiactl", "nvidia-uvm", "nvidia-uvm-tools", "nvidia-caps/nvidia-cap1", "nvidia-caps/nvidia-cap2"]) sb.file(`dev/${d}`);
    const { code, out } = sb.run(CREATE, ["--gpu", "nvidia"], { FAKE_NVIDIA_EXIT: "0" });
    expect(code).toBe(0);
    const sets = sb.log.filter((l) => l.startsWith("pct set"));
    expect(sets).toEqual([
      "pct set 105 --dev0 /dev/nvidia0,mode=0666",
      "pct set 105 --dev1 /dev/nvidiactl,mode=0666",
      "pct set 105 --dev2 /dev/nvidia-uvm,mode=0666",
      "pct set 105 --dev3 /dev/nvidia-uvm-tools,mode=0666",
    ]);
    expect(out).toContain("/dev/nvidia-uvm exists");
  });

  it("creates the UVM node first when the host has not used CUDA since boot", () => {
    sb.file("dev/nvidia0");
    sb.file("dev/nvidiactl");
    expect(sb.run(CREATE, ["--gpu", "nvidia"], { FAKE_NVIDIA_EXIT: "0" }).code).toBe(0);
    // Only once the container is being made, never while still asking.
    expect(sb.log.indexOf("nvidia-modprobe -u -c=0")).toBeGreaterThan(sb.log.findIndex((l) => l.startsWith("pct create")));
  });

  it("changes nothing on the host when it stops before creating the container", () => {
    sb.file("dev/nvidia0");
    sb.file("dev/nvidiactl");
    expect(sb.run(CREATE, ["--gpu", "nvidia"], { FAKE_NVIDIA_EXIT: "0", FAKE_CT_EXISTS: "1" }).code).not.toBe(0);
    expect(sb.log.some((l) => l.startsWith("nvidia-modprobe"))).toBe(false);
  });

  it("refuses a GPU it was asked for and cannot find", () => {
    expect(sb.run(CREATE, ["--gpu", "nvidia"]).out).toContain("needs a working NVIDIA driver on this host");
    expect(sb.run(CREATE, ["--gpu", "dri"]).out).toContain("no /dev/dri/renderD* device");
    expect(pctCreate()).toBeUndefined();
  });

  it("with --gpu auto and no GPU, creates a container without passthrough", () => {
    expect(sb.run(CREATE, []).code).toBe(0);
    expect(sb.log.some((l) => l.startsWith("pct set"))).toBe(false);
  });

  it("refuses before touching anything when the host or the options are wrong", () => {
    const cases = [
      [[], { FAKE_UID: "1000" }, "run this as root"],
      [[], { FAKE_PVE: "pve-manager/8.0.9/abc (running kernel: 6.2)" }, "Proxmox VE 8.1 or newer"],
      [[], { FAKE_UNAME: "aarch64" }, "x86_64 only"],
      [["--channel", "dev"], {}, "--channel must be stable or beta"],
      [["--storage", "nope"], {}, "storage 'nope' cannot hold containers here; choose one of: local-lvm fast"],
      [[], { FAKE_CT_EXISTS: "1" }, "container 105 already exists"],
      [["--ip", "192.168.1.50/24"], {}, "a static --ip needs --gateway"],
      [["--hostname", "bad name"], {}, "--hostname may contain only"],
      [["--port", "80"], {}, "--port must be between 1024 and 65535"],
      [["--port", "abc"], {}, "--port must be between 1024 and 65535"],
      [["--advertise-url", "https://x.com/path"], {}, "--advertise-url must be a bare http(s) origin"],
      [["--ip", "192.168.1.50/24", "--gateway", "192.168.1.1,firewall=0"], {}, "--gateway must be an IPv4 address"],
      [["--bridge", "vmbr0,firewall=1"], {}, "--bridge may contain only"],
      [["--ctid"], {}, "--ctid needs a value"],
      [["--gpu", "none", "--version"], {}, "--version needs a value"],
    ];
    for (const [args, env, message] of cases) {
      const { code, out } = sb.run(CREATE, args, env);
      expect(code, message).not.toBe(0);
      expect(out).toContain(message);
    }
    expect(pctCreate()).toBeUndefined();
  });

  it("sets a static address with its gateway", () => {
    expect(sb.run(CREATE, ["--gpu", "none", "--ip", "192.168.1.50/24", "--gateway", "192.168.1.1"]).code).toBe(0);
    expect(pctCreate()).toContain("--net0 name=eth0,bridge=vmbr0,ip=192.168.1.50/24,gw=192.168.1.1");
  });

  it("gives up on a container whose network never comes up", () => {
    const { code, out } = sb.run(CREATE, ["--gpu", "none"], { FAKE_NO_NET: "2", LOXAIC_NETWORK_TIMEOUT: "0" });
    expect(code).not.toBe(0);
    expect(out).toContain("cannot resolve github.com");
  });

  it("says how to retry or remove the container when the install inside it fails", () => {
    const { code, out } = sb.run(CREATE, ["--gpu", "none"], { FAKE_INSTALL_EXIT: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain("pct exec 105 -- /usr/local/sbin/loxaic-install, or remove it with: pct destroy 105");
  });

  it("pushes a local installer instead of downloading one when told to", () => {
    const local = path.join(sb.dir, "install.sh");
    writeFileSync(local, "# local\n");
    expect(sb.run(CREATE, ["--gpu", "none"], { LOXAIC_INSTALL_SCRIPT: local }).code).toBe(0);
    expect(sb.log).toContain(`pct push 105 ${local} /usr/local/sbin/loxaic-install --perms 0755`);
    expect(sb.log.some((l) => l.startsWith("curl"))).toBe(false);
  });
});
