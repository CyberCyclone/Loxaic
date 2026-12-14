/**
 * How long to wait after a sheet or modal starts closing before presenting
 * another: long enough for its exit animation (200ms) to finish. iOS will not
 * present a second overlay while the first is still being dismissed, so one
 * overlay opened from another waits this long (apps/mobile/components/AGENTS.md:
 * never stack modals).
 */
export const SHEET_EXIT_MS = 300;

/**
 * A link from inside a sheet to another overlay (Settings): the sheet closes
 * now, and the other opens once it has gone, rather than over it.
 */
export function closeThenOpen<A extends unknown[]>(
  close: () => void,
  open: (...args: A) => void,
  delayMs: number = SHEET_EXIT_MS,
): (...args: A) => void {
  return (...args) => {
    close();
    setTimeout(() => { open(...args); }, delayMs);
  };
}
