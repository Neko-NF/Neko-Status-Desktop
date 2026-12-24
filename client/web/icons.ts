// 24 unit grid. These strokes are drawn for the small, one-colour controls.
import glyphs from '../assets/symbols.json';

export type Icon = keyof typeof glyphs;
export function icon(name: Icon, dim = 20): string {
  return `<svg aria-hidden="true" focusable="false" width="${dim}" height="${dim}" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">${glyphs[name]}</svg>`;
}
