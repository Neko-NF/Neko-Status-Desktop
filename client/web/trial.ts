import layers from '../assets/trial.json';
import type { Example } from '../shared/model';
import { HEIGHT, mosaicRows, ROW_BYTES, WIDTH } from '../shared/mosaic';

// Rectangles are shared with the native renderer. Each window starts
// with its shadow, then its opaque body. Only the body is interactive.
const windows = {
  untitled:layers.slice(3,18),
  notes:layers.slice(18,25),
  regular:layers.slice(25,37),
};
type WindowId = keyof typeof windows;
const backToFront: WindowId[] = ['untitled','notes','regular'];

function tiles(rects: number[][]): string {
  return rects.map(([x,y,w,h,r,g,b]) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgb(${r},${g},${b})"/>`).join('');
}

function ring(id: WindowId): string {
  const [x,y,w,h] = windows[id][1] as [number,number,number,number,...number[]];
  const path = `M${x - 1} ${y - 1}h${w + 2}v${h + 2}h-${w + 2}Z`;
  return `<g fill="none" pointer-events="none" stroke-linejoin="round">
    <path d="${path}" stroke="#16305a" stroke-width="3" vector-effect="non-scaling-stroke"/>
    <path d="${path}" stroke="#fff" stroke-width="1.5" vector-effect="non-scaling-stroke"/></g>`;
}

function cells(rects: number[][]): string {
  const pixels = new Uint8Array(160 * 100 * 4);
  for (const layer of rects) {
    const [x,y,w,h,r,g,b] = layer as [number,number,number,number,number,number,number];
    const pixel = [b,g,r,255];
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) pixels.set(pixel, (row * 160 + col) * 4);
    }
  }
  const rows = new Uint8Array(ROW_BYTES);
  mosaicRows({width:160,height:100,pixels}, rows);
  const dots = Array.from({length: WIDTH * HEIGHT}, (_, i) => {
    const x = i % WIDTH, y = Math.floor(i / WIDTH), at = i * 3 + y + 1;
    return [x,y,1,1,rows[at]!,rows[at+1]!,rows[at+2]!];
  });
  return tiles(dots);
}

export function deskImage(kind: Example, mosaic = false) {
  const active = kind === 'private' ? 'notes' : kind;
  const order: WindowId[] = active === 'unavailable' ? backToFront : [...backToFront.filter(id => id !== active), active];
  const sky = layers.slice(0,3), dock = layers.slice(37);
  if (mosaic) {
    const rects = [...sky,...order.flatMap(id => windows[id]),...dock];
    return `<svg class="mosaic" viewBox="0 0 16 10" shape-rendering="crispEdges" aria-hidden="true">${cells(rects)}</svg>`;
  }
  const scene = order.map(id => {
    const [shadow,...body] = windows[id];
    return `<g pointer-events="none">${tiles([shadow!])}</g><g data-window="${id}">${tiles(body)}</g>`;
  }).join('');
  return `<svg class="fake-screen" viewBox="0 0 160 100" shape-rendering="crispEdges" aria-hidden="true">${tiles(sky)}${scene}${tiles(dock)}${active === 'unavailable' ? '' : ring(active)}</svg>`;
}
