/**
 * The install's own id, as it arrives on the socket's query string.
 *
 * One per install, chosen by the app and stable across sign-ins, and the key
 * two things are stored under: the push token row (`notification_tokens.
 * device_id`) and the device's focus (`focus.ts`). The app sends the same
 * value on both, which is what lets "this device is looking at that thread"
 * suppress "do not buzz this device".
 *
 * Bounded and character-checked like any other query parameter: it is stored
 * in a column and echoed nowhere, but an unbounded value is an unbounded row.
 */
export const MAX_DEVICE_ID_QUERY_CHARS = 128;

export function deviceIdFromQuery(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DEVICE_ID_QUERY_CHARS) return null;
  // Only the characters a client would actually produce. Anything else is a
  // mistake, or a probe, and a device that cannot be named must not be
  // suppressed — it must simply not be suppressed.
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return null;
  return trimmed;
}
