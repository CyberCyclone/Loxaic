import { useEffect, useState } from 'react';
import { Linking, Platform } from 'react-native';
import { PUSH_PERMISSION_COPY, serverCopy, type PushState } from '@/lib/pushCore';
import { getPushRegistration, lastPushChannels, pushSupported, registerForPush, subscribePush } from '@/lib/push';
import { getWebPushState, subscribeWebPush } from '@/lib/webPush';
import { useServerKey } from './useEndpoint';
import { useSession } from '@/lib/session';

/**
 * This device's push state, for the Notifications screen.
 *
 * The screen shows two different things and this hands them over separately,
 * because conflating them is how a screen comes to claim a success that will not
 * arrive:
 *
 * - **the OS** — was this device allowed to post notifications, and can the
 *   person fix it themselves;
 * - **the server** — is it willing to send at all. Both channels are off by
 *   default, so a device can be registered and hear nothing, and the screen says
 *   that plainly rather than showing "registered" for a device nobody is sending
 *   to. That answer comes from the registration itself
 *   (`lib/push.ts`'s `lastPushChannels`), not from a second request.
 *
 * Registration runs on sign-in (`app/_layout.tsx`) and again whenever the server
 * changes, not from this screen: a permission dialog that appears when somebody
 * goes looking for a setting is one they did not ask for.
 */
export interface PushRegistrationView {
  /** What the operating system was allowed to do. */
  device: PushState;
  permissionCopy: string;
  error?: string;
  canOpenSettings: boolean;
  openSettings: () => void;
  /** What the server will do, already worded; null while unknown. */
  serverCopy: string | null;
}

export function usePushRegistration(): PushRegistrationView {
  const { token } = useSession();
  const serverKey = useServerKey();
  const [device, setDevice] = useState<PushState>(getPushRegistration().state);
  const [error, setError] = useState<string | undefined>(getPushRegistration().error);
  const [web, setWeb] = useState<PushState>(getWebPushState());

  useEffect(
    () =>
      subscribePush(() => {
        const current = getPushRegistration();
        setDevice(current.state);
        setError(current.error);
      }),
    [],
  );
  useEffect(() => subscribeWebPush(() => { setWeb(getWebPushState()); }), []);

  useEffect(() => {
    if (!token) return;
    // Only native: on web the subscription *is* the registration, and
    // `lib/webPush.ts` makes it on its own.
    if (!pushSupported()) return;
    void registerForPush(serverKey);
  }, [token, serverKey]);

  // On web the OS row is the browser's own subscription.
  const isWeb = Platform.OS === 'web';
  const shown: PushState = isWeb ? web : device;

  return {
    device: shown,
    permissionCopy: PUSH_PERMISSION_COPY[shown],
    error: isWeb ? undefined : error,
    canOpenSettings: !isWeb && shown === 'denied',
    openSettings: () => { void Linking.openSettings().catch(() => undefined); },
    serverCopy: serverCopy(lastPushChannels()),
  };
}
