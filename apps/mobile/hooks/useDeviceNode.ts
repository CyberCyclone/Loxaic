import { useCallback, useEffect, useState } from 'react';
import { electronBridge, type DeviceNodeState } from '@/lib/endpoint';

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

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    bridge
      .getState()
      .then((s) => { if (live) setNode(s); })
      .catch(() => { if (live) setNode(null); });
    const off = bridge.onState(setNode);
    return () => {
      live = false;
      off();
    };
  }, [bridge]);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (!bridge) return;
      setNode(await bridge.setEnabled(enabled));
    },
    [bridge],
  );

  return { node, setEnabled };
}
