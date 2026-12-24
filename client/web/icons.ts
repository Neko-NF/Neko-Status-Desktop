// 24 unit grid. These strokes are drawn for the small, one-colour controls.
const glyphs = {
  history: '<path d="M3 5v5h5M3.2 9a9 9 0 11.4 7M12 7v5l3.5 2"/>',
  tune: '<path d="M3 6h8m4 0h6M3 18h3m4 0h11M3 12h13m4 0h1"/><circle cx="13" cy="6" r="2"/><circle cx="8" cy="18" r="2"/><circle cx="18" cy="12" r="2"/>',
  hide: '<path d="M6 9l6 6 6-6"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  back: '<path d="M20 12H4m7-7-7 7 7 7"/>',
  close: '<path d="m6 6 12 12m0-12L6 18"/>',
  plus: '<path d="M4 12h16m-8-8v16"/>',
  power: '<path d="M8 3v5m8-5v5M5 8h14v2a7 7 0 01-14 0ZM12 17v4"/>',
  battery: '<rect x="2" y="6.5" width="17" height="11" rx="2.5"/><path d="M22 10v4M5 10v4m3-4v4"/>',
  pc: '<rect x="2.5" y="4" width="19" height="13" rx="2.5"/><path d="M12 17v3m-4 0h8"/>',
  title: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M7 6.5h.5M7 13h8m-8 3h5"/>',
  screen: '<path d="M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3m0 8v3q0 2-2 2h-3m-8 0H5q-2 0-2-2v-3"/><circle cx="12" cy="12" r="4"/>',
  shield: '<path d="M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM8.5 11.5 11 14l4.5-4.5"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 018 0v3m-4 5v1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  pause: '<path stroke-width="3.5" d="M8 5v14m8-14v14"/>',
  play: '<path d="M6 5q0-2 2-1l12 7q1.6 1 0 2L8 20q-2 1-2-1Z"/>',
  check: '<path d="m4 13 5 5L20 6"/>',
  confirm: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  warning: '<path d="M10.3 4a2 2 0 013.4 0l8.1 14a2 2 0 01-1.7 3H3.9a2 2 0 01-1.7-3ZM12 9v4m0 4h.01"/>',
  offline: '<path d="M3 3l18 18M2 9a15 15 0 014-2.5M11 5a16 16 0 0111 4M5.5 13a10 10 0 014.5-2m6 0a10 10 0 012.5 2M9 17q3-2.5 6 0m-3 3h.01"/>',
  exit: '<path d="M13 4H6q-2 0-2 2v12q0 2 2 2h7M11 12h10m-4-4 4 4-4 4"/>',
  send: '<path d="m3 10 17-7q2-1 1 1l-6 17-4-8ZM11 13 21 3"/>',
  privacy: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  link: '<path d="m9 8 2-2a5 5 0 018 8l-2 2M7 8l-2 2a5 5 0 008 8l2-2m-6-1 6-6"/>',
  retry: '<path d="M3 4v6h6M3 10a9 9 0 119 11 9 9 0 01-8-5"/>',
  devices: '<path d="M10 18H4a2 2 0 01-2-2V6q0-2 2-2h13a2 2 0 012 2v1M6 21h4"/><rect x="13" y="9" width="9" height="12" rx="1.6"/><path d="M17 18h1"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/>',
  moon: '<path d="M11 3a9 9 0 1010 10A8 8 0 0111 3Z"/>',
  system: '<circle cx="12" cy="12" r="9"/><path d="M12 3v18a9 9 0 000-18" fill="currentColor"/>',
  archive: '<rect x="2.5" y="4" width="19" height="5" rx="1.5"/><path d="M4 9v9q0 2 2 2h12q2 0 2-2V9m-10 4h4"/>',
  update: '<path d="M12 3v12m5-5-5 5-5-5M4 15v3q0 2 2 2h12q2 0 2-2v-3"/>',
  graph: '<path d="M3 18h18M3 13l4-5 5 6 5-10 4 5"/>',
  note: '<path d="M5 21V5q0-2 2-2h10q2 0 2 2v16l-3.5-2-3.5 2-3.5-2ZM9 8h6m-6 4h4"/>',
} as const;

export type Icon = keyof typeof glyphs;
export function icon(name: Icon, dim = 20): string {
  return `<svg aria-hidden="true" focusable="false" width="${dim}" height="${dim}" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">${glyphs[name]}</svg>`;
}
