import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

vi.mock('uniwind', () => ({ useUniwind: () => ({ theme: 'light' }) }));

const { SVG_COLORS } = await import('./designTokens');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { expo } = JSON.parse(readFileSync(path.join(ROOT, 'app.json'), 'utf8')) as {
  expo: {
    icon: string;
    web: { favicon: string };
    android: { adaptiveIcon: { foregroundImage: string; backgroundColor: string } };
    plugins: (string | [string, Record<string, unknown>])[];
  };
};

function pluginOptions(name: string): Record<string, unknown> {
  const entry = expo.plugins.find((p) => Array.isArray(p) && p[0] === name);
  if (!Array.isArray(entry)) throw new Error(`app.json gives ${name} no options`);
  return entry[1];
}

/** Reads an 8-bit RGB or RGBA PNG: `at(x, y)` is a pixel, in fractions of its size. */
function pixels(file: string) {
  const png = readFileSync(path.join(ROOT, file));
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const colourType = png[25];
  expect({ bitDepth: png[24], truecolour: [2, 6].includes(colourType) }).toEqual({ bitDepth: 8, truecolour: true });
  const idat: Buffer[] = [];
  for (let pos = 8; pos < png.length; ) {
    const length = png.readUInt32BE(pos);
    if (png.toString('latin1', pos + 4, pos + 8) === 'IDAT') idat.push(png.subarray(pos + 8, pos + 8 + length));
    pos += 12 + length;
  }
  const data = inflateSync(Buffer.concat(idat));
  const bpp = colourType === 6 ? 4 : 3;
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  // Undo each row's filter (PNG spec, section 9).
  for (let y = 0; y < height; y++) {
    const filter = data[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? out[y * stride + i - bpp] : 0;
      const up = y > 0 ? out[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= bpp ? out[(y - 1) * stride + i - bpp] : 0;
      const p = left + up - upLeft;
      const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
      const paeth = a <= b && a <= c ? left : b <= c ? up : upLeft;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter];
      out[y * stride + i] = (data[y * (stride + 1) + 1 + i] + predicted) & 0xff;
    }
  }
  return {
    at(x: number, y: number) {
      const i = Math.floor(y * height) * stride + Math.floor(x * width) * bpp;
      return { colour: '#' + out.subarray(i, i + 3).toString('hex'), alpha: bpp === 4 ? out[i + 3] : 255 };
    },
  };
}

const corner = (file: string) => pixels(file).at(0, 0);
/** A point inside the mark's thick lower bar, at every size the mark is drawn. */
const mark = (file: string) => pixels(file).at(0.48, 0.62);

interface Splash {
  image: string;
  backgroundColor: string;
}

const white = '#ffffff';
const green = SVG_COLORS.light.primary;
const solid = (colour: string) => ({ colour, alpha: 255 });

// The icon is the leaf green mark on white. Android draws its background from
// app.json rather than from an image, so it can drift from the others, and a
// white mark left on it would not show at all.
describe('the app icon', () => {
  it('is a green mark on white on iOS and in the favicon', () => {
    for (const file of [expo.icon, expo.web.favicon]) {
      expect(corner(file)).toEqual(solid(white));
      expect(mark(file)).toEqual(solid(green));
    }
  });

  it("is the same in Android's adaptive icon", () => {
    const { foregroundImage, backgroundColor } = expo.android.adaptiveIcon;
    expect(backgroundColor).toBe(white);
    expect(corner(foregroundImage).alpha).toBe(0);
    expect(mark(foregroundImage)).toEqual(solid(green));
  });
});

// The system picks one by its own setting, before any of the app's code runs.
describe('the splash screen', () => {
  const options = pluginOptions('expo-splash-screen') as unknown as Splash & { dark: Splash };

  it.each([
    ['green on white in light', options, white, green],
    ['lime on the dark background in dark', options.dark, '#13161a', SVG_COLORS.dark.primary],
  ])('is the mark, transparent around it, %s', (_name, { image, backgroundColor }, background, ink) => {
    expect(backgroundColor).toBe(background);
    expect(corner(image).alpha).toBe(0);
    expect(mark(image)).toEqual(solid(ink));
  });
});

// Android draws only a notification icon's alpha, tinted with `color`: an
// opaque image is a plain square in the status bar.
describe("Android's notification icon", () => {
  it('is the mark on a transparent background, tinted green', () => {
    const { icon, color } = pluginOptions('expo-notifications');
    expect(corner(icon as string).alpha).toBe(0);
    expect(mark(icon as string).alpha).toBe(255);
    expect(color).toBe(green);
  });
});
