import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createWebPushKeys,
  getNotificationTransports,
  updateNotificationTransports,
  type NotificationTransportSettings,
} from '@loxaic/api-client';
import { useToastHelper } from './useToastHelper';
import { describeNotificationError } from '@/lib/notificationTransports';

/**
 * Admin-only: which transports this deployment may send notifications through.
 *
 * `token` gates the fetch, as in `useBrowserSettings`, since these routes refuse
 * anyone but an admin. Every write is followed by the server's own answer rather
 * than an optimistic one: an env-pinned field refuses to be written, and a switch
 * that moved on screen and snapped back is worse than one that waits.
 */
export function useNotificationTransports(token: string | null) {
  const [settings, setSettings] = useState<NotificationTransportSettings | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const { showToast } = useToastHelper();
  // A load that started before a write must not put the old state back.
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!token) return;
    const mine = generation.current;
    try {
      const next = await getNotificationTransports();
      if (mine === generation.current) {
        setSettings(next);
        setUnavailable(false);
      }
    } catch {
      // Could not ask. "Could not ask" is not "off": the screen keeps what it
      // had, and says so when it has nothing.
      if (mine === generation.current) setUnavailable(true);
    }
  }, [token]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const update = useCallback(
    async (patch: Parameters<typeof updateNotificationTransports>[0]) => {
      if (!token) return;
      const mine = ++generation.current;
      setBusy(true);
      try {
        setSettings(await updateNotificationTransports(patch));
      } catch (err) {
        if (mine === generation.current) showToast(describeNotificationError(err), 5000);
      } finally {
        if (mine === generation.current) setBusy(false);
      }
    },
    [token, showToast],
  );

  const generateKeys = useCallback(
    async (regenerate: boolean) => {
      if (!token) return;
      const mine = ++generation.current;
      setBusy(true);
      try {
        await createWebPushKeys(regenerate);
        const next = await getNotificationTransports();
        if (mine === generation.current) setSettings(next);
      } catch (err) {
        if (mine === generation.current) showToast(describeNotificationError(err), 5000);
      } finally {
        if (mine === generation.current) setBusy(false);
      }
    },
    [token, showToast],
  );

  return { settings, unavailable, busy, refresh, update, generateKeys };
}
