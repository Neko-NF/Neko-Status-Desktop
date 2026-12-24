import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import layers from '../../client/assets/trial.json';
import { example, protect } from '../../client/host/privacy';
import type { Snapshot } from '../../client/shared/model';
import { draft, simulator, trialResult, paintExample, resetExample } from '../../client/web/consent';
import daily from './daily.json';

const state = daily as Snapshot;
const checksum = (bytes: Uint8Array) => bytes.reduce((h, n) => Math.imul(h ^ n, 16777619) >>> 0, 2166136261);

// Production emits exactly one unfiltered RGB data chunk. Compare the
// decoded pixels so compressor and platform versions can differ.
function cells(image: Buffer) {
  assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let offset = 8;
  function chunk(name: string) {
    const next = offset + 8 + image.readUInt32BE(offset);
    assert.equal(image.toString('ascii', offset + 4, offset + 8), name);
    assert.equal(image.readUInt32BE(next), crc32(image.subarray(offset + 4, next)));
    const body = image.subarray(offset + 8, next);
    offset = next + 4;
    return body;
  }
  assert.deepEqual([...chunk('IHDR')], [0,0,0,16, 0,0,0,10, 8,2,0,0,0]);
  const rows = inflateSync(chunk('IDAT'));
  assert.equal(rows.length, 490);
  assert.equal(chunk('IEND').length, 0);
  assert.equal(image.length, offset);
  for (let i = 0; i < rows.length; i += 49) assert.equal(rows[i], 0);
  return rows.filter((_, index) => index % 49 !== 0);
}

for (const [kind, order, raw, protectedHash] of [
  ['regular',[0,1,2],0x6be3d3dc,0x89fb8f65],
  ['notes',[0,2,1],0x1649e44f,0x31ef48e5],
  ['untitled',[1,2,0],0xbbc86cdb,0x30b9e265],
] as const) {
  test(`${kind} uses the exact synthetic desktop and all 160 production-protected cells`, () => {
    const d = draft(state, true);
    d.scope = {screen:true, title:true, excluded:[]};
    d.example = kind;
    const markup = simulator(d, false, false, state);
    assert.doesNotMatch(markup, /class="mosaic"|<img|data:image/); // pending until the host decision
    assert.match(markup, /class="fake-screen" viewBox="0 0 160 100"/);
    const pattern = /<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" fill="rgb\((\d+),(\d+),(\d+)\)"\/>/g;
    const rects = (svg: string) => [...svg.matchAll(pattern)].map(match => match.slice(1).map(Number));
    const rendered = rects(markup);
    const normal = layers.slice(0,3);
    const windows = [layers.slice(3,18),layers.slice(18,25),layers.slice(25,37)];
    assert.deepEqual(rendered,[...normal,...order.flatMap(i=>windows[i]!),...layers.slice(37)]);
    assert.equal(rendered.length,layers.length);
    assert.equal((markup.match(/data-window=/g) ?? []).length,3);
    assert.match(markup,/vector-effect="non-scaling-stroke"/);
    const pixels = Buffer.alloc(160 * 100 * 4);
    for (const layer of rendered) {
      const [x,y,w,h,r,g,b] = layer as [number,number,number,number,number,number,number];
      assert.ok(layer.every(n => n >= 0 && n <= 255) && w && h && x + w <= 160 && y + h <= 100);
      for (let row = y; row < y + h; row++) {
        for (let col = x; col < x + w; col++) pixels.set([b,g,r,255], (row * 160 + col) * 4);
      }
    }
    assert.equal(checksum(pixels), raw);
    const output = trialResult(d, example(d.scope, d.example));
    assert.ok(output.included);
    assert.match(output.note, /16 × 10 色块仍可能透露/);
    assert.match(output.picture, /class="mosaic" viewBox="0 0 16 10"/);
    assert.doesNotMatch(output.picture + markup, /<style|style=|href=|src=/);
    const actual = Buffer.from(rects(output.picture).flatMap((cell, index) => {
      assert.deepEqual(cell.slice(0,4), [index % 16, Math.floor(index / 16), 1, 1]);
      return cell.slice(4);
    }));
    assert.equal(actual.length, 480);
    assert.deepEqual(actual, cells(protect({width:160,height:100,pixels})));
    assert.equal(checksum(actual), protectedHash);
  });
}

