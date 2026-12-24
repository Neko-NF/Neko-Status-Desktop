import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { emptyUpdate, type Channel, type Update } from '../../client/shared/model';
import { Fault } from '../../client/shared/validate';
import { Updater, type UpdatePlatform } from '../../client/host/update';

const source = 'https://api.github.com/repos/Neko-NF/Neko-Status-Desktop/releases?per_page=30';
const base = 'https://github.com/Neko-NF/Neko-Status-Desktop/releases/download/';
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/synthetic?sig=not-logged';
const data = Buffer.from('synthetic installer bytes only');
const digest = createHash('sha256').update(data).digest('hex');
const name = (version: string) => 'NekoNext-Electron-' + version + '-win-x64.exe';
const url = (version: string) => base + 'v' + version + '/' + name(version);
const issue = (value: string) => (error: unknown) => error instanceof Fault && error.issue === value;
function release(tag: string, overrides = {}) {
  const version = tag.slice(1);
  const asset = { name: name(version), state: 'uploaded', size: data.length, digest: 'sha256:' + digest,
    browser_download_url: url(version), ...overrides };
  return { tag_name: tag, prerelease: tag.includes('-'), draft: false, assets: [asset] };
}
function response(path: string, body: BodyInit | null, init?: ResponseInit) {
  return Object.defineProperty(new Response(body, init), 'url', { value: path });
}

function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'neko-next-updates-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const calls: string[] = [], launches: string[] = [], states: Update[] = [];
  const lab = {
    releases: [release('v2.0.0')], publisher: true, installerFailure: false,
    payload: (path: string) => response(path, data),
    current: () => states.at(-1) ?? emptyUpdate(),
    files: () => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.exe')),
  };
  const platform: UpdatePlatform = {
    version: '2.0.0-alpha.1',
    async fetch(path, init) {
      calls.push(path);
      assert.equal(init.redirect, 'manual');
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).has('authorization'), false);
      return path === source ? response(path, JSON.stringify(lab.releases),
        { headers: { 'content-type': 'application/json; charset=utf-8' } }) : lab.payload(path);
    },
    async verify(file, expected, launch, signal) {
      signal.throwIfAborted();
      assert.equal(expected, digest);
      assert.deepEqual(readFileSync(file), data);
      if (!lab.publisher) throw new Fault('integrity');
      if (launch) {
        if (lab.installerFailure) throw new Fault('unavailable');
        launches.push(basename(file));
      }
    },
  };
  const open = (version = platform.version, windows = true) =>
    new Updater(folder, windows, state => states.push(state), { ...platform, version });
  return { lab, platform, open, calls, folder, launches, states };
}
const cases: { channel: Channel; current: string; tags: string[]; expected: string | null }[] =
  JSON.parse(readFileSync('tests/next/updates.json', 'utf8'));

for (const [index, example] of cases.entries()) {
  test('shared version and channel selection · ' + index, async t => {
    const { lab, open, calls } = setup(t);
    lab.releases = example.tags.map(tag => release(tag));
    const updater = open(example.current);
    assert.deepEqual(calls, []);
    await updater.run('checkUpdate', example.channel);
    assert.deepEqual(calls, [source]);
    assert.deepEqual(lab.current(), { ...emptyUpdate(), phase: example.expected ? 'available' : 'current', version: example.expected });
  });
}

test('only published matching Electron x64 assets enter the update path', async t => {
  const { lab, open, calls, launches } = setup(t);
  lab.releases = [
    { ...release('v4.0.0'), draft: true }, { ...release('v3.0.0'), prerelease: true },
    ...['NekoStatus-Setup-2.1.0.exe', 'NekoNext-Tauri-2.1.0-win-x64.exe', 'NekoNext-Electron-2.1.0-win-x64.zip',
      '../' + name('2.1.0'), name('2.0.0'), 'NekoNext-Electron-2.1.0-win-arm64.exe'].map(n => release('v2.1.0', { name: n })),
  ];
  const updater = open();
  await updater.run('checkUpdate', 'stable');
  assert.equal(lab.current().phase, 'current');
  await assert.rejects(updater.run('download', 'stable'), issue('unavailable'));
  await assert.rejects(updater.run('install', 'stable'), issue('unavailable'));
  await assert.rejects(updater.run('rollback', 'stable'), issue('unavailable'));
  await assert.rejects(open(undefined, false).run('checkUpdate', 'stable'), issue('unavailable'));
  assert.deepEqual(calls, [source]);
  assert.deepEqual(launches, []);
});

