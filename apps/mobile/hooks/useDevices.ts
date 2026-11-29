import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  forgetDevice,
  getAdminDevices,
  getDevices,
  setDeviceShared,
  updateAdminDevice,
  type DeviceView,
} from '@loxaic/api-client';
import { describeRequestError, useServerReachable } from '@/lib/connection';
import { createReadGate } from '@/lib/readGate';
import { pollsIn } from '@/lib/sandboxAllocation';
import { useToastHelper } from './useToastHelper';

/** Often enough that a device connecting or leaving shows up soon. */
const POLL_MS = 5000;

/**
 * The signed-in person's devices (#371), and every device for an admin,
 * polled while the screen is open and in front. A write invalidates any poll
 * already on its way (`readGate`), so an older list cannot undo a switch.
 */
export function useDevices(token: string | null, isAdmin: boolean) {
  const reachable = useServerReachable();
  const [mine, setMine] = useState<DeviceView[] | null>(null);
  const [all, setAll] = useState<DeviceView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const gate = useRef(createReadGate()).current;
  const { showToast } = useToastHelper();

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
      const [own, everyone] = await Promise.all([getDevices(), isAdmin ? getAdminDevices() : Promise.resolve(null)]);
      if (!gate.landed(read)) return;
      setMine(own);
      setAll(everyone);
      setLoadError(null);
    } catch (err) {
      if (!gate.landed(read)) return;
      setLoadError(describeRequestError(err, "Couldn't load your devices."));
    } finally {
      gate.endRead();
      setLoading(false);
    }
  }, [token, isAdmin, gate]);

  useEffect(() => {
    if (!reachable || !foreground) return;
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
  const adminSet = useCallback(
    (id: string, patch: { adminDisabled?: boolean; shared?: false }) => act(id, 'change that device', () => updateAdminDevice(id, patch)),
    [act],
  );

  return { mine, all, loading, loadError, busy, refresh, share, forget, adminSet };
}
