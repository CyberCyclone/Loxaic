import { useCallback, useEffect, useState } from 'react';
import { electronBridge, type DeviceNodeState } from '@/lib/endpoint';
import { useToastHelper } from './useToastHelper';

/**
 * This desktop as a device node (#371): whether it runs models for its host,
 * and how that is going, from the main process. Null off the desktop, or on a
 * desktop build from before devices ran models; undefined until the first
 * answer.
 */
export function useDeviceNode(): {
  node: DeviceNodeState | null | undefined;
  setEnabled: (enabled: boolean) => Promise<void>;
} {
  const bridge = electronBridge()?.node ?? null;
  const [node, setNode] = useState<DeviceNodeState | null | undefined>(bridge ? undefined : null);
  const { showToast } = useToastHelper();

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    // A push is newer than the first answer: once one has arrived, a slow
    // getState must not put an older state back.
    let pushed = false;
    bridge
      .getState()
      .then((s) => { if (live && !pushed) setNode(s); })
      .catch(() => { if (live && !pushed) setNode(null); });
    const off = bridge.onState((s) => {
      pushed = true;
      setNode(s);
    });
    return () => {
      live = false;
      off();
    };
  }, [bridge]);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (!bridge) return;
      try {
        setNode(await bridge.setEnabled(enabled));
      } catch {
        // The switch snaps back to what is true; say why rather than nothing.
        showToast(enabled ? 'Couldn’t start running models on this device.' : 'Couldn’t stop running models on this device.', 4000);
        setNode(await bridge.getState().catch(() => null));
      }
    },
    [bridge, showToast],
  );

  return { node, setEnabled };
}
