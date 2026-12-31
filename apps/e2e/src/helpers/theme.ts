/** The system's light or dark setting, and which of the two the app is showing. */
import { inflateSync } from 'node:zlib';
import { browser } from '@wdio/globals';
import { platform } from './selectors.ts';

export type Tone = 'light' | 'dark';

/** Sets the system's own appearance: the phone's setting, or what the browser
 * reports as the system's. */
export async function setSystemTheme(tone: Tone): Promise<void> {
  switch (platform()) {
    case 'ios':
      await browser.execute('mobile: setAppearance', { style: tone });
      return;
    case 'android':
      await browser.execute('mobile: setUiMode', { mode: 'night', value: tone === 'dark' ? 'yes' : 'no' });
      return;
    default:
      await browser.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: tone }],
      });
  }
}

/** The tone of the app's page background on a phone, read from a screenshot at
 * the left edge, half way down, where no screen draws anything else. */
export async function screenTone(): Promise<Tone> {
  const png = Buffer.from(await browser.takeScreenshot(), 'base64');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : 3;
  if (png[24] !== 8 || ![2, 6].includes(png[25])) throw new Error('the screenshot is not an 8-bit RGB(A) PNG');
  const idat: Buffer[] = [];
  for (let pos = 8; pos < png.length; ) {
    const length = png.readUInt32BE(pos);
    if (png.toString('latin1', pos + 4, pos + 8) === 'IDAT') idat.push(png.subarray(pos + 8, pos + 8 + length));
    pos += 12 + length;
  }
  const data = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const target = Math.floor(height / 2);
  let above: Uint8Array = new Uint8Array(stride);
  // Undo each row's filter (PNG spec, section 9) down to the row wanted.
  for (let y = 0; y <= target; y++) {
    const row = new Uint8Array(stride);
    const start = y * (stride + 1);
    for (let i = 0; i < stride; i++) {
      const left = row[i - channels] ?? 0;
      const up = above[i] ?? 0;
      const upLeft = above[i - channels] ?? 0;
      const p = left + up - upLeft;
      const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
      const paeth = a <= b && a <= c ? left : b <= c ? up : upLeft;
      const predicted = [0, left, up, (left + up) >> 1, paeth][data[start] ?? 0] ?? 0;
      row[i] = ((data[start + 1 + i] ?? 0) + predicted) & 0xff;
    }
    above = row;
  }
  const at = 4 * channels;
  const brightness = ((above[at] ?? 0) + (above[at + 1] ?? 0) + (above[at + 2] ?? 0)) / 3;
  return brightness > 128 ? 'light' : 'dark';
}
