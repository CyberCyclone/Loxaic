/**
 * The colour of the native window behind the app's screens: the applied
 * theme's `background` (global.css). It shows wherever no screen is drawn yet,
 * such as the space a closing keyboard gives back. app.json can hold only one
 * colour for both themes, so the app sets it once it knows which is applied.
 */
export function rootBackground(theme: string | undefined): '#f9fafc' | '#13161a' {
  return theme === 'light' ? '#f9fafc' : '#13161a';
}
