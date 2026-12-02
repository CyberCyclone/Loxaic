// Two desktop apps out of one codebase: Loxaic and Loxaic Beta.
//
// `LOXAIC_VARIANT` decides which one is being packaged. A beta tester installs
// a *different application* — its own name, its own bundle id, its own data
// directory — so it sits beside the stable app rather than replacing it, and
// neither can update into the other. That replaces the old in-app channel
// switch, which could disagree with what the binary was actually following.
//
// This lives beside electron-builder.config.cjs rather than inside it because
// electron-builder validates the config object against its schema and rejects
// unknown properties — so the config file can export a config and nothing
// else, while the table and the function over it stay testable here.
//
// **One variant per tag is not required, and that is the point.** Both
// variants publish an update manifest, and the stable one is always
// `latest*.yml`; two of those in a single GitHub release would overwrite each
// other. The beta variant therefore pins `publish.channel: "beta"`, so it
// writes `beta*.yml` on *every* tag it is built for — which is what lets the
// release workflow build the beta app for a stable tag too, and is the whole
// reason a beta tester keeps receiving releases instead of being stranded on
// the last prerelease.
//
// Nothing sets LOXAIC_VARIANT yet: the release workflow packages both variants
// from its own matrix, and that arrives with the release-pipeline stage. Until
// then every build here is the stable app, which is the right default but
// means the beta feed described above has no artifacts behind it.

const releaseRepo = require("../src/updates/release-repo.cjs");

const VARIANTS = {
  production: {
    productName: "Loxaic",
    appId: "com.loxaic.desktop",
    artifactName: "Loxaic-${version}-${os}-${arch}.${ext}",
    executableName: "loxaic",
    // No `channel`: electron-builder defaults to "latest", which is what an
    // installed stable app asks /releases/latest for.
    channel: undefined,
  },
  beta: {
    productName: "Loxaic Beta",
    appId: "com.loxaic.desktop.beta",
    // Spelled out rather than derived from ${productName}, which contains a
    // space: an installer called "Loxaic Beta-1.2.3-mac-arm64.dmg" is a
    // download link nobody can paste without quoting.
    artifactName: "Loxaic-Beta-${version}-${os}-${arch}.${ext}",
    // Pinned rather than inferred, for both variants. Without it
    // LinuxPackager falls back to `appInfo.sanitizedName.toLowerCase()`, and
    // `sanitizedName` is `sanitizeFileName(metadata.name)` — the *package*
    // name, `@loxaic/desktop`, which sanitizes to `@loxaicdesktop` because
    // only the slash is stripped. Neither productName nor artifactName
    // influences it, so the stable app's Linux executable was already
    // misnamed; it is latent only because packaging has never been exercised
    // on Linux here.
    executableName: "loxaic-beta",
    channel: "beta",
  },
};

// The app icon, relative to this package, for every platform: electron-builder
// makes the .icns, .ico and Linux sizes from it. Named rather than left to its
// auto-detection, which falls back to Electron's own icon without a word.
// macOS's grid: an 824 px rounded square in a 1024 canvas, the mark centred.
const ICON = "build/icon.png";

function variantFor(raw) {
  const key = raw ?? "production";
  const variant = Object.hasOwn(VARIANTS, key) ? VARIANTS[key] : undefined;
  if (!variant) {
    throw new Error(`LOXAIC_VARIANT="${key}" is not one of ${Object.keys(VARIANTS).join(", ")}`);
  }
  return { key, ...variant };
}

