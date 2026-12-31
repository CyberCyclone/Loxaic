import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { rootBackground } from './rootBackground';

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../global.css'), 'utf8');

/** `--background` of one theme in global.css, as hex. */
function pageBackground(theme: 'light' | 'dark'): string {
  const triple = new RegExp(`@variant ${theme} \\{\\s*--background: (\\d+) (\\d+) (\\d+);`).exec(css);
  if (!triple) throw new Error(`global.css gives ${theme} no --background`);
  return '#' + triple.slice(1).map((n) => Number(n).toString(16).padStart(2, '0')).join('');
}

describe('rootBackground', () => {
  it.each(['light', 'dark'] as const)("is the page's own background in %s", (theme) => {
    expect(rootBackground(theme)).toBe(pageBackground(theme));
  });

  it('is dark until a theme is applied, as in app.json', () => {
    expect(rootBackground(undefined)).toBe('#13161a');
  });
});