test('missing or ambiguous provenance never falls back to a lower release', async t => {
  const { lab, open } = setup(t);
  const duplicate = release('v2.1.0');
  duplicate.assets.push(duplicate.assets[0]!);
  for (const item of [duplicate, ...[
    { digest: null }, { digest: 'sha256:bad' }, { state: 'open' }, { size: 0 }, { size: 2 ** 31 },
    { browser_download_url: url('2.1.0') + '?token=not-logged' },
    { browser_download_url: url('2.1.0').replace('github.com', 'github.com.invalid') },
    { browser_download_url: url('2.0.0') },
  ].map(o => release('v2.1.0', o))]) {
    lab.releases = [release('v2.0.0'), item];
    await assert.rejects(open().run('checkUpdate', 'stable'), issue('integrity'));
    assert.equal(lab.current().phase, 'failed');
  }
});

test('manual redirect only follows the fixed GitHub asset CDN, then rechecks the disk at launch', async t => {
  const { open, lab, calls, launches, states, folder } = setup(t);
  const u = open();
  const redirect = (target: string) => response(url('2.0.0'), null, { status: 302, headers: { location: target } });
  await u.run('checkUpdate', 'stable');
  lab.payload = () => redirect('https://release-assets.githubusercontent.com.invalid/file');
  await assert.rejects(u.run('download', 'stable'), issue('integrity'));
  assert.deepEqual(calls, [source, url('2.0.0')]);
  await u.run('checkUpdate', 'stable');
  lab.payload = path => path === cdn ? response(path, data) : redirect(cdn);
  await u.run('download', 'stable');
  assert.equal(lab.current().phase, 'verified');
  assert.deepEqual(calls.slice(-2), [url('2.0.0'), cdn]);
  writeFileSync(join(folder, lab.files()[0]!), Buffer.alloc(data.length));
  await assert.rejects(u.run('install', 'stable'), issue('integrity'));
  assert.deepEqual(launches, []);
  assert.doesNotMatch(JSON.stringify(states), /not-logged|https:|\.exe/);
});

test('truncated, oversized, wrong bytes or mismatched signer never become a cached installer', async t => {
  const { open, lab, launches } = setup(t);
  for (const bytes of [data.subarray(1), Buffer.concat([data, data]), Buffer.alloc(data.length), data]) {
    const updater = open();
    await updater.run('checkUpdate', 'stable');
    lab.payload = path => response(path, bytes);
    lab.publisher = bytes !== data;
    await assert.rejects(updater.run('download', 'stable'), issue('integrity'));
    assert.deepEqual(lab.files(), []);
    assert.deepEqual(launches, []);
  }
});