test('fake titles appear only for a visible, authorized foreground with a title', () => {
  const d = draft(state, true);
  d.scope = {title:true,screen:true,excluded:['Other.exe']};
  d.example = 'notes';
  const result = () => trialResult(d, example(d.scope, d.example));
  assert.match(result().note,/周末清单/);
  d.scope.excluded.push('NOTES.EXE');
  assert.match(result().note,/命中排除名单/);
  assert.doesNotMatch(result().note,/周末清单/);
  d.example = 'regular';
  assert.match(result().note,/夜航计划/);
  d.scope.title = false;
  assert.doesNotMatch(result().note,/夜航计划/);
  d.scope.title = true;
  d.example = 'untitled';
  assert.match(result().note,/Reader\.exe 没有窗口标题/);
  assert.match(result().verdict,/标题保护性跳过.*仅保护图/);
  d.example = 'unavailable';
  assert.doesNotMatch(simulator(d,false,false,state),/vector-effect="non-scaling-stroke"/);
  assert.match(result().verdict,/标题保护性跳过.*截图保护性跳过/);
});

test('no output image survives an exclusion, an unknown foreground or a disabled screen choice', () => {
  const d = draft(state, true);
  for (const kind of ['regular','private','unavailable'] as const) {
    for (const screen of [false,true]) {
      for (const title of [false,true]) {
        d.example = kind;
        d.scope = {title, screen, excluded:['eDitor.exe']};
        const view = trialResult(d, example(d.scope, kind));
        assert.equal(view.included, false);
        assert.match(view.picture, /不附图/);
        assert.doesNotMatch(view.picture, /<img|data:image|mosaic/);
        if (screen) assert.match(view.verdict, kind === 'unavailable' ? /保护性跳过/ : /已排除/);
      }
    }
  }
  d.scope = {title:false, screen:true, excluded:[]};
  d.example = 'private';
  const missing = trialResult(d, example(d.scope, d.example));
  assert.equal(missing.included, true);
  assert.match(missing.note, /Notes\.exe 未被排除/);
  assert.match(missing.verdict, /标题关闭.*仅保护图/);
});

test('trial copy distinguishes a running task, including retries, from a local simulation', () => {
  for (const stage of ['queued','sending','confirmed','waiting','limited'] as const) {
    const s = {...state,stage};
    const markup = simulator(draft(s,true), false, false, s);
    assert.match(markup, /分享任务照常继续，试算不改变授权/);
    assert.match(markup, /只用合成画面试算，示例不会上传/);
    assert.doesNotMatch(markup, /不会查看电脑内容或发送数据|本版本当前未分享|id="app-rule"/);
  }
  for (const stage of ['local','ready','paused','expired','denied'] as const) {
    const s = {...state, stage, paired: stage !== 'local'};
    const markup = simulator(draft(s,true), true, false, s);
    assert.match(markup, /本版本当前未分享，试算不会开启分享/);
    assert.doesNotMatch(markup, /分享任务照常继续/);
  }
});

test('the preview callback mounts only the current decision and clears the old image on delay or error', t => {
  const d = draft(state, true);
  const markup = simulator(d, false, false, state);
  const classes = new Set<string>();
  const image = { innerHTML: '', replaceChildren() { this.innerHTML = ''; } };
  const output = { classList: {
    add: (name: string) => classes.add(name),
    remove: (name: string) => classes.delete(name),
    toggle: (name: string, on: boolean) => on ? classes.add(name) : classes.delete(name),
  } };
  const verdict = { textContent: '' };
  let busy = 'true';
  const simulation = { setAttribute(name: string, value: string) {
    assert.equal(name,'aria-busy');
    busy = value;
  } };
  const elements = { simulation, 'example-image':image, 'output-example':output, verdict, 'example-note':{ textContent:'' } };
  for (const id of Object.keys(elements)) assert.ok(markup.includes('id="' + id + '"'));
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'document', old);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  Object.defineProperty(globalThis, 'document', {configurable:true, value:{
    getElementById: (id: keyof typeof elements) => elements[id],
  }});
  for (const failed of [false,true]) {
    paintExample(d, example(d.scope, d.example));
    assert.match(image.innerHTML, /class="mosaic"/);
    assert.deepEqual([...classes], ['included']);
    assert.equal(busy,'false');
    resetExample(failed);
    assert.equal(busy,String(!failed));
    assert.deepEqual([...classes], ['indeterminate']);
    assert.equal(image.innerHTML, '');
    assert.match(verdict.textContent, failed ? /未能试算/ : /正在试算/);
  }
  d.example = 'private';
  d.scope.excluded = ['Notes.exe'];
  paintExample(d, example(d.scope, d.example));
  assert.equal(classes.size, 0);
  assert.match(verdict.textContent, /已排除/);
  assert.match(image.innerHTML, /不附图/);
  assert.doesNotMatch(image.innerHTML, /class="mosaic"/);
});
