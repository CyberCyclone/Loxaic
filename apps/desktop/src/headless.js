#!/usr/bin/env -S node
// Plain-Node entry point for the self-contained stack, no window, no
// Chromium. Never imports "electron" — this is what lets a systemd unit run
// it with ELECTRON_RUN_AS_NODE=1 set on the packaged binary and never
// initialise a display, so headless installs (Proxmox VM/LXC) need no xvfb.
//
// Also reachable as `Loxaic --headless` (see main.js), which re-execs
// itself into this same file for a display-having machine's convenience.
import "./cwd-guard.js";
import os from "node:os";
import path from "node:path";
import { startStack } from "./supervisor/index.js";
import { defaultDataDir, resolveRuntimePaths, tsnetProxyPath } from "./supervisor/paths.js";
import { startTsnet } from "./supervisor/tsnet.js";
import { readSecrets } from "./supervisor/secrets.js";
import { buildConfig, loadConfig, saveConfig } from "./supervisor/config.js";
import { resetPassword } from "./supervisor/reset-password.js";
import { runClient, sessionCheckOverride } from "./supervisor/client-runtime.js";
import { join, setRunModelsCommand, signOutCommand } from "./headless-client.js";
import { appVariant } from "./variant.js";

const HELP = `Usage: loxaic-headless [options]

Runs the self-contained Loxaic stack (embedded Postgres + server) with no
window, for server installs.

Options:
  --port <n>          Server port (default: 4100, or $LOXAIC_PORT).
                       --loxaic-port also accepted (same flag the GUI uses).
  --host <addr>        Bind address (default: from config.json, else 0.0.0.0)
  --data-dir <path>    Data directory (default: platform user-data dir, or
                       $LOXAIC_DATA_DIR). --loxaic-data-dir also accepted.
  --as-host            Configure this install as a Host (serves other users)
                       and persist it, then start. Requires a container engine.
  --host-name <name>   Name shown against this host's models (default: hostname)
  --bind <lan|localhost>  Persisted bind choice, with --as-host (default: lan)
  --advertise-url <u>  Persisted public address, with --as-host (a reverse
                       proxy or domain other machines should use instead of
                       this one's own LAN address)
  --inference-url <u>  Deprecated. An inference backend this install used before
                       it ran llama.cpp itself: converted once into a provider
                       (Settings > Model Providers), then ignored
  --mock-inference     Use the mock inference provider (sets MOCK_INFERENCE=true)
  --reset-password <email>
                       Reset that user's password to a temporary one, print
                       it, and exit. Uses this install's database (safe while
                       the app or service is running); the server must have
                       started once on this version. Run it from a shell, not
                       a service unit: the password is printed to stdout.
  --help               Show this help and exit

Joining a host (a client: this machine's models and folders, offered to it):
  --join <host URL>    Sign in to that host and make this install its client,
                       then exit. Asks for the email and password on the
                       terminal (run it over \`ssh -t\`); the password is
                       never taken from argv or env. Start the service
                       afterwards, with no flags, to connect.
  --email <address>    The email to sign in with, instead of being asked
  --password-stdin     Read the password from the first line of stdin
  --yes                Don't ask before a Host or Solo install becomes a client
  --run-models, --no-run-models
                       Offer this machine's models to the host, or stop.
                       With --join, set it as it joins; alone, move the switch
  --sign-out           Sign this install out of its host and exit

A client that is not signed in, or that its host signs out, exits with code 2:
name it in the unit's RestartPreventExitStatus so systemd does not retry it.

Instance mode is read from <data-dir>/config.json — the same file the desktop
app writes — so a machine set up through the GUI restarts headless unchanged.
`;

/**
 * Value of a --name <value> or --name=value CLI flag, or undefined.
 * Accepts any of several equivalent names — main.js's GUI mode and this
 * standalone entry document slightly different flag names for the same
 * option (`--loxaic-port` vs `--port`), and `Loxaic --headless
 * --loxaic-port=X` forwards whatever the user typed verbatim, so both must
 * resolve to the same value here or the flag silently falls back to default.
 */
function getFlag(...names) {
  for (const name of names) {
    const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const idx = process.argv.indexOf(`--${name}`);
    if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  }
  return undefined;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function listAddresses(port) {
  const addrs = ["localhost"];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      if (iface.family === "IPv4" && !iface.internal) addrs.push(iface.address);
    }
  }
  return addrs.map((a) => `http://${a}:${String(port)}`);
}

