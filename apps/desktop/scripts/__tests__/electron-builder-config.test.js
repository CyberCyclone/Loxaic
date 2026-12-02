import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The packaging config decides what a beta tester actually installs. Two of
 * its fields are load-bearing in ways that only show up after a release is
 * published, which is far too late to find out:
 *
 *   - `publish.channel: "beta"` is what makes the beta variant write
 *     `beta*.yml`. Without it both variants would write `latest*.yml` and the
 *     second one uploaded into a release would overwrite the first.
 *   - `extraMetadata.productName` is what Electron reads for `app.name`, and
 *     therefore `userData` — the thing that keeps the two apps' embedded
 *     Postgres data directories apart.
 */
const require_ = createRequire(import.meta.url);
const { configFor, missingResources, checkPackagedApp, postgresBinariesPackage, postgresExecutables, ICON } = require_("../builder-variants.cjs");
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const plist = (icon) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n  <key>CFBundleIconFile</key>\n  <string>${icon}</string>\n</dict>\n</plist>\n`;

// electron-builder's Arch enum, with the name of each: 1 is x64, 3 is arm64.
const [HOST_ARCH, OTHER_ARCH] = process.arch === "arm64" ? [[3, "arm64"], [1, "x64"]] : [[1, "x64"], [3, "arm64"]];

describe("the packaged server's dependencies", () => {
  /** A packaged app that passes every check, for the checks below to break. */
  async function packed(platform, [arch, archName]) {
    const outDir = mkdtempSync(path.join(os.tmpdir(), "loxaic-packed-"));
    const resourcesDir = path.join(outDir, "resources");
    const write = (rel, text = "") => {
      mkdirSync(path.dirname(path.join(resourcesDir, rel)), { recursive: true });
      writeFileSync(path.join(resourcesDir, rel), text);
    };
    const { PAYLOAD_REQUIRED } = await import("../server-payload.mjs");
    for (const required of PAYLOAD_REQUIRED) write(`server/${required}`, required === "package.json" ? "{}" : "");
    for (const executable of postgresExecutables(platform, archName)) write(`app/node_modules/${executable}`);
    const packager = { getResourcesDir: () => resourcesDir, appInfo: { productFilename: "Loxaic Beta" } };
    return { outDir, resourcesDir, write, context: { appOutDir: outDir, arch, electronPlatformName: platform, packager } };
  }

  it("fail packaging on any platform when one cannot be found", async () => {
    for (const platform of ["linux", "win32"]) {
      const { outDir, write, context } = await packed(platform, OTHER_ARCH);
      try {
        await expect(checkPackagedApp(context)).resolves.toBeUndefined();
        write("server/package.json", JSON.stringify({ dependencies: { avvio: "9" } }));
        await expect(checkPackagedApp(context)).rejects.toThrow(/cannot find dependencies it needs: the server -> avvio/);
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
  });

  it("may not rely on links in a Windows app, whose installer cannot keep them", async () => {
    for (const platform of ["linux", "win32"]) {
      const { outDir, resourcesDir, context } = await packed(platform, OTHER_ARCH);
      try {
        symlinkSync(path.join(resourcesDir, "server/dist"), path.join(resourcesDir, "server/node_modules/linked"), "junction");
        const checked = expect(checkPackagedApp(context));
        if (platform === "win32") await checked.rejects.toThrow(/holds links.*linked \(1 in all\)/);
        else await checked.resolves.toBeUndefined();
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
  });

  it.runIf(process.platform === "win32")("must load under the packaged Windows app itself", async () => {
    const { outDir, write, context } = await packed("win32", HOST_ARCH);
    try {
      // Node stands in for the app, which is run as Node.
      copyFileSync(process.execPath, path.join(outDir, "Loxaic Beta.exe"));
      write("server/package.json", JSON.stringify({ type: "module" }));
      write("server/dist/node.js", `console.error("no session token on stdin"); process.exit(2);`);
      await expect(checkPackagedApp(context)).resolves.toBeUndefined();
      write("server/dist/node.js", `import "not-installed";`);
      await expect(checkPackagedApp(context)).rejects.toThrow(/cannot load its server: exit code 1[\s\S]*not-installed/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the electron-builder config", () => {
  it("packages the stable app by default", () => {
    const config = configFor(undefined);
    expect(config.productName).toBe("Loxaic");
    expect(config.appId).toBe("com.loxaic.desktop");
    // No channel: electron-builder writes latest*.yml, which is what an
    // installed stable app asks /releases/latest for.
    expect(config.publish[0].channel).toBeUndefined();
    expect(config.extraMetadata).toEqual({ productName: "Loxaic", loxaicVariant: "production" });
  });

  it("packages the beta app as a separate application", () => {
    const config = configFor("beta");
    expect(config.productName).toBe("Loxaic Beta");
    // A different appId is what lets both be installed at once; the same id
    // would make one an upgrade of the other.
    expect(config.appId).toBe("com.loxaic.desktop.beta");
    expect(config.publish[0].channel).toBe("beta");
    expect(config.extraMetadata).toEqual({ productName: "Loxaic Beta", loxaicVariant: "beta" });
  });

  it("names the beta artifacts without a space", () => {
    // ${productName} would interpolate to "Loxaic Beta", and an installer
    // called "Loxaic Beta-1.2.3-mac-arm64.dmg" is a link nobody can paste.
    expect(configFor("beta").artifactName).toBe("Loxaic-Beta-${version}-${os}-${arch}.${ext}");
    expect(configFor("production").artifactName).toBe("Loxaic-${version}-${os}-${arch}.${ext}");
  });

  it("pins the Linux executable name rather than letting it be inferred", () => {
    // electron-builder lowercases the product name without replacing
    // whitespace, so "Loxaic Beta" would produce `loxaic beta` — a name with
    // a space in a .desktop entry, and one nothing outside the build could
    // guess. Naming it makes it ours.
    expect(configFor("beta").linux.executableName).toBe("loxaic-beta");
    expect(configFor("production").linux.executableName).toBe("loxaic");
  });

  it("refuses a variant it does not know", () => {
    expect(() => configFor("nightly")).toThrow(/LOXAIC_VARIANT="nightly"/);
  });

  it("keeps the packaging facts both variants depend on", () => {
    for (const variant of ["production", "beta"]) {
      const config = configFor(variant);
      // zip alongside dmg: MacUpdater downloads the zip, and without it a mac
      // update has nothing to fetch. asar false so embedded-postgres can
      // spawn its own binaries and the app can read its package.json.
      expect(config.mac.target).toEqual(["dmg", "zip"]);
      expect(config.asar).toBe(false);
      expect(config.npmRebuild).toBe(false);
      expect(config.mac.notarize).toBe(true);
      expect(config.mac.hardenedRuntime).toBe(true);
      expect(config.publish[0]).toMatchObject({ provider: "github", owner: "CyberCyclone", repo: "Loxaic" });
    }
  });

  it("carries the metadata a .deb refuses to build without", () => {
    // FpmTarget.computeFpmMetaInfoOptions throws unless there is a homepage
    // and a maintainer — and it throws only when the deb target actually
    // builds, which happens on a Linux release runner and nowhere else. The
    // first release uploaded its AppImage and then died on exactly this, so it
    // is asserted here, where a missing field costs seconds instead of a tag.
    const pkg = require_("../../package.json");
    expect(pkg.homepage).toMatch(/^https:\/\//);
    for (const variant of ["production", "beta"]) {
      expect(configFor(variant).linux.maintainer).toMatch(/^.+ <[^>]+@[^>]+>$/);
    }
  });

  it("declares why the Mac app needs the local network", () => {
    // Without a Local Network grant, macOS 15+ refuses an app's connections
    // to LAN hosts before they leave the machine, and the prompt that asks
    // for the grant shows this string. A missing key is invisible in every
    // test that doesn't join a LAN host from a packaged app.
    for (const variant of ["production", "beta"]) {
      const config = configFor(variant);
      expect(config.mac.extendInfo.NSLocalNetworkUsageDescription).toMatch(
        new RegExp(`^${config.productName} `),
      );
    }
  });

  it("ships every licence the app redistributes, on every platform", () => {
    // Shipping a binary built from MIT/BSD/Apache/LGPL code is conditional on
    // shipping those notices, and nothing at runtime would notice them missing.
    // Electron's and Chromium's in particular are not inside Electron.app, so a
    // macOS bundle lacked them until they were listed here. They come from the
    // notices step (resources/electron-licenses), never node_modules/electron/
    // dist: pnpm skips electron's install script, so CI and the release runners
    // never have that directory — which is how the first version of this failed.
    const resources = configFor(undefined).extraResources;
    const shipped = Object.fromEntries(resources.map((r) => [r.to, r.from]));
    for (const to of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt", "LICENSE.electron.txt", "LICENSES.chromium.html"]) {
      expect(shipped[to], to).toBeDefined();
    }
    // The rest are generated at package time; only the checked-in ones can be
    // asserted to exist, and the generated ones must come from resources/.
    for (const to of ["LICENSE", "NOTICE"]) {
      expect(existsSync(path.resolve(desktopDir, shipped[to])), shipped[to]).toBe(true);
    }
    for (const to of ["THIRD_PARTY_NOTICES.txt", "LICENSE.electron.txt", "LICENSES.chromium.html"]) {
      expect(shipped[to], to).toMatch(/^resources\//);
    }
  });

  it("ships the server's node_modules as a resource of its own", () => {
    // electron-builder 26 drops a node_modules at the root of any extraResources
    // source, so inside `resources/server` it never reaches the app.
    const resources = configFor(undefined).extraResources;
    expect(resources).toContainEqual({ from: "resources/server/node_modules", to: "server/node_modules" });
    // And the server's own entry leaves it out, so no build copies it twice.
    expect(resources.find((r) => r.from === "resources/server").filter).toContain("!node_modules{,/**}");
  });

  it("will not open on a macOS older than Electron's floor", () => {
    expect(configFor(undefined).mac.minimumSystemVersion).toBe("13.0");
  });

  it("fails packaging when the app is missing its server's or its database's files", async () => {
    const config = configFor(undefined);
    expect(config.afterPack).toBe(checkPackagedApp);
    const contentsDir = mkdtempSync(path.join(os.tmpdir(), "loxaic-packed-"));
    const resourcesDir = path.join(contentsDir, "Resources");
    mkdirSync(resourcesDir);
    writeFileSync(path.join(contentsDir, "Info.plist"), plist("icon.icns"));
    writeFileSync(path.join(resourcesDir, "icon.icns"), "");
    // electron-builder's Arch enum: 3 is arm64.
    const context = { appOutDir: "/unused", electronPlatformName: "darwin", arch: 3, packager: { getResourcesDir: () => resourcesDir } };
    const { PAYLOAD_REQUIRED } = await import("../server-payload.mjs");
    const make = (rel) => {
      mkdirSync(path.dirname(path.join(resourcesDir, rel)), { recursive: true });
      writeFileSync(path.join(resourcesDir, rel), rel.endsWith("package.json") ? "{}" : "");
    };
    try {
      for (const required of PAYLOAD_REQUIRED.filter((r) => !r.startsWith("node_modules/"))) make(`server/${required}`);
      for (const executable of postgresExecutables("darwin", "arm64")) make(`app/node_modules/${executable}`);
      await expect(checkPackagedApp(context)).rejects.toThrow(/missing server\/node_modules\/fastify/);
      for (const required of PAYLOAD_REQUIRED.filter((r) => r.startsWith("node_modules/"))) make(`server/${required}`);
      await expect(checkPackagedApp(context)).resolves.toBeUndefined();
      // The other arch's binaries are not this build's.
      await expect(checkPackagedApp({ ...context, arch: 1 })).rejects.toThrow(/missing app\/node_modules\/@embedded-postgres\/darwin-x64\/native\/bin\/pg_ctl/);
      // A manifest without the executables is not a database.
      rmSync(path.join(resourcesDir, "app/node_modules/@embedded-postgres/darwin-arm64/native"), { recursive: true });
      make("app/node_modules/@embedded-postgres/darwin-arm64/package.json");
      await expect(checkPackagedApp(context)).rejects.toThrow(/darwin-arm64\/native\/bin\/initdb/);
    } finally {
      rmSync(contentsDir, { recursive: true, force: true });
    }
  });

  describe("the Windows installer's own steps", () => {
    // These read the script: compiling and running it needs NSIS, which only
    // packaging downloads. They hold the parts whose loss would show up first
    // on a user's machine, partway through an upgrade.
    const macro = (name) => {
      const script = readFileSync(path.resolve(desktopDir, configFor(undefined).nsis.include), "utf8");
      const lines = script.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
      const start = lines.findIndex((line) => line.split(" ").slice(0, 2).join(" ") === `!macro ${name}`);
      expect(start, name).toBeGreaterThanOrEqual(0);
      return lines.slice(start + 1, lines.indexOf("!macroend", start));
    };
    const define = (name) => {
      const script = readFileSync(path.resolve(desktopDir, configFor(undefined).nsis.include), "utf8");
      return new RegExp(`^!define ${name} (.*)$`, "m").exec(script)?.[1]?.trim();
    };

    it("are included in both variants", () => {
      for (const variant of ["production", "beta"]) {
        const { include } = configFor(variant).nsis;
        expect(include).toBe("build/installer.nsh");
        expect(existsSync(path.join(desktopDir, include))).toBe(true);
      }
    });

    it("close the app first, and never move files from the uninstaller", () => {
      // Defining customCheckAppRunning replaces electron-builder's own check,
      // so ours has to run it. The uninstaller runs this macro as well.
      expect(macro("customCheckAppRunning")).toEqual([
        "!insertmacro IS_POWERSHELL_AVAILABLE",
        "!insertmacro _CHECK_APP_RUNNING",
        "!ifndef BUILD_UNINSTALLER",
        "!insertmacro moveOldResources",
        "!endif",
      ]);
    });

    it("move the old files beside the install folder, and delete none of them before the old uninstaller runs", () => {
      // Beside $INSTDIR: the old uninstaller does not touch it, and it is on
      // the same volume, so the move is one rename.
      expect(define("OLD_RESOURCES")).toBe('"$INSTDIR.old"');
      const lines = macro("moveOldResources");
      expect(lines[0]).toBe('${if} ${FileExists} "$INSTDIR\\${UNINSTALL_FILENAME}"');
      expect(lines).toContain('Rename "$INSTDIR\\resources" "${OLD_RESOURCES}"');
      expect(lines.filter((line) => /^(RMDir|Delete)\b/.test(line))).toEqual([]);
      // The one delete here is of a stale copy, only while resources/ is
      // whole, or of a link, which this app never makes.
      const stale = lines.indexOf("!insertmacro tryDeleteOldResources stale");
      expect(lines.slice(stale - 7, stale)).toEqual([
        '${if} ${FileExists} "${OLD_RESOURCES}\\*.*"',
        "!insertmacro oldResourcesIsLink $R1",
        '${if} ${FileExists} "$INSTDIR\\resources\\*.*"',
        "${orIf} $R1 == 1",
        "StrCpy $R1 0",
        "deleteStale:",
        "IntOp $R1 $R1 + 1",
      ]);
      // Otherwise the leftover is the installed version's own, and goes back.
      expect(lines.indexOf('Rename "${OLD_RESOURCES}" "$INSTDIR\\resources"')).toBeGreaterThan(stale);
    });

    it("end what still runs from the install folder before touching its files", () => {
      // Without PowerShell, electron-builder ends only the app's executable, by
      // name, and the processes it started keep resources/ open.
      const lines = macro("moveOldResources");
      const end = lines.indexOf("!insertmacro endInstalledProcesses");
      // Only once it is known to be this app's folder.
      expect(end).toBe(1);
      expect(lines.indexOf("!insertmacro tryDeleteOldResources stale")).toBeGreaterThan(end);
      expect(lines.findIndex((line) => line.startsWith("Rename "))).toBeGreaterThan(end);
    });

    it("end processes by their full path under the install folder, never by name", () => {
      const lines = macro("endInstalledProcesses");
      // Other software runs its own postgres.exe, and neither PowerShell nor
      // wmic can be relied on.
      expect(lines.filter((line) => /tasklist|taskkill|wmic|powershell|nsProcess|\/IM\b/i.test(line))).toEqual([]);
      // Both folders a process can run from, each with the separator that
      // keeps a sibling ("Loxaic Beta") out, in the form other names resolve to.
      const prefixes = lines.indexOf('!insertmacro finalPath "$INSTDIR" $7');
      expect(lines.slice(prefixes, prefixes + 3)).toEqual([
        '!insertmacro finalPath "$INSTDIR" $7',
        'StrCpy $7 "$7\\"',
        'StrCpy $R2 "${OLD_RESOURCES}"',
      ]);
      // A link at OLD_RESOURCES is not this app's: only the folder it is in is
      // resolved, and its own name is appended as it is.
      expect(lines.filter((line) => line.includes("finalPath") && line.includes("OLD_RESOURCES"))).toEqual([]);
      const parent = lines.indexOf("!insertmacro finalPath $8 $8");
      expect(parent).toBeGreaterThan(prefixes);
      expect(lines.slice(parent - 3, parent)).toEqual(["IntOp $R3 $R3 + 1", "StrCpy $8 $R2 $R3", 'StrCpy $R2 $R2 "" $R3']);
      expect(lines.slice(parent + 1, parent + 6)).toEqual([
        "StrCpy $R3 $8 1 -1",
        '${if} $R3 != "\\"',
        'StrCpy $8 "$8\\"',
        "${endIf}",
        'StrCpy $8 "$8$R2\\"',
      ]);
      expect(lines[parent + 6]).toBe('!insertmacro isLocalDisk "$INSTDIR" $R6');
      const query = lines.findIndex((line) => line.includes("kernel32::QueryFullProcessImageNameW("));
      const terminate = lines.findIndex((line) => line.includes("kernel32::TerminateProcess("));
      expect(query).toBeGreaterThan(parent);
      // The path as reported first, then its final form against theirs; a
      // program on a network or removable drive only when the install folder
      // is not on a local disk either, since opening it can block.
      expect(lines.slice(query + 1, terminate)).toEqual([
        "${if} $R1 != 0",
        "StrCpy $R1 0",
        '!insertmacro isUnder $R0 "$INSTDIR\\"',
        '!insertmacro isUnder $R0 "${OLD_RESOURCES}\\"',
        "${if} $R1 == 0",
        "!insertmacro isLocalDisk $R0 $R2",
        "${if} $R2 == 1",
        "${orIf} $R6 == 0",
        "!insertmacro finalPath $R0 $R2",
        "!insertmacro isUnder $R2 $7",
        "!insertmacro isUnder $R2 $8",
        "${endIf}",
        "${endIf}",
        "${if} $R1 == 1",
        'DetailPrint "Closing $R0"',
      ]);
      // Never the installer itself, and its files are free once it returns.
      expect(lines).toContain("System::Call 'kernel32::GetCurrentProcessId()i.r9'");
      expect(lines.slice(lines.indexOf("${while} $3 < $2")).slice(0, 8)).toContain("${if} $4 == $9");
      expect(lines[terminate + 2]).toBe("System::Call 'kernel32::WaitForSingleObject(p r4, i 5000)i'");
      // It saves every register it and the macros it uses touch, so the steps
      // after it are unaffected.
      const pushed = lines.filter((line) => line.startsWith("Push ")).map((line) => line.slice(5));
      const restores = lines.slice(lines.indexOf("endProcesses_done:") + 1);
      const popped = restores.filter((line) => line.startsWith("Pop ")).map((line) => line.slice(4));
      expect(popped).toHaveLength(restores.length);
      expect(popped).toEqual([...pushed].reverse());
      const used = [lines, macro("finalPath"), macro("isUnder"), macro("isLocalDisk")].flat().join("\n").match(/\$R?\d\b/g);
      expect(new Set(pushed)).toEqual(new Set(used));
    });

    it("resolve every other name for a path before comparing it", () => {
      // An 8.3 name, a junction, or a junction in $INSTDIR itself: the text
      // differs, the file is the same.
      const lines = macro("finalPath");
      expect(lines[0]).toBe('StrCpy ${OUT} "${PATH}"');
      // Opened with no access and any sharing, so a running program's file
      // opens; FILE_FLAG_BACKUP_SEMANTICS, so a folder does too.
      expect(lines).toContain("System::Call 'kernel32::CreateFileW(w R5, i 0, i 7, p 0, i 3, i 0x02000000, p 0)p.R4'");
      const final = lines.indexOf("System::Call 'kernel32::GetFinalPathNameByHandleW(p R4, w .R5, i ${NSIS_MAX_STRLEN}, i 0)i.R3'");
      expect(final).toBeGreaterThan(0);
      // Only a whole result replaces the path; otherwise it stays as given.
      expect(lines.slice(final + 1, final + 5)).toEqual([
        "${if} $R3 > 0",
        "${andIf} $R3 < ${NSIS_MAX_STRLEN}",
        "StrCpy ${OUT} $R5",
        "${endIf}",
      ]);
      expect(lines).toContain("System::Call 'kernel32::CloseHandle(p R4)'");
      expect(macro("isUnder")).toEqual([
        'StrLen $R3 "${PREFIX}"',
        'StrCpy $R4 "${PATH}" $R3',
        '${if} $R4 == "${PREFIX}"',
        "StrCpy $R1 1",
        "${endIf}",
      ]);
    });

    it("count only a fixed or RAM disk as local, which a subst drive reports for its disk", () => {
      expect(macro("isLocalDisk")).toEqual([
        "StrCpy ${OUT} 0",
        'StrCpy $R3 "${PATH}" 1 1',
        '${if} $R3 == ":"',
        'StrCpy $R3 "${PATH}" 2',
        'StrCpy $R3 "$R3\\"',
        "System::Call 'kernel32::GetDriveTypeW(w R3)i.R4'",
        "${if} $R4 == 3",
        "${orIf} $R4 == 6",
        "StrCpy ${OUT} 1",
        "${endIf}",
        "${endIf}",
      ]);
    });

    it("remove a link at the old files' place alone, never what it points to", () => {
      // RMDir /r deletes the folder a junction points to, not the junction.
      expect(macro("oldResourcesIsLink")).toEqual([
        'Push "${OLD_RESOURCES}"',
        "System::Call 'kernel32::GetFileAttributesW(w s)i.s'",
        "Pop ${OUT}",
        "${if} ${OUT} == -1",
        "StrCpy ${OUT} 0",
        "${else}",
        "IntOp ${OUT} ${OUT} & 0x400",
        "${if} ${OUT} != 0",
        "StrCpy ${OUT} 1",
        "${endIf}",
        "${endIf}",
      ]);
      const lines = macro("tryDeleteOldResources");
      expect(lines.slice(0, 12)).toEqual([
        "Push $R2",
        "Push $R3",
        "Push $R4",
        "!insertmacro oldResourcesIsLink $R2",
        "${if} $R2 == 1",
        'RMDir "${OLD_RESOURCES}"',
        "${else}",
        'RMDir /r "${OLD_RESOURCES}"',
        "${endIf}",
        "${if} $R2 == 0",
        '${andIf} ${FileExists} "${OLD_RESOURCES}\\*.*"',
        'StrCpy $R2 "${OLD_RESOURCES}"',
      ]);
      // Every other recursive delete is inside that second block.
      const end = lines.lastIndexOf("${endIf}");
      expect(lines.slice(end + 1)).toEqual(["Pop $R4", "Pop $R3", "Pop $R2"]);
      const recursive = lines.map((line, i) => (/rd \/s|RMDir \/r/.test(line) ? i : -1)).filter((i) => i > 9);
      expect(recursive.length).toBeGreaterThan(0);
      for (const i of recursive) expect(i).toBeLessThan(end);
    });

    it("put the old files back when the old uninstaller fails, and delete them when it succeeds", () => {
      const lines = macro("customUnInstallCheck");
      const failed = lines.indexOf("${elseif} $R0 != 0");
      const succeeded = lines.indexOf("${else}", failed);
      expect(failed).toBeGreaterThan(0);
      const restore = lines.indexOf('Rename "${OLD_RESOURCES}" "$INSTDIR\\resources"');
      expect(restore).toBeGreaterThan(failed);
      expect(restore).toBeLessThan(succeeded);
      // What electron-builder's own handling does, which this replaces.
      expect(lines.slice(succeeded - 4, succeeded)).toEqual([
        'MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"',
        "DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`",
        "SetErrorLevel 2",
        "Quit",
      ]);
      expect(lines[0]).toBe("${if} ${Errors}");
      expect(lines.slice(succeeded + 1)).toEqual(["!insertmacro deleteOldResourcesQuietly uninstalled", "${endIf}"]);
      expect(lines.slice(1, failed)).toEqual([
        "DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`",
        "!insertmacro deleteOldResourcesQuietly launchFailed",
      ]);
    });

    it("can delete paths past Windows' 260 characters, on a network folder too", () => {
      const lines = macro("tryDeleteOldResources");
      expect(lines).toContain('RMDir /r "${OLD_RESOURCES}"');
      expect(lines).toContain('RMDir /r "\\\\?\\$R2"');
      // A network folder's prefixed form, which only rd removes, and never a
      // path with a % in it, which cmd would expand into another folder.
      const rd = lines.indexOf(`nsExec::Exec '"$SYSDIR\\cmd.exe" /d /c rd /s /q "\\\\?\\UNC\\$R2"'`);
      expect(rd).toBeGreaterThan(0);
      expect(lines.slice(rd - 2, rd)).toEqual(['${if} $R3 == ""', 'StrCpy $R2 $R2 "" 2']);
      expect(lines).toContain('${andIf} $R3 != "%"');
    });

    it("say nothing has changed while that is so, and always say when the old version cannot start", () => {
      const boxes = (name) => macro(name).filter((line) => line.startsWith("MessageBox"));
      // Before the move a silent install (/S) may give up quietly.
      for (const box of boxes("moveOldResources")) expect(box).toContain("/SD IDCANCEL");
      expect(boxes("moveOldResources").filter((box) => box.includes("Nothing has been changed"))).toHaveLength(2);
      // Once the old version is missing its files, not even /S may hide that.
      for (const box of boxes("customUnInstallCheck")) expect(box).not.toContain("/SD");
    });
  });

  it("gives every platform Loxaic's icon, big enough for each to scale down from", () => {
    const config = configFor("beta");
    for (const platform of ["mac", "win", "linux"]) expect(config[platform].icon).toBe(ICON);
    const png = readFileSync(path.join(desktopDir, ICON));
    // A PNG's IHDR: width and height, big-endian, at bytes 16 and 20.
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1024, 1024]);
  });

  it("fails a Mac package that would not show Loxaic's icon, saying which way", async () => {
    const contentsDir = mkdtempSync(path.join(os.tmpdir(), "loxaic-packed-"));
    const resourcesDir = path.join(contentsDir, "Resources");
    const infoPlist = path.join(contentsDir, "Info.plist");
    const context = { appOutDir: "/unused", electronPlatformName: "darwin", arch: 3, packager: { getResourcesDir: () => resourcesDir } };
    const make = (rel) => {
      mkdirSync(path.dirname(path.join(resourcesDir, rel)), { recursive: true });
      writeFileSync(path.join(resourcesDir, rel), rel.endsWith("package.json") ? "{}" : "");
    };
    try {
      const { PAYLOAD_REQUIRED } = await import("../server-payload.mjs");
      for (const required of PAYLOAD_REQUIRED) make(`server/${required}`);
      for (const executable of postgresExecutables("darwin", "arm64")) make(`app/node_modules/${executable}`);
      await expect(checkPackagedApp(context)).rejects.toThrow(/has no Info\.plist/);
      writeFileSync(infoPlist, plist("x").replace(/<key>CFBundleIconFile<\/key>\s*<string>x<\/string>/, ""));
      await expect(checkPackagedApp(context)).rejects.toThrow(/names no CFBundleIconFile/);
      make("electron.icns");
      writeFileSync(infoPlist, plist("electron.icns"));
      await expect(checkPackagedApp(context)).rejects.toThrow(/Electron's own icon \(electron\.icns\)/);
      // Named, but never copied in.
      writeFileSync(infoPlist, plist("icon.icns"));
      await expect(checkPackagedApp(context)).rejects.toThrow(/names icon\.icns, but .* has no icon\.icns/);
      make("icon.icns");
      await expect(checkPackagedApp(context)).resolves.toBeUndefined();
      // macOS accepts the name without its extension.
      writeFileSync(infoPlist, plist("icon"));
      await expect(checkPackagedApp(context)).resolves.toBeUndefined();
    } finally {
      rmSync(contentsDir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "darwin")("reads a binary Info.plist the way macOS does", async () => {
    const { execFileSync } = await import("node:child_process");
    const contentsDir = mkdtempSync(path.join(os.tmpdir(), "loxaic-packed-"));
    const resourcesDir = path.join(contentsDir, "Resources");
    const make = (rel) => {
      mkdirSync(path.dirname(path.join(resourcesDir, rel)), { recursive: true });
      writeFileSync(path.join(resourcesDir, rel), rel.endsWith("package.json") ? "{}" : "");
    };
    try {
      const { PAYLOAD_REQUIRED } = await import("../server-payload.mjs");
      for (const required of PAYLOAD_REQUIRED) make(`server/${required}`);
      for (const executable of postgresExecutables("darwin", "arm64")) make(`app/node_modules/${executable}`);
      make("icon.icns");
      const infoPlist = path.join(contentsDir, "Info.plist");
      writeFileSync(infoPlist, plist("icon.icns"));
      execFileSync("plutil", ["-convert", "binary1", infoPlist]);
      expect(readFileSync(infoPlist).subarray(0, 6).toString()).toBe("bplist");
      const context = { appOutDir: "/unused", electronPlatformName: "darwin", arch: 3, packager: { getResourcesDir: () => resourcesDir } };
      await expect(checkPackagedApp(context)).resolves.toBeUndefined();
    } finally {
      rmSync(contentsDir, { recursive: true, force: true });
    }
  });

  it("checks no Info.plist on Linux or Windows, which have none", async () => {
    const outDir = mkdtempSync(path.join(os.tmpdir(), "loxaic-packed-"));
    const resourcesDir = path.join(outDir, "resources");
    const make = (rel) => {
      mkdirSync(path.dirname(path.join(resourcesDir, rel)), { recursive: true });
      writeFileSync(path.join(resourcesDir, rel), rel.endsWith("package.json") ? "{}" : "");
    };
    try {
      const { PAYLOAD_REQUIRED } = await import("../server-payload.mjs");
      for (const required of PAYLOAD_REQUIRED) make(`server/${required}`);
      // An arch this machine is not, so no packaged app is run.
      const [arch, archName] = OTHER_ARCH;
      for (const executable of [...postgresExecutables("linux", archName), ...postgresExecutables("win32", archName)]) make(`app/node_modules/${executable}`);
      const context = { appOutDir: outDir, arch, packager: { getResourcesDir: () => resourcesDir } };
      await expect(checkPackagedApp({ ...context, electronPlatformName: "linux" })).resolves.toBeUndefined();
      await expect(checkPackagedApp({ ...context, electronPlatformName: "win32" })).resolves.toBeUndefined();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("ships the icon for Linux windows to show", () => {
    const shipped = configFor("beta").extraResources.find((r) => r.to === "icon.png");
    expect(shipped?.from).toBe(ICON);
  });

  it("names embedded-postgres's binaries package the way its own loader imports it", () => {
    expect(postgresBinariesPackage("darwin", "arm64")).toBe("@embedded-postgres/darwin-arm64");
    expect(postgresBinariesPackage("linux", "x64")).toBe("@embedded-postgres/linux-x64");
    expect(postgresBinariesPackage("linux", "armv7l")).toBe("@embedded-postgres/linux-arm");
    expect(postgresBinariesPackage("win32", "x64")).toBe("@embedded-postgres/windows-x64");
  });

  it("requires the database's executables, both chips' for a universal mac app", () => {
    expect(postgresExecutables("win32", "x64")).toEqual(["pg_ctl.exe", "initdb.exe", "postgres.exe"].map((b) => `@embedded-postgres/windows-x64/native/bin/${b}`));
    expect(postgresExecutables("darwin", "universal")).toEqual(
      ["darwin-arm64", "darwin-x64"].flatMap((p) => ["pg_ctl", "initdb", "postgres"].map((b) => `@embedded-postgres/${p}/native/bin/${b}`)),
    );
  });

  it("names every extraResources source that is not on disk", () => {
    // electron-builder packages past a missing source with a log line and exit
    // 0; electron-builder.config.cjs throws on this list instead.
    const config = configFor(undefined);
    const root = mkdtempSync(path.join(os.tmpdir(), "loxaic-resources-"));
    // Sources climb out of the project (`../../LICENSE`, `../mobile/dist`), so
    // the project dir sits two levels down or they would land outside `root`.
    const dir = path.join(root, "apps/desktop");
    mkdirSync(dir, { recursive: true });
    try {
      expect(missingResources(config, dir)).toEqual(config.extraResources.map((r) => r.from));
      for (const { from } of config.extraResources) {
        const file = path.resolve(dir, from);
        // A source another one sits inside (resources/server) is a directory.
        if (config.extraResources.some((r) => r.from.startsWith(`${from}/`))) mkdirSync(file, { recursive: true });
        else {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, "");
        }
      }
      expect(missingResources(config, dir)).toEqual([]);
      rmSync(path.join(dir, "resources/electron-licenses/LICENSES.chromium.html"));
      expect(missingResources(config, dir)).toEqual(["resources/electron-licenses/LICENSES.chromium.html"]);
      for (const { from } of config.extraResources) {
        expect(path.resolve(dir, from).startsWith(root + path.sep), from).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
