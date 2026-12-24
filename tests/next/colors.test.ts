import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

const css = readFileSync('client/web/style.css','utf8').split('/* End theme */')[0]!;
const palettes = [...css.matchAll(/:root[^{]*\{([^}]*)}/g)].map(([,body]) =>
  new Map([...body!.matchAll(/--([\w-]+): #([a-f0-9]{6});/g)].map(m => [m[1]!,m[2]!])));
function luminance(hex: string) {
  const channels = [0,2,4].map(i => {
    const c = parseInt(hex.slice(i,i+2),16) / 255;
    return c <= 0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4;
  });
  return .2126*channels[0]! + .7152*channels[1]! + .0722*channels[2]!;
}

test('both appearances meet the text, controls and chart contrast floors', () => {
  assert.equal(palettes.length,2);
  for (const palette of palettes) {
    function check(ink: string, bg: string, min: number) {
      assert.ok(palette.has(ink) && palette.has(bg));
      const a = luminance(palette.get(ink)!), b = luminance(palette.get(bg)!);
      const ratio = (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      assert.ok(ratio >= min, `${ink} on ${bg} ${ratio.toFixed(2)} < ${min}`);
    }
    for (const ink of ['ink','soft','quiet','accent','danger']) {
      for (const bg of ['paper','wash','field']) check(ink,bg,4.5);
    }
    for (const bg of ['paper','wash','field','tint']) {
      for (const color of ['field-edge','focus']) check(color,bg,3);
    }
    for (const bg of ['action','press','danger']) check('on',bg,4.5);
    check('alert','advice',4.5);
    check('alert','paper',4.5);
    check('ink','sky',4.5);
    check('chart','paper',3);
    check('chart-b','paper',3);
    check('ink','tint',4.5);
    check('accent','tint',4.5);
  }
});
