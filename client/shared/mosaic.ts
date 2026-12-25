import { Fault } from './validate';

export const WIDTH = 16, HEIGHT = 10, ROW_BYTES = (WIDTH * 3 + 1) * HEIGHT;

// Write unfiltered, quantized RGB scanlines. The browser uses this exact
// transform on the synthetic scene. Only the host can encode a report image.
export function mosaicRows({ width, height, pixels }: { width: number; height: number; pixels: Uint8Array }, data: Uint8Array) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < WIDTH || height < HEIGHT ||
      width > 512 || height > 512 || pixels.length !== width * height * 4) throw new Fault('unavailable');
  if (data.length !== ROW_BYTES) throw new Fault('unavailable');
  const level = (sum: number, count: number) => Math.floor(sum / count / 32) * 32 + 16;
  for (let row = 0; row < HEIGHT; ++row) {
    let offset = row * (WIDTH * 3 + 1);
    data[offset++] = 0; // No PNG scanline filter.
    for (let col = 0; col < WIDTH; ++col) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = Math.floor(row * height / HEIGHT); y < Math.floor((row + 1) * height / HEIGHT); ++y) {
        for (let x = Math.floor(col * width / WIDTH); x < Math.floor((col + 1) * width / WIDTH); ++x) {
          const i = (y * width + x) * 4;
          if (pixels[i + 3]! < 128) throw new Fault('unavailable');
          b += pixels[i]!; g += pixels[i + 1]!; r += pixels[i + 2]!; n++;
        }
      }
      data[offset++] = level(r, n); data[offset++] = level(g, n); data[offset++] = level(b, n);
    }
  }
}
