import { icon, type Icon } from './icons';

export function el<T extends HTMLElement = HTMLElement>(id: string) {
  const node = document.getElementById(id);
  if (!node) throw new Error('Missing UI control ' + id);
  return node as T;
}
export function text(id: string, value: string) {
  const target = el(id);
  if (target.textContent !== value) target.textContent = value;
}
export const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export function button(id: string, label: string, style = 'plain', glyph?: Icon, dim = 18) {
  return `<button type="button" id="${id}" class="${style}" data-action="${id}">${glyph ? icon(glyph,dim) : ''}<span>${label}</span></button>`;
}
export function tool(id: string, label: string, glyph: Icon) {
  return `<button type="button" class="tool" id="${id}" data-action="${id}" aria-label="${label}" title="${label}">${icon(glyph,21)}</button>`;
}
export function setButton(id: string, label: string, glyph?: Icon) {
  const target = el<HTMLButtonElement>(id);
  if (target.dataset.label === label && target.dataset.glyph === (glyph ?? '')) return;
  target.dataset.label = label;
  target.dataset.glyph = glyph ?? '';
  target.innerHTML = (glyph ? icon(glyph, 17) : '') + `<span>${escape(label)}</span>`;
}
export function callout(id: string, title: string, description: string, style = 'check', checked = false, disabled = false) {
  return `<label class="option ${style}" for="${id}"><input id="${id}" type="checkbox" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
    <span class="indicator">${icon('check',14)}</span><span><b>${title}</b>${description ? `<small>${description}</small>` : ''}</span></label>`;
}
export function options<T extends string | number>(items: T[], chosen: T, label: (item: T) => string) {
  return items.map(x => `<option value="${x}" ${chosen === x ? 'selected' : ''}>${label(x)}</option>`).join('');
}
export function show(id: string, visible: boolean) { el(id).hidden = !visible; }
export function checked(id: string) { return el<HTMLInputElement>(id).checked; }
export function value(id: string) { return el<HTMLInputElement>(id).value; }
export function disabled(id: string, off: boolean) { el<HTMLButtonElement>(id).disabled = off; }