async function main() {
  if (hasFlag("help") || hasFlag("h")) {
    process.stdout.write(HELP);
    return;
  }

  if (hasFlag("inference-url")) {
    // Still accepted so an existing service unit keeps starting; the server
    // turns it into an added provider on first boot and ignores it after.
    process.env.INFERENCE_BASE_URL = getFlag("inference-url");
    console.warn(
      "[loxaic] --inference-url is deprecated: local models are now served by the built-in llama.cpp runtime. " +
        "The URL is kept as a provider under Settings > Model Providers; remove the flag once that is done.",
    );
  }
  if (hasFlag("mock-inference")) process.env.MOCK_INFERENCE = "true";

  const dataDir = getFlag("data-dir", "loxaic-data-dir") ?? process.env.LOXAIC_DATA_DIR ?? defaultDataDir();

  // `--client` was never a flag. Say what is, rather than silently starting a
  // *host*, which is what ignoring it would do.
  if (hasFlag("client") || getFlag("client")) {
    console.error("To make this install a client of a host, run --join <host URL> once, then start it with no flags.");
    process.exit(2);
  }

  // One-shot client commands: each changes the stored config or session and
  // exits; the service picks it up when it next starts.
  if (hasFlag("join") || process.argv.some((a) => a.startsWith("--join="))) {
    const hostUrl = getFlag("join");
    if (!hostUrl || hostUrl.startsWith("--")) {
      console.error("Usage: --join <host URL>");
      process.exit(2);
    }
    if (process.argv.some((a) => a.startsWith("--password=") || a === "--password")) {
      console.error("Never put a password on the command line. Run --join from a terminal, or use --password-stdin.");
      process.exit(2);
    }
    const runModels = hasFlag("run-models") ? true : hasFlag("no-run-models") ? false : undefined;
    process.exit(
      await join({
        dataDir,
        hostUrl,
        email: getFlag("email"),
        passwordStdin: hasFlag("password-stdin"),
        runModels,
        yes: hasFlag("yes"),
      }),
    );
  }
  if (hasFlag("sign-out")) process.exit(await signOutCommand({ dataDir }));
  if (hasFlag("run-models") || hasFlag("no-run-models")) {
    process.exit(setRunModelsCommand({ dataDir, enabled: hasFlag("run-models") }));
  }

  // The instance config the GUI wrote (shared dataDir, so a machine set up
  // through the app can be restarted headless without reconfiguring it).
  // `--host` forces host mode for a machine that has never seen the GUI.
  let instance = loadConfig(dataDir);
  if (hasFlag("host-mode") || hasFlag("as-host")) {
    instance = buildConfig(
      {
        mode: "host",
        host: {
          name: getFlag("host-name"),
          bind: getFlag("bind"),
          advertiseUrl: getFlag("advertise-url"),
        },
      },
      instance,
    );
    saveConfig(dataDir, instance);
    // A Host holds no client session: one left from a --join would stay live
    // on its host with nothing here able to revoke it.
    await signOutCommand({ dataDir, out: () => {} });
  }
  // A client runs no server of its own: the executor, and the device node
  // when "Run models on this device" is on, connect out to its host.
  if (instance?.mode === "client") {
    if (hasFlag("reset-password") || process.argv.some((a) => a.startsWith("--reset-password="))) {
      console.error("A client has no database of its own to reset a password in; reset it on the host.");
      process.exit(2);
    }
    const { serverDir, migrationsDir } = resolveRuntimePaths();
    process.exit(
      await runClient({
        dataDir,
        serverDir,
        migrationsDir,
        productName: appVariant().productName,
        log: (line) => { console.log(line); },
        ...sessionCheckOverride(process.env.LOXAIC_CLIENT_SESSION_CHECK_MS),
      }),
    );
  }

  // Before anything that would start a server: this is a one-shot command
  // against this install's own database, for an admin who has forgotten their
  // password (there is no email reset). A client install has no database,
  // which the client branch above already says.
  if (hasFlag("reset-password") || process.argv.some((a) => a.startsWith("--reset-password="))) {
    const email = getFlag("reset-password");
    if (!email || email.startsWith("--")) {
      console.error("Usage: --reset-password <email>");
      process.exit(2);
    }
    process.exit(await resetPassword({ dataDir, instance, email, log: (line) => { console.error(line); } }));
  }

  const port = Number(
    getFlag("port", "loxaic-port") ?? process.env.LOXAIC_PORT ?? instance?.host?.port ?? 4100,
  );
  const host = getFlag("host") ?? undefined;

  const stack = await startStack({
    dataDir,
    port,
    host,
    log: (line) => { console.log(line); },
    instance,
  });

  console.log("Loxaic is running:");
  for (const url of listAddresses(stack.port)) console.log(`  ${url}`);
  console.log(`Data directory: ${dataDir}`);

  // A Host set up through the GUI to expose itself keeps that exposure when
  // it restarts headless — "the machine nobody sits at" is exactly the
  // stored-auth-key case, and this used to drop off the tailnet silently
  // while the help text promised the config carried over unchanged. Same
  // shape as the GUI's startServeTsnet, minus the browser: an approval link
  // is printed for whoever reads the log.
  let tsnet = null;
  const tailnet = instance?.mode === "host" ? instance.host?.tailnet : null;
  if (tailnet?.enabled) {
    tsnet = startTsnet({
      bin: tsnetProxyPath(),
      mode: "serve",
      upstream: `http://127.0.0.1:${String(stack.port)}`,
      hostname: tailnet.hostname,
      funnel: Boolean(tailnet.funnel),
      controlUrl: tailnet.controlUrl,
      authKey: readSecrets(dataDir).tsnetAuthKey,
      stateDir: path.join(dataDir, "tsnet-serve"),
      log: (line) => { console.log(line); },
      onState: (s) => {
        if (s.state === "needs-auth" && s.authUrl) console.log(`Tailscale needs approval for this machine: ${s.authUrl}`);
        if (s.state === "error" && s.error) console.error(`Tailscale: ${s.error}`);
      },
    });
    tsnet.ready
      .then(async (url) => {
        console.log(`Reachable on the tailnet at ${url}`);
        if (instance.host.advertiseUrl) return; // an explicit address wins, as everywhere else
        try {
          await stack.setAdvertiseUrl(url);
        } catch (err) {
          console.error(`could not re-advertise as ${url}: ${err instanceof Error ? err.message : String(err)}`);
        }
      })
      .catch(() => undefined); // onState has already printed the reason
  }

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${signal} received — shutting down`);
    Promise.all([stack.stop(), tsnet ? tsnet.stop() : Promise.resolve()]).then(
      () => process.exit(0),
      (err) => { console.error(err); process.exit(1); },
    );
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
