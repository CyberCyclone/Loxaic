import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  forgetDevice,
  getAdminDevices,
  getDesktops,
  getDevices,
  setDesktopRunModels,
  setDeviceShared,
  updateAdminDevice,
  type DesktopView,
  type DeviceView,
} from '@loxaic/api-client';
import { describeRequestError, useServerReachable } from '@/lib/connection';
import { desktopsFrom } from '@/lib/devices';
import { createReadGate } from '@/lib/readGate';
import { pollsIn } from '@/lib/sandboxAllocation';
import { useToastHelper } from './useToastHelper';

/** Often enough that a device connecting or leaving shows up soon. */
const POLL_MS = 5000;

/**
 * The signed-in person's devices (#371), their desktops signed in here now
 * (whose "Run models" they can switch from here), and every device for an
 * admin, polled while the screen is open and in front. A write invalidates any poll
 * already on its way (`readGate`), so an older list cannot undo a switch.
 */
export function useDevices(token: string | null, isAdmin: boolean) {
  const reachable = useServerReachable();
  const [mine, setMine] = useState<DeviceView[] | null>(null);
  const [all, setAll] = useState<DeviceView[] | null>(null);
  // Null until known: a server too old to list desktops, or a failed ask,
  // shows no section rather than claiming there are none.
  const [desktops, setDesktops] = useState<DesktopView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [adminLoadError, setAdminLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const gate = useRef(createReadGate()).current;
  const { showToast } = useToastHelper();

  // Another account's desktops are not this one's to switch: cleared when the
  // token changes, and a read still on its way for the old one is dropped.
  const tokenRef = useRef(token);
  useEffect(() => {
    tokenRef.current = token;
    setDesktops(null);
  }, [token]);

  const [foreground, setForeground] = useState(() => pollsIn(AppState.currentState));
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => { setForeground(pollsIn(state)); });
    return () => { sub.remove(); };
  }, []);

  const refresh = useCallback(async () => {
    if (!token) {
      setLoading(false);
      return;
    }
    const read = gate.beginRead();
    try {
      // Apart, so an admin whose everyone-list fails still sees their own.
      const [own, everyone, signedIn] = await Promise.allSettled([
        getDevices(),
        isAdmin ? getAdminDevices() : Promise.resolve(null),
        getDesktops(),
      ]);
      if (!gate.landed(read) || tokenRef.current !== token) return;
      setDesktops(desktopsFrom(signedIn));
      if (own.status === 'fulfilled') {
        setMine(own.value);
        setLoadError(null);
      } else {
        setLoadError(describeRequestError(own.reason, "Couldn't load your devices."));
      }
      if (everyone.status === 'fulfilled') {
        setAll(everyone.value);
        setAdminLoadError(null);
      } else {
        setAdminLoadError(describeRequestError(everyone.reason, "Couldn't load everyone's devices."));
      }
    } finally {
      gate.endRead();
      setLoading(false);
    }
  }, [token, isAdmin, gate]);

  useEffect(() => {
    if (!reachable) {
      // Could not ask, which is not "none": say so rather than spin.
      setLoading(false);
      return;
    }
    if (!foreground) return;
    void refresh();
    const timer = setInterval(() => {
      if (!gate.busy()) void refresh();
    }, POLL_MS);
    return () => { clearInterval(timer); };
  }, [reachable, foreground, refresh, gate]);

  const act = useCallback(
    async (id: string, what: string, fn: () => Promise<unknown>) => {
      setBusy(id);
      gate.write();
      try {
        await fn();
        gate.write();
      } catch (err) {
        showToast(describeRequestError(err, `Couldn't ${what}.`), 4000);
      } finally {
        setBusy(null);
        await refresh();
      }
    },
    [gate, refresh, showToast],
  );

  const share = useCallback(
    (id: string, shared: boolean) => act(id, shared ? 'share that device' : 'stop sharing that device', () => setDeviceShared(id, shared)),
    [act],
  );
  const forget = useCallback((id: string) => act(id, 'forget that device', () => forgetDevice(id)), [act]);
  const setRunModels = useCallback(
    (id: string, runModels: boolean) =>
      act(id, runModels ? 'start running models on that desktop' : 'stop running models on that desktop', () =>
        setDesktopRunModels(id, runModels),
      ),
    [act],
  );
  const adminSet = useCallback(
    (id: string, patch: { adminDisabled?: boolean; shared?: false }) => act(id, 'change that device', () => updateAdminDevice(id, patch)),
    [act],
  );

  return { mine, all, desktops, loading, loadError, adminLoadError, busy, refresh, share, forget, adminSet, setRunModels };
}