function configFor(rawVariant) {
  const variant = variantFor(rawVariant);
  return {
    appId: variant.appId,
    productName: variant.productName,
    // The packaged package.json is how the *running* app learns which variant
    // it is — src/variant.js reads it. `productName` at the top level is also
    // what Electron reads for `app.name`, and therefore for `userData`:
    // without it Electron falls back to the package name (`@loxaic/desktop`)
    // and disagrees with `defaultDataDir()`. Setting it here fixes that for
    // both variants and is what keeps their data directories apart.
    extraMetadata: {
      productName: variant.productName,
      loxaicVariant: variant.key,
    },
    npmRebuild: false,
    // Deliberate, and load-bearing: Electron patches `child_process.execFile`
    // to read out of app.asar but not `spawn`, and embedded-postgres spawns
    // initdb/postgres from its own package paths. It also means src/ and the
    // packaged package.json are plain files the app can read at runtime.
    asar: false,
    files: ["src/**/*"],
    extraResources: [
      { from: "../mobile/dist", to: "web" },
      { from: "resources/tsnet-proxy", to: "tsnet-proxy" },
      // The server's node_modules is its own entry, and excluded here so the
      // two never copy the same tree: electron-builder 26 drops a
      // `node_modules` at the root of any extraResources source, before any
      // filter is read, so inside this one it never arrives. afterPack
      // (checkPackagedApp) fails the build if that ever recurs.
      { from: "resources/server", to: "server", filter: ["**/*", "!node_modules{,/**}"] },
      { from: "resources/server/node_modules", to: "server/node_modules" },
      // What the app redistributes and under which licences: our own, and
      // everyone else's (scripts/third-party-notices.mjs, run by `package`).
      { from: "../../LICENSE", to: "LICENSE" },
      { from: "../../NOTICE", to: "NOTICE" },
      { from: "resources/THIRD_PARTY_NOTICES.txt", to: "THIRD_PARTY_NOTICES.txt" },
      // Electron's own licence and Chromium's, taken from the Electron release
      // by the notices step: they sit beside Electron.app, not inside it, so a
      // macOS bundle would otherwise ship Chromium with none of its notices.
      { from: "resources/electron-licenses/LICENSE.electron.txt", to: "LICENSE.electron.txt" },
      { from: "resources/electron-licenses/LICENSES.chromium.html", to: "LICENSES.chromium.html" },
      // For src/window-icon.js: Linux shows a window's own icon in the taskbar
      // when no launcher entry is matched to the window.
      { from: ICON, to: "icon.png" },
    ],
    artifactName: variant.artifactName,
    afterPack: checkPackagedApp,
    publish: [
      {
        provider: "github",
        ...releaseRepo,
        ...(variant.channel ? { channel: variant.channel } : {}),
      },
    ],
    // No `identity` and no `forceCodeSigning`: a keychain certificate signs, and
    // none packages unsigned with a warning. Never `identity: null` (it unsigns
    // every release); skip signing locally with CSC_IDENTITY_AUTO_DISCOVERY=false.
    mac: {
      icon: ICON,
      // Keep `zip`: MacUpdater downloads the zip, not the dmg.
      target: ["dmg", "zip"],
      category: "public.app-category.developer-tools",
      // Electron 44's floor (its README's "Platform support"); 33 ran on 11.
      // As LSMinimumSystemVersion it makes macOS refuse to open the app with
      // a sentence naming the version, rather than the app failing to start.
      minimumSystemVersion: "13.0",
      hardenedRuntime: true,
      // Deliberate: this assessment runs before notarization, so a signed app
      // fails it by construction. Check the stapled build with `spctl -a -vv -t install`.
      gatekeeperAssess: false,
      // The same file for both: no sandboxed helper process needs a narrower set.
      entitlements: "build/entitlements.mac.plist",
      entitlementsInherit: "build/entitlements.mac.plist",
      // Needs APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID together:
      // none set skips notarization silently (local builds), one or two throws.
      notarize: true,
      // macOS 15+ gates a third-party app's connections to LAN addresses
      // behind Local Network permission, and refuses them inside the Mac
      // until it is granted — so joining a host at http://192.168.x.x never
      // reaches the server, while `curl` from Terminal (exempt) succeeds. This
      // string is what the permission prompt shows; without it the prompt
      // gives no reason. The first beta.3 Mac install failed to reach a LAN
      // headless host exactly this way.
      // The location strings are what macOS's prompt shows when a
      // conversation asks for the location (get_location) and the person
      // allows it; without them the request is refused without a prompt.
      extendInfo: {
        NSLocalNetworkUsageDescription: `${variant.productName} connects to Loxaic servers on your local network, such as a host you join by its LAN address.`,
        NSLocationUsageDescription: `${variant.productName} shares your approximate location with a conversation only when you allow it.`,
        NSLocationWhenInUseUsageDescription: `${variant.productName} shares your approximate location with a conversation only when you allow it.`,
      },
    },
    win: { target: "nsis", icon: ICON },
    // Named, not left to auto-detection, which skips a missing file without a
    // word. Without it an upgrade can get stuck: see the file's own comment.
    nsis: { oneClick: true, include: "build/installer.nsh" },
    linux: {
      target: ["AppImage", "deb"],
      icon: ICON,
      category: "Development",
      executableName: variant.executableName,
      // A .deb must name a maintainer and a homepage, and electron-builder
      // refuses to build one without both (FpmTarget.computeFpmMetaInfoOptions)
      // — which is how the first Linux release uploaded its AppImage and then
      // failed. The homepage lives in package.json. The maintainer is set here
      // rather than through package.json `author`, which electron-builder would
      // otherwise require to carry an email address; this is GitHub's no-reply
      // form of the repository owner, so nobody's inbox ships in the package.
      maintainer: "CyberCyclone <CyberCyclone@users.noreply.github.com>",
    },
  };
}

/** The package embedded-postgres's dist/binary.js imports its binaries from on a platform. */
function postgresBinariesPackage(platform, arch) {
  return `@embedded-postgres/${platform === "win32" ? "windows" : platform}-${arch === "armv7l" ? "arm" : arch}`;
}

/**
 * The executables a packaged app must carry to run its database, relative to
 * the app's node_modules: what each binaries package's dist/index.js points
 * at. A universal mac app runs on either chip, so it needs both.
 */
function postgresExecutables(platform, arch) {
  const arches = platform === "darwin" && arch === "universal" ? ["arm64", "x64"] : [arch];
  const ext = platform === "win32" ? ".exe" : "";
  return arches.flatMap((a) => ["pg_ctl", "initdb", "postgres"].map((bin) => `${postgresBinariesPackage(platform, a)}/native/bin/${bin}${ext}`));
}

