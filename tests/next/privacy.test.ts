import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { inflateSync } from 'node:zlib';
import { emptyScope } from '../../client/shared/model';
import { choose, example, protect, collect, observe, type CaptureSource, type Foreground } from '../../client/host/privacy';

const focus = { name: 'Editor.exe', id: 'front', title: 'Only this caption' };
const grant = { screen: true, title: true, excluded: ['Secret.exe'] };
const thumbnail = () => ({ width: 64, height: 32, pixels: Buffer.alloc(64 * 32 * 4, 182) });
const signal = () => new AbortController().signal;
function source(alt: Partial<CaptureSource> = {}): CaptureSource {
  return { locked: () => false, foreground: () => focus, thumbnail: async () => thumbnail(), ...alt };
}

test('examples run the same classifier as the real foreground', () => {
  assert.deepEqual(example(grant, 'private'), choose(grant, { ...focus, name: 'SECRET.EXE' }));
  assert.deepEqual(example(grant, 'regular'), choose(grant, focus));
  assert.deepEqual(example(grant, 'unavailable'), choose(grant, null));
  assert.deepEqual(example({ ...grant, excluded: [] }, 'private'), { screen: 'mosaic', title: 'shared' });
  assert.deepEqual(choose(grant, { ...focus, name: 'C:\\secret.exe' }), { screen: 'unavailable', title: 'unavailable' });
});

test('Windows name variants are excluded before reading a caption or touching the screen', async () => {
  let observed = 0;
  for (const [rule, name] of [['Σ.exe','ς.exe'], ['ſ.exe','S.EXE'], ['É.exe','E\u0301.exe'], ['ᲀ.exe','В.exe'],
    ['İ.exe','i\u0307.exe'], ['ẞ.exe','SS.exe']] as const) {
    const scope = { ...grant, excluded: [rule] };
    const item = await collect(scope, source({
      foreground: (s, initial) => observe(s, { name, id: focus.id }, initial, () => { observed++; return 'must not read'; }),
      thumbnail: async () => { observed++; return thumbnail(); },
    }), false, signal());
    assert.deepEqual(item, { title:'excluded', screen:'excluded' }, name);
  }
  assert.equal(observed, 0);
  assert.equal(choose({ ...grant, excluded: ['Notes.exe'] }, { ...focus, name:'Notepad.exe' }).title,'shared');
});

test('service metadata and privacy placeholders cannot be submitted as application names', async () => {
  for (const title of ['__neko_meta__', '__NEKO_Meta__ ', '隐身模式', ' 隐身模式 ', '＿_neko_meta__', '   ']) {
    const data = await collect(grant, source({ foreground: () => ({...focus, title}) }), false, signal());
    assert.equal(data.title,'unavailable',title);
    assert.equal(data.app,undefined);
    assert.equal(data.screen,'mosaic','independent screen grant');
  }
  assert.equal(choose(grant, { ...focus, title:'隐身模式说明.txt' }).title, 'shared');
});

test('empty captions and rule order are independent of the active example', () => {
  const reader = {screen:'mosaic',title:'unavailable'};
  const excluded = {screen:'excluded',title:'excluded'};
  assert.deepEqual(example(grant, 'notes'), choose(grant, focus));
  for (const rules of [['Notes.exe','Secret.exe'], ['Secret.exe','NOTES.EXE']]) {
    const scope = {...grant, excluded:rules};
    assert.deepEqual(example(scope, 'regular'), choose(grant, focus));
    assert.deepEqual(example(scope, 'notes'), excluded);
    assert.deepEqual(example(scope, 'untitled'), reader);
    assert.deepEqual(example({...scope, excluded:[...rules,'Reader.EXE']}, 'untitled'), excluded);
  }
});

test('base, retry and locked samples never request an application or pixels', async () => {
  let observations = 0;
  const guarded = source({
    foreground: () => { ++observations; return focus; },
    thumbnail: async () => { ++observations; return thumbnail(); },
  });
  assert.deepEqual(await collect(emptyScope(), guarded, false, signal()), { title: 'off', screen: 'off' });
  assert.deepEqual(await collect(grant, guarded, true, signal()), { title: 'retry', screen: 'retry' });
  guarded.locked = () => true;
  assert.deepEqual(await collect(grant, guarded, false, signal()), { title: 'locked', screen: 'locked' });
  assert.equal(observations, 0);
});

