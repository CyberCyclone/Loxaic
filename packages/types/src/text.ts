/**
 * Characters a string another person will read may not hold: control
 * characters (C0, DEL, C1), the bidi controls that reverse or isolate text,
 * zero-width spaces and word joiners that hide it, the BOM, and the line and
 * paragraph separators. Not U+200C or U+200D (zero-width non-joiner and
 * joiner): scripts and emoji sequences need them, and they hide nothing a
 * plain space could not.
 *
 * One rule for every stored string others see — an account's display name, a
 * conversation's title — so a title cannot be made to look like something it
 * is not while a name can, or the other way round. Checked the same way on
 * every client, so a dialog can refuse a name before asking.
 */
export const INVISIBLE_CHARS = /[\p{Cc}\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u2028\u2029]/u;