/**
 * Fails packaging when the built app is missing what it needs to start its
 * stack; nothing else notices before a user's app fails to. It checks:
 *
 *   - the server payload: electron-builder copies resources with its own
 *     filters, so a payload build-server.mjs checked can still arrive
 *     incomplete.
 *   - embedded Postgres's binaries: electron-builder 26 collects the app's
 *     node_modules with the package manager it detects, and detected as npm
 *     (`npx electron-builder` run from this directory) it leaves out pnpm's
 *     platform package, so the app cannot start its database.
 *   - the server's dependencies: each one is somewhere Node will look.
 *   - on Windows, that the server holds no links. This runs before the
 *     installer is made, and links still work here but not once installed
 *     (flatten-modules.mjs). Packaged on Windows for the same arch, the app
 *     must also load the device node's imports from a copy of the payload
 *     outside the checkout (serverLoadProblem); the server's own entry is not
 *     loaded.
 */
async function checkPackagedApp(context) {
  const { existsSync } = require("node:fs");
  const path = require("node:path");
  const { Arch } = require("electron-builder");
  const { linksIn, missingFromPayload, serverLoadProblem, unreachableDependencies } = await import("./server-payload.mjs");
  const resourcesDir = context.packager.getResourcesDir(context.appOutDir);
  const serverDir = path.join(resourcesDir, "server");
  const missing = missingFromPayload(serverDir).map((entry) => `server/${entry}`);
  for (const executable of postgresExecutables(context.electronPlatformName, Arch[context.arch])) {
    if (!existsSync(path.join(resourcesDir, "app/node_modules", executable))) missing.push(`app/node_modules/${executable}`);
  }
  if (missing.length > 0) {
    throw new Error(`The packaged app at ${resourcesDir} is missing ${missing.join(", ")}.`);
  }
  const unreachable = unreachableDependencies(serverDir);
  if (unreachable.length > 0) {
    throw new Error(`The packaged server at ${serverDir} cannot find dependencies it needs: ${unreachable.join(", ")}.`);
  }
  if (context.electronPlatformName === "win32") {
    const links = linksIn(serverDir);
    if (links.length > 0) {
      throw new Error(`The packaged server at ${serverDir} holds links, which a Windows installer cannot keep: ${links.slice(0, 5).join(", ")} (${String(links.length)} in all).`);
    }
    if (process.platform === "win32" && Arch[context.arch] === process.arch) {
      const exe = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
      const problem = serverLoadProblem(exe, serverDir);
      if (problem) throw new Error(`The packaged app cannot load its server: ${problem}`);
    }
  }
  if (context.electronPlatformName === "darwin") {
    const problem = macIconProblem(path.join(resourcesDir, "..", "Info.plist"), resourcesDir);
    if (problem) throw new Error(`${problem} Check that ${ICON} exists and mac.icon names it.`);
  }
}

/** Why a Mac bundle would not show Loxaic's icon, or null when it would. */
function macIconProblem(plistPath, resourcesDir) {
  const { existsSync, readFileSync } = require("node:fs");
  const path = require("node:path");
  if (!existsSync(plistPath)) return `The packaged app has no Info.plist at ${plistPath}.`;
  let text = readFileSync(plistPath);
  // electron-builder writes XML. A binary plist is read the way macOS reads
  // it; Mac packaging runs on macOS, where plutil is.
  if (text.subarray(0, 6).toString() === "bplist") {
    const { execFileSync } = require("node:child_process");
    text = execFileSync("plutil", ["-convert", "xml1", "-o", "-", plistPath]);
  }
  const match = /<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/.exec(text.toString("utf8"));
  if (!match) return "The packaged app's Info.plist names no CFBundleIconFile.";
  const name = match[1];
  if (/^electron(\.icns)?$/.test(name)) return `The packaged app carries Electron's own icon (${name}), not Loxaic's.`;
  // macOS also accepts the name without its extension.
  const file = path.extname(name) ? name : `${name}.icns`;
  if (!existsSync(path.join(resourcesDir, file))) return `The packaged app's Info.plist names ${name}, but ${resourcesDir} has no ${file}.`;
  return null;
}

/**
 * The extraResources sources that are not on disk, relative to `projectDir`.
 *
 * electron-builder only logs "file source doesn't exist" for one and packages
 * on, exit 0 — so a build that skipped a step (build:notices above all, which
 * is the only thing that writes the licences) produced a release-shaped app
 * missing them, and nothing failed. electron-builder.config.cjs refuses to
 * return a config while this is non-empty.
 */
function missingResources(config, projectDir) {
  const { existsSync } = require("node:fs");
  const path = require("node:path");
  return config.extraResources.map((r) => r.from).filter((from) => !existsSync(path.resolve(projectDir, from)));
}

module.exports = { configFor, missingResources, checkPackagedApp, postgresBinariesPackage, postgresExecutables, VARIANTS, ICON };
