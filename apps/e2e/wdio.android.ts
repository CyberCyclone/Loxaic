/**
 * Android suite — UiAutomator2 against an emulator or a connected device.
 *
 * Runs a **release** build: release embeds the JS bundle, so the app under test
 * is self-contained and no Metro server has to stay alive beside the suite.
 *
 * Networking: `adb reverse` maps the server's port on the device back to this
 * machine, so the app reaches it at plain `localhost`. The emulator could use
 * its 10.0.2.2 host alias instead, but that is emulator-only — reversing the
 * port works identically on a physical device, so the suite has one story
 * rather than two. The APK must be built with EXPO_PUBLIC_API_URL pointing at
 * that same localhost URL (EXPO_PUBLIC_* values are inlined at bundle time, not
 * read at runtime); see apps/e2e/README.md.
 */
import { PORT, standup, stopRunOnFailure, teardown } from './scripts/standup.ts';
import {
  adbReverse,
  adbReverseRemove,
  androidApkPath,
  ensureAndroidEnv,
  requireAppiumDrivers,
  seedAndroidPhoto,
} from './scripts/native.ts';
import { IMAGE_FIXTURE } from './src/helpers/attachments.ts';
import { sharedConfig } from './wdio.shared.ts';

process.env.E2E_PLATFORM = 'android';
requireAppiumDrivers();
// Exported before the Appium service spawns, which inherits this environment;
// the UiAutomator2 driver refuses to start a session without it.
ensureAndroidEnv();

export const config: WebdriverIO.Config = {
  ...sharedConfig,
  // The shared specs, plus the ones about being a phone: locking, switching
  // away, a cold start.
  specs: ['./src/specs/*.spec.ts', './src/specs/native/*.spec.ts'],
  port: 4723,
  services: [['appium', { args: { address: '127.0.0.1', port: 4723 } }]],
  capabilities: [
    {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:app': androidApkPath(),
      'appium:appPackage': 'com.loxaic.app',
      // Reinstall the app every session even when its version code/bundle
      // version is unchanged. Appium otherwise keeps whatever is already on
      // the device, so a rebuilt app with the same version — every local
      // rebuild — silently never reaches the suite (found when a fixed
      // upload still "failed": the emulator was running the previous build).
      'appium:enforceAppInstall': true,
      // Cold start on an emulator is slow, and slow is not the same as broken.
      'appium:appWaitDuration': 60_000,
      'appium:newCommandTimeout': 300,
      // Asked about an element that has just gone, UiAutomator2 looks for it
      // again for this long (10 s unless told) before it says so. A bar
      // answered and dismissed cost one or two of those, and whatever came
      // after it on screen was over before the next look. WebdriverIO does
      // this suite's waiting, so the driver looks once.
      'appium:settings': { waitForSelectorTimeout: 0 },
      ...(process.env.E2E_ANDROID_AVD ? { 'appium:avd': process.env.E2E_ANDROID_AVD } : {}),
    },
  ],

  onPrepare: stopRunOnFailure(async () => {
    await standup();
    // After stand-up, so the port being forwarded is one that already answers.
    adbReverse(PORT);
    // The attachments spec picks the first photo out of the system picker, so
    // the media store has to have one.
    seedAndroidPhoto(IMAGE_FIXTURE);
  }),

  onComplete: async function onComplete() {
    adbReverseRemove(PORT);
    await teardown();
  },
};
