import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { HOST_LOCAL_MODELS, localModelsApi, type LocalModelsApi, type LocalModelsTarget } from '@loxaic/api-client';

/**
 * Which machine the Host Models screen is managing (#371): the host itself
 * (an admin's screen), or one of the signed-in person's devices, whose
 * requests the host forwards. Every component under the screen asks through
 * `useLocalModelsApi`, so the same screen serves both.
 */
const TargetContext = createContext<LocalModelsTarget>(HOST_LOCAL_MODELS);

export function LocalModelsTargetProvider({ target, children }: { target: LocalModelsTarget; children: ReactNode }) {
  return <TargetContext.Provider value={target}>{children}</TargetContext.Provider>;
}

export function useLocalModelsTarget(): LocalModelsTarget {
  return useContext(TargetContext);
}

/** A device's own screen: some host-only controls (third-party builds, extra
 * llama.cpp options, context stages) are not offered there — the device
 * refuses them from the host. */
export function useIsDeviceTarget(): boolean {
  return useLocalModelsTarget().kind === 'device';
}

export function useLocalModelsApi(): LocalModelsApi {
  const target = useLocalModelsTarget();
  const key = target.kind === 'device' ? target.id : '';
  // Keyed by the machine, not the object: a new object for the same device
  // must not make every callback built on the api change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => localModelsApi(target), [target.kind, key]);
}