test('both foreground checks receive the actual rules, the second is tied to the first identity', async () => {
  const observed: unknown[] = [];
  const item = await collect(grant, source({
    foreground: (scope, first) => { observed.push([scope, first]); return focus; },
  }), false, signal());
  assert.equal(item.screen, 'mosaic');
  assert.deepEqual(observed, [[grant, undefined], [grant, {name:focus.name, id:focus.id}]]);
});

test('foreground denied, excluded or changed during capture cannot escape the boundary', async () => {
  let pictures = 0;
  for (const app of [null, { ...focus, name: 'SECRET.EXE' }]) {
    const found = await collect(grant, source({
      foreground: () => app, thumbnail: async () => { pictures++; return thumbnail(); },
    }), false, signal());
    assert.deepEqual(found, choose(grant, app));
  }
  assert.equal(pictures, 0);
  let run = 0;
  const result = await collect(grant, source({
    foreground: () => ++run === 1 ? focus : { ...focus, id: 'changed' },
  }), false, signal());
  assert.deepEqual(result, { screen: 'unavailable', title: 'unavailable' });
  let locked = false;
  const midLock = source({ thumbnail: async () => { locked = true; return thumbnail(); }, locked: () => locked });
  assert.deepEqual(await collect(grant, midLock, false, signal()), { screen: 'locked', title: 'locked' });
});

test('screenshot and title grants are independent and only a fixed, blind PNG is representable', async () => {
  const reads: boolean[] = [];
  const fake = source({ foreground: scope => { reads.push(scope.title); return focus; } });
  const image = await collect({ ...grant, title: false }, fake, false, signal());
  assert.deepEqual(reads, [false, false]);
  assert.equal(image.screen, 'mosaic');
  assert.ok(image.png && !image.png.includes('caption'));
  assert.equal(image.app, undefined);
  assert.deepEqual([...image.png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(image.png.readUInt32BE(16), 16);
  assert.equal(image.png.readUInt32BE(20), 10);
  const scan = inflateSync(image.png.subarray(41, 41 + image.png.readUInt32BE(33)));
  assert.equal(scan.length, 10 * 49);
  assert.ok(scan.every(x => x === 0 || x === 176));
  const onlyTitle = await collect({ ...grant, screen: false }, source({
    thumbnail: async () => assert.fail('no thumbnail when disabled'),
  }), false, signal());
  assert.deepEqual(onlyTitle, { screen: 'off', title: 'shared', app: { name: focus.name, title: focus.title } });
});

test('no source bytes on incomplete, overlarge, transparent or failed frames', async () => {
  for (const frame of [{ ...thumbnail(), height: 1 }, { ...thumbnail(), width: 4000 },
    { ...thumbnail(), pixels: Buffer.alloc(30) }, { ...thumbnail(), pixels: Buffer.alloc(64 * 32 * 4) }]) {
    assert.throws(() => protect(frame));
  }
  for (const fn of [async () => { throw new Error('no permission'); }, async () => ({ ...thumbnail(), height: 2 })]) {
    const result = await collect(grant, source({ thumbnail: fn }), false, signal());
    assert.equal(result.screen, 'unavailable');
    assert.equal(result.png, undefined);
    assert.equal(result.title, 'shared');
  }
});

test('revocation while acquiring image bytes aborts the whole collection', async () => {
  const controller = new AbortController();
  const fake = source({ thumbnail: async () => { controller.abort(); return thumbnail(); } });
  await assert.rejects(collect(grant, fake, false, controller.signal));
});

test('bad caption cannot introduce an extra app name when a process rule cannot be evaluated', async () => {
  for (const app of [null, { ...focus, name: '' }, { ...focus, name: 'untrusted/secret.exe' }]) {
    const result = await collect(grant, source({ foreground: (): Foreground | null => app }), false, signal());
    assert.deepEqual(result, { screen: 'unavailable', title: 'unavailable' });
  }
});

test('an ambiguous rule or process name prevents both title and image disclosure', async () => {
  for (const name of ['Editor\u200b.exe','Editor\u202e.exe','Editor\u0085.exe','Editor\ud800.exe']) {
    const withheld = {title:'unavailable',screen:'unavailable'};
    assert.deepEqual(choose(grant,{...focus,name}), withheld);
    assert.deepEqual(choose({...grant,excluded:[name]},focus), withheld);
    const result = await collect({...grant,excluded:[name]},source({
      thumbnail: async () => assert.fail('ambiguous rules must block capture'),
    }),false,signal());
    assert.deepEqual(result,withheld);
  }
});
