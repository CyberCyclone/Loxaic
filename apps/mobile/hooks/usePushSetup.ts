import { useEffect } from 'react';
import { Platform } from 'react-native';
import { currentServerKey } from '@/lib/endpoint';
import { installNotificationHandler, installTapListener, pushSupported, registerForPush, unregisterFromPush } from '@/lib/push';
import { installWebTapListener, registerForWebPush, takeWebTap, unregisterFromWebPush } from '@/lib/webPush';

/**
 * Push, wired once at launch.
 *
 * Three jobs, all of them things that must happen before anything else can:
 *
 * 1. **Take a tap.** A notification can start the app, and on a cold start there
 *    is no screen mounted yet to receive it. So the id is held
 *    (`lib/pushPayload.ts`) and opened when the shell can navigate — which is
 *    what this hook does, through the same slot the sidebar's New chat uses.
 * 2. **Register this install**, on sign-in and again whenever the server changes:
 *    a token belongs to the install, but the registration belongs to an account
 *    on a host.
 * 3. **Unregister on sign-out**, so a phone stops being woken for an account it
 *    is no longer signed in to.
 *
 * Nothing here listens to AppState: the connection monitor owns that
 * (apps/mobile/AGENTS.md).
 */
export function usePushSetup(token: string | null): void {
  useEffect(() => {
    if (!pushSupported()) return;
    // A notification the OS already delivered must not be shown twice: the shell
    // raises its own banner from the socket's notice.
    installNotificationHandler();
    installTapListener();
    return () => {
      // The listeners are process-wide, as is the native module's own registry;
      // removing them here would unregister the install for good, so they stay.
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    installWebTapListener();
    void registerForWebPush(currentServerKey());
    // A tab that was already open takes a tap straight away; one that was not
    // asks the worker for what it was waiting for.
    void takeWebTap();
  }, [token]);

  useEffect(() => {
    if (!token) {
      void unregisterFromPush(currentServerKey());
      void unregisterFromWebPush(currentServerKey());
      return;
    }
    if (pushSupported()) void registerForPush(currentServerKey());
  }, [token]);

}