test('cancellation and channel changes cannot publish late results or trigger a second operation', async t => {
  const { open, lab, platform, launches } = setup(t);
  let resolve!: (response: Response) => void;
  const stalled = new Promise<Response>(r => { resolve = r; });
  platform.fetch = async () => stalled;
  const u = open();
  const pending = u.run('checkUpdate', 'stable');
  await assert.rejects(u.run('checkUpdate', 'stable'), issue('busy'));
  u.clear();
  resolve(response(source, JSON.stringify(lab.releases), { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(pending, issue('cancelled'));
  assert.deepEqual(lab.current(), emptyUpdate());
  u.stop();
  await assert.rejects(u.run('checkUpdate', 'stable'), issue('cancelled'));
  assert.deepEqual(launches, []);
});

test('an interrupted transfer cleans partial bytes. Recheck after a failed installer validates the cached package again', async t => {
  const { open, lab, calls, launches } = setup(t);
  const u = open();
  await u.run('checkUpdate', 'stable');
  lab.payload = path => response(path, new ReadableStream({
    start(controller) { controller.enqueue(data.subarray(0, 2)); },
    pull(controller) { controller.error(new Error('synthetic private response')); },
  }));
  await assert.rejects(u.run('download', 'stable'), issue('offline'));
  assert.deepEqual(lab.files(), []);
  const next = open();
  await next.run('checkUpdate', 'stable');
  lab.payload = path => response(path, data);
  await next.run('download', 'stable');
  lab.installerFailure = true;
  await assert.rejects(next.run('install', 'stable'), issue('unavailable'));
  lab.installerFailure = false;
  const recovered = open();
  await recovered.run('checkUpdate', 'stable');
  assert.equal(lab.current().phase, 'verified');
  assert.equal(calls.filter(p => p === url('2.0.0')).length, 2);
  await assert.rejects(recovered.run('install', 'beta'), issue('stale'));
  assert.deepEqual(launches, []);
});

test('rollback needs a previous installation, matching release manifest, local bytes and the same signer', async t => {
  const { open, lab, launches } = setup(t);
  const first = open();
  await first.run('checkUpdate', 'stable');
  await first.run('download', 'stable');
  await first.run('install', 'stable');
  assert.deepEqual(launches, [name('2.0.0')]);
  lab.releases.push(release('v2.0.1'));
  const next = open('2.0.0');
  await next.run('checkUpdate', 'stable');
  assert.equal(lab.current().rollback, false);
  await next.run('download', 'stable');
  await next.run('install', 'stable');
  assert.deepEqual(launches, [name('2.0.0'), name('2.0.1')]);
  const current = open('2.0.1');
  await current.run('checkUpdate', 'stable');
  assert.equal(lab.current().rollback, true);
  lab.publisher = false;
  await assert.rejects(current.run('rollback', 'stable'), issue('integrity'));
  assert.equal(launches.length, 2);
  lab.publisher = true;
  await current.run('checkUpdate', 'stable');
  await current.run('rollback', 'stable');
  assert.equal(launches.at(-1), name('2.0.0'));
  lab.releases = [release('v2.0.1')];
  await open('2.0.1').run('checkUpdate', 'stable');
  assert.equal(lab.current().rollback, false);
  assert.equal(lab.files().length, 2);
});

test('a rejected or replaced installer cannot leave a valid handoff receipt', async t => {
  const { open, lab, folder } = setup(t);
  const first = open();
  await first.run('checkUpdate', 'stable');
  await first.run('download', 'stable');
  await first.run('install', 'stable');
  lab.releases.push(release('v2.0.1'));
  const next = open('2.0.0');
  await next.run('checkUpdate', 'stable');
  await next.run('download', 'stable');
  lab.installerFailure = true;
  await assert.rejects(next.run('install', 'stable'), issue('unavailable'));
  assert.ok(!readdirSync(folder, { recursive: true, encoding: 'utf8' }).some(x => x.endsWith('installed-2.0.1.json')));
  await open('2.0.1').run('checkUpdate', 'stable');
  assert.equal(lab.current().rollback, false);
});

test('a local marker cannot select an arbitrary older package even when its bytes have a valid signature', async t => {
  const { open, lab, folder } = setup(t);
  const initial = open();
  await initial.run('checkUpdate', 'stable');
  await initial.run('download', 'stable');
  await initial.run('install', 'stable');
  lab.releases.push(release('v2.0.1'), release('v2.0.2'));
  const current = open('2.0.2');
  writeFileSync(join(folder, 'electron-updates', 'installed-2.0.2.json'), JSON.stringify({
    from: '2.0.0', to: '2.0.2', digest,
  }));
  await current.run('checkUpdate', 'stable');
  assert.equal(lab.current().rollback, false);
  await assert.rejects(current.run('rollback', 'stable'), issue('unavailable'));
});

test('channel clear during signature verification discards a completed download and its late publication', async t => {
  const { open, lab, platform, launches } = setup(t);
  let entering!: () => void, resume!: () => void;
  const started = new Promise<void>(r => { entering = r; });
  const release = new Promise<void>(r => { resume = r; });
  platform.verify = async () => { entering(); await release; };
  const updater = open();
  await updater.run('checkUpdate', 'stable');
  const download = updater.run('download', 'stable');
  await started;
  updater.clear();
  resume();
  await assert.rejects(download, issue('cancelled'));
  assert.deepEqual(lab.files(), []);
  assert.deepEqual(lab.current(), emptyUpdate());
  assert.deepEqual(launches, []);
});

test('unexpected API responses are bounded, never followed, and keep private text out of errors', async t => {
  const { open, lab, platform } = setup(t);
  const json = { 'content-type': 'application/json' };
  for (const [reply, code] of [
    [response(source, 'not a release', { headers: { 'content-type': 'text/html' } }), 'integrity'],
    [response(source, '[]', { headers: { ...json, 'content-length': String(3 * 1024 * 1024) } }), 'integrity'],
    [response(source, '{"secret":"synthetic-private"', { headers: json }), 'integrity'],
    [response(source, null, { status: 307, headers: { location: cdn } }), 'integrity'],
    [response(source + '.wrong', '[]', { headers: json }), 'integrity'],
    [response(source, null, { status: 429 }), 'limited'],
    [response(source, null, { status: 503 }), 'offline'],
  ] as const) {
    let requests = 0;
    platform.fetch = async () => { requests++; return reply; };
    await assert.rejects(open().run('checkUpdate', 'stable'), issue(code));
    assert.equal(requests, 1);
    assert.deepEqual(lab.current(), { ...emptyUpdate(), phase: 'failed', issue: code });
  }
});
