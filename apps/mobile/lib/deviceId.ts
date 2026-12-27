import { deviceStorageKey } from './pushCore';
import { getItem, setItem } from './storage';

/**
 * This install's stable id — the one value three things agree on.
 *
 * A push token is stored against it, and so is the device's notification focus,
 * so a socket that says what it is looking at is only believed when it names
 * itself with the same id. Chosen once and kept: an id that changed on every
 * launch would make the device permanently unsuppressible and leave a dead token
 * row behind on every start.
 *
 * Its own module rather than a part of `lib/push.ts`, because a socket needs it
 * on every platform and `push.ts` is the one file allowed to import
 * `expo-notifications`. Electron and web need an id for focus even though
 * neither registers a native token.
 *
 * Keyed by the server it registers with (`deviceStorageKey`), so one install can
 * belong to two hosts without their registrations overwriting each other.
 */
export function deviceIdentifier(serverKey: string | null): string | null {
  const key = deviceStorageKey(serverKey);
  const existing = getItem(key);
  if (existing) return existing;
  // Not `uuid`: a random, unguessable id that needs no dependency and says
  // nothing about the device beyond being unique to this install.
  const generated = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  setItem(key, generated);
  return generated;
}
