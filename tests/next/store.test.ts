import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, DEFAULT_ENDPOINT, type Preferences, type Snapshot } from '../../client/shared/model';
import { Fault } from '../../client/shared/validate';
import { availableVault, Store, type Profile, type Vault } from '../../client/host/store';

const initial = (): Profile => ({
  prefs: { ...DEFAULTS }, endpoint: DEFAULT_ENDPOINT, excluded: [], key: null, migration: null,
});
const paired: Profile = {
  prefs: { ...DEFAULTS, theme: 'dark' }, endpoint: 'https://device.example',
  excluded: ['Private.exe'], key: 'synthetic-device-key', migration: null,
};
const issue = (code: string) => (error: unknown) => error instanceof Fault && error.issue === code;

test('failed vault discovery preserves a locked profile and cannot save or expose plaintext', t => {
  const { store, folder, primary, vault } = setup(t);
  store.read();
  store.write(paired);
  const before = readFileSync(primary);
  const adapter = { isEncryptionAvailable: () => true, encryptString:vault.encrypt, decryptString:vault.decrypt };
  for (const probe of [() => false, () => { throw new Error('synthetic failure'); }]) {
    const current = availableVault({...adapter,isEncryptionAvailable:probe});
    assert.equal(current,null);
    const loaded = new Store(folder, [], current).read();
    assert.equal(loaded.locked,true);
    assert.equal(loaded.profile.key,null);
    assert.deepEqual(readFileSync(primary),before);
  }
  assert.deepEqual(new Store(folder, [], availableVault(adapter)).read().profile,paired);
});

function migrate(store: Store, apply: boolean) {
  const review = store.reviewMigration(4);
  return store.migration(apply, review.reviewId, 4, () => {});
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'neko-profile-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const folder = join(directory, 'next');
  const legacy = join(directory, 'legacy.json');
  const primary = join(folder, 'profile.v1.json');
  const backup = primary + '.bak';
  // An isolated stand-in for the platform vault. The files never contain the
  // original values and a fresh unconnected stand-in cannot open the records.
  const secrets = new Map<string, string>();
  const vault: Vault = {
    encrypt(value) {
      const handle = 'opaque-' + secrets.size;
      secrets.set(handle, value);
      return Buffer.from(handle);
    },
    decrypt(buffer) {
      const value = secrets.get(buffer.toString());
      if (!value) throw new Error('invalid vault handle');
      return value;
    },
  };
  const store = new Store(folder, [legacy], vault);
  return { folder, primary, legacy, backup, vault, secrets, store };
}

const fixtures: {
  name: string;
  legacy: Record<string, unknown>;
  prefs: Preferences;
  excluded: string[];
  priorFeatures: Snapshot['priorFeatures'];
}[] = JSON.parse(readFileSync('tests/next/profiles.json', 'utf8'));

test('new installation has no deferred write, network destination override or remembered consent', t => {
  const { folder, store, secrets } = setup(t);
  assert.deepEqual(store.read(), { profile: initial(), legacy: 'none', priorFeatures: [], warning: false, storageBlocked: false, locked: false });
  store.checkPairing(initial());
  assert.throws(() => migrate(store, true), issue('legacy'));
  assert.equal(secrets.size, 0);
  assert.throws(() => readdirSync(folder), { code: 'ENOENT' });
});

for (const fixture of fixtures) {
  test('shared profile migration · ' + fixture.name, t => {
    const { store, legacy, primary, secrets } = setup(t);
    const old = JSON.stringify(fixture.legacy);
    writeFileSync(legacy, old);
    assert.deepEqual(store.read(), {
      profile: initial(), legacy: 'available', priorFeatures: fixture.priorFeatures, warning: false, storageBlocked: false, locked: false,
    });
    const migrated = { ...initial(), prefs: fixture.prefs, excluded: fixture.excluded, migration: 'imported' };
    assert.deepEqual(migrate(store, true), migrated);
    assert.deepEqual(store.read(), { profile: migrated, legacy: 'imported', priorFeatures: [], warning: false, storageBlocked: false, locked: false });
    assert.deepEqual(migrate(store, true), migrated);
    assert.equal(readFileSync(legacy, 'utf8'), old);
    assert.doesNotMatch(readFileSync(primary, 'utf8'), /synthetic|legacy\.example|localhost|sharing|enableActivity|enableAuto|diagnostic|pendingInstall/i);
    assert.equal(secrets.size, 0);
  });
}

test('declining import persists without mutating the old files or asking a second time', t => {
  const { folder, legacy, store } = setup(t);
  writeFileSync(legacy, '{"themeMode":"dark"}');
  assert.deepEqual(migrate(store, false), { ...initial(), migration: 'dismissed' });
  assert.equal(readFileSync(legacy, 'utf8'), '{"themeMode":"dark"}');
  const next = new Store(folder, [legacy], null);
  assert.equal(next.read().legacy, 'dismissed');
  assert.equal(next.read().profile.prefs.theme, 'system');
  const review = next.reviewMigration(12);
  assert.equal(review.theme, 'dark');
  assert.equal(next.read().legacy, 'dismissed');
  assert.equal(next.migration(true, review.reviewId, 12, () => {}).prefs.theme, 'dark');
});

test('review exposes only the effective settings and new names, and cannot edit the proposal', t => {
  const { store, legacy, primary, folder } = setup(t);
  store.write(paired);
  const original = readFileSync(primary);
  writeFileSync(legacy, JSON.stringify({ themeMode:'auto', reportInterval:17, enableScreenshot:true,
    deviceKey:'synthetic-key', serverUrlProd:'https://synthetic.example', privacyRules:['PRIVATE.EXE','第二.exe','第二.EXE'] }));
  const view = store.reviewMigration(12);
  assert.match(view.reviewId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.deepEqual(view, {reviewId:view.reviewId,source:'primary',theme:'system',interval:paired.prefs.interval,
    added:['第二.exe'],priorFeatures:['screen']});
  assert.deepEqual(readFileSync(primary), original);
  assert.equal(readdirSync(folder).length, 1);
  view.added.length = 0;
  view.theme = 'light';
  const done = store.migration(true, view.reviewId, 12, () => {});
  assert.deepEqual(done, {...paired, migration:'imported',prefs:{...paired.prefs,theme:'system'},
    excluded:['Private.exe','第二.exe']});
  assert.equal(store.reviewMigration(12).source, 'imported');
  assert.ok(!readFileSync(primary,'utf8').includes(view.reviewId));
});

test('review is single use and bound to its context, most recent proposal and exact target copies', t => {
  const { store, primary, backup, legacy } = setup(t);
  store.write(initial());
  store.write(initial());
  writeFileSync(legacy,'{"privacyRules":["Private.exe"]}');
  const original = readFileSync(primary);
  const confirm = (id:string, context = 7) => store.migration(true,id,context,() => {});
  const prior = store.reviewMigration(7);
  const current = store.reviewMigration(7);
  assert.notEqual(prior.reviewId, current.reviewId);
  assert.throws(() => confirm(prior.reviewId), issue('stale'));
  assert.throws(() => confirm(current.reviewId, 8), issue('stale'));
  assert.throws(() => confirm(current.reviewId), issue('stale'));
  const edited = store.reviewMigration(7);
  store.write({...initial(),excluded:['Recent.exe']});
  assert.throws(() => confirm(edited.reviewId), issue('stale'));
  assert.equal(store.storageBlocked,false);
  store.write(initial());
  for (const path of [backup,primary]) {
    const view = store.reviewMigration(7);
    const changed = Buffer.concat([readFileSync(path),Buffer.from(' ')]);
    writeFileSync(path,changed);
    assert.throws(() => confirm(view.reviewId), issue(path === backup ? 'stale' : 'storage'));
    assert.equal(store.storageBlocked, path === primary);
    assert.deepEqual(readFileSync(path),changed);
    if (path === backup) assert.deepEqual(readFileSync(primary),original);
  }
});

test('review denies replaced sources, fallback drift and newly available higher priority files', t => {
  const { folder, legacy, vault } = setup(t);
  const other = legacy + '.other';
  const store = new Store(folder, [legacy,other], vault);
  const old = '{"privacyRules":["Private.exe"]}';
  const confirm = (id:string, apply=true) => store.migration(apply,id,8,() => {});
  assert.equal(store.reviewMigration(8).source,'missing');
  for (const [path, source] of [[other+'.bak','otherBackup'],[other,'other'],
      [legacy+'.bak','backup'],[legacy,'primary']] as const) {
    const prior = store.reviewMigration(8);
    writeFileSync(path,old);
    assert.throws(() => confirm(prior.reviewId,false),issue('stale'));
    const view = store.reviewMigration(8);
    assert.equal(view.source,source);
    writeFileSync(path,old.replace('Private','Revised'));
    assert.throws(() => confirm(view.reviewId),issue('stale'));
    writeFileSync(path,old);
  }
  const view = store.reviewMigration(8);
  writeFileSync(legacy,'{');
  assert.throws(() => confirm(view.reviewId),issue('stale'));
  assert.throws(() => readdirSync(folder),{code:'ENOENT'});
});

test('migration rechecks the old source and authorization before both file replacements', t => {
  for (const changeSource of [true,false]) {
    const { store, primary, backup, legacy } = setup(t);
    store.write(paired);
    store.write(paired);
    writeFileSync(legacy,'{"privacyRules":["Other.exe"]}');
    const before = readFileSync(primary);
    const review = store.reviewMigration(3);
    let checks = 0;
    const commit = () => store.migration(true,review.reviewId,3,() => {
      ++checks;
      if (changeSource) writeFileSync(legacy,'{"privacyRules":[]}');
      else if (checks === 2) throw new Fault('cancelled');
    });
    assert.throws(commit,issue(changeSource ? 'stale' : 'cancelled'));
    assert.equal(checks,changeSource ? 1 : 2);
    assert.throws(commit,issue('stale'));
    assert.deepEqual(readFileSync(primary),before);
    assert.deepEqual(JSON.parse(readFileSync(backup,'utf8')).excluded,paired.excluded);
  }
});

test('read-only backup detection prefers the first complete legacy source and never combines accounts', t => {
  const { folder, legacy, vault } = setup(t);
  writeFileSync(legacy, '{"unexpected":"synthetic-secret"');
  writeFileSync(legacy + '.bak', '{"themeMode":"light","privacyRules":["First.exe"],"deviceKey":"synthetic"}');
  writeFileSync(legacy + '.second', '{"themeMode":"dark","privacyRules":["Second.exe"]}');
  const store = new Store(folder, [legacy, legacy + '.second'], vault);
  assert.equal(store.read().legacy, 'available');
  assert.equal(store.read().warning, false);
  assert.equal(store.reviewMigration(4).source, 'backup');
  const profile = migrate(store, true);
  assert.equal(profile.prefs.theme, 'light');
  assert.deepEqual(profile.excluded, ['First.exe']);
  assert.equal(profile.key, null);
  assert.equal(readFileSync(legacy, 'utf8'), '{"unexpected":"synthetic-secret"');
  assert.match(readFileSync(legacy + '.bak', 'utf8'), /First\.exe/);
});

for (const problem of ['access failure', 'over limit', 'invalid UTF-8']) {
  test('legacy discovery and confirmation never bypass an unreadable source · ' + problem, t => {
    for (const fallback of [false, true]) {
      const { folder, legacy, vault } = setup(t);
      const alternate = legacy + '.second';
      const weak = '{"privacyRules":[],"enableScreenshot":true}';
      const strict = '{"privacyRules":["Private.exe"]}';
      writeFileSync(alternate, weak);
      writeFileSync(legacy, fallback ? '{"themeMode":' : strict);
      writeFileSync(legacy + '.bak', fallback ? strict : weak);
      const store = new Store(folder, [legacy, alternate], vault);
      assert.equal(store.read().legacy, 'available');
      const target = fallback ? legacy + '.bak' : legacy;
      const bytes = problem === 'over limit' ? Buffer.from(strict.padEnd(4 * 1024 * 1024 + 1))
        : problem === 'invalid UTF-8' ? Buffer.concat([Buffer.from(strict), Buffer.from([0xff])])
        : Buffer.from(strict);
      writeFileSync(target, bytes);
      const fs: typeof import('node:fs') = require('node:fs');
      const open = fs.openSync;
      const lock = problem === 'access failure' ? t.mock.method(fs, 'openSync', (path: string, flags: string) => {
        if (path === target) throw new Error('synthetic access failure');
        return open(path, flags);
      }) : null;
      try {
        const view = store.read();
        assert.equal(view.legacy, 'damaged');
        assert.equal(view.warning, false);
        assert.equal(store.reviewMigration(4).source, 'damaged');
        assert.equal(view.storageBlocked, false);
        assert.deepEqual(view.priorFeatures, []);
        assert.throws(() => migrate(store, true), issue('legacy'));
        assert.throws(() => readdirSync(folder), { code: 'ENOENT' });
      } finally { lock?.mock.restore(); }
      assert.ok(readFileSync(target).equals(bytes));
      assert.equal(readFileSync(alternate, 'utf8'), weak);
      writeFileSync(target, strict);
      assert.deepEqual(migrate(store, true).excluded, ['Private.exe']);
    }
  });
}

for (const [name, invalid] of Object.entries({
  'truncated': '{"themeMode":',
  'non-object': '[]',
  'unknown shape': '{"other":true}',
  'invalid rule': JSON.stringify({ privacyRules: ['safe.exe', 'C:\\folder\\private.exe'] }),
  'wrong rule type': '{"privacyRules":[123]}',
  'not a list': '{"privacyRules":"example.exe"}',
  'too many rules': JSON.stringify({ privacyRules: Array.from({ length: 65 }, (_, n) => n + '.exe') }),
  'oversized': '{"themeMode":"dark","discard":"' + 'x'.repeat(5 * 1024 * 1024) + '"}',
})) {
  test('legacy import fails closed · ' + name, t => {
    const { legacy, store } = setup(t);
    writeFileSync(legacy, invalid);
    assert.equal(store.read().legacy, 'damaged');
    assert.equal(store.read().warning, false);
    assert.equal(store.reviewMigration(4).source, 'damaged');
    assert.throws(() => migrate(store, true), issue('legacy'));
    assert.deepEqual(migrate(store, false), { ...initial(), migration: 'dismissed' });
    assert.equal(readFileSync(legacy, 'utf8'), invalid);
  });
}

test('a well-formed old profile with an invalid exclusion never falls back to less restrictive rules', t => {
  const { legacy, store } = setup(t);
  writeFileSync(legacy, '{"privacyRules":["Private.exe","bad/path.exe"]}');
  writeFileSync(legacy + '.bak', '{"privacyRules":[]}');
  assert.equal(store.read().legacy, 'damaged');
  assert.throws(() => migrate(store, true), issue('legacy'));
});

test('ambiguous legacy objects never substitute an older backup or another account', t => {
  const { folder, legacy, vault } = setup(t);
  const alternate = legacy + '.second';
  writeFileSync(alternate, '{"themeMode":"light","privacyRules":[]}');
  const store = new Store(folder, [legacy, alternate], vault);
  for (const ambiguous of [
    '{"privacyRules":["Private.exe"],"privacyRules":[]}',
    '{"privacyRules":["Private.exe"],"\\u0070rivacyRules" \r\n\t: []}',
    '{"themeMode":"light","_secure":{"values":{"streamKey":"synthetic","stream\\u004bey":null}}}',
    '{"privacyRules":[],"nested":[{"🚀":1,"\\uD83D\\uDE80":2}]}',
    '{"themeMode":"dark","nested":{"__proto__":true,"__proto__":false}}',
    '{"themeMode":"dark","deep":' + '['.repeat(512) + '0' + ']'.repeat(512) + '}',
    '{"themeMode":"dark","wide":[' + '0,'.repeat(65_536) + '0]}',
  ]) {
    for (const [first, backup] of [[ambiguous, '{"privacyRules":[]}'], ['{', ambiguous]] as const) {
      writeFileSync(legacy, first);
      writeFileSync(legacy + '.bak', backup);
      const view = store.read();
      assert.equal(view.legacy, 'damaged');
      assert.equal(view.warning, false);
      assert.equal(store.reviewMigration(4).source, 'damaged');
      assert.deepEqual(view.priorFeatures, []);
      assert.throws(() => migrate(store, true), issue('legacy'));
      assert.equal(readFileSync(legacy, 'utf8'), first);
      assert.equal(readFileSync(legacy + '.bak', 'utf8'), backup);
    }
  }
  assert.throws(() => readdirSync(folder), { code: 'ENOENT' });
});

test('legacy names are scoped to each object and punctuation inside strings is data', t => {
  const { legacy, store } = setup(t);
  const value = {
    privacyRules: ['Private.exe'], themeMode: 'light',
    nested: [
      { privacyRules: [], '"\\}]': '","privacyRules":[]}' },
      { privacyRules: [], '"\\}]': 'end\\' },
    ],
    other: { privacyRules: ['Ignored.exe'] },
  };
  writeFileSync(legacy, '\uFEFF' + JSON.stringify(value).replace('"privacyRules"', '"\\u0070rivacyRules"'));
  assert.equal(store.read().warning, false);
  assert.deepEqual(migrate(store, true), {
    ...initial(), excluded: ['Private.exe'], prefs: { ...DEFAULTS, theme: 'light' }, migration: 'imported',
  });
});

test('migration preserves current exclusions, vault binding and update preference', t => {
  const { legacy, store } = setup(t);
  const goal: Profile = { ...paired, prefs: { ...paired.prefs, channel: 'beta', reduced: true } };
  store.write(goal);
  writeFileSync(legacy, JSON.stringify({
    themeMode: 'light', reportInterval: 60, privacyRules: ['private.exe', 'Second.exe'],
    serverUrlProd: 'https://other.example', deviceKey: 'synthetic-old-key', updateChannel: 'nightly',
  }));
  assert.deepEqual(migrate(store, true), {
    ...goal, prefs: { ...goal.prefs, theme: 'light', interval: 60 },
    excluded: ['Private.exe', 'Second.exe'], migration: 'imported',
  });
});

test('migration cannot silently discard an existing exclusion when the combined set is too large', t => {
  const { legacy, store } = setup(t);
  store.write(paired);
  writeFileSync(legacy, JSON.stringify({ privacyRules: Array.from({ length: 64 }, (_, n) => n + '.exe') }));
  assert.equal(store.reviewMigration(4).added.length,64);
  assert.throws(() => migrate(store, true), issue('legacy'));
  assert.deepEqual(store.read().profile, paired);
});

test('vault-backed device identity round-trips and is bound to the normalized destination', t => {
  const { primary, folder, store, vault } = setup(t);
  store.write({ ...paired, endpoint: 'https://DEVICE.example:443/' });
  assert.deepEqual(new Store(folder, [], vault).read().profile, paired);
  const raw = readFileSync(primary, 'utf8');
  assert.doesNotMatch(raw, /synthetic-device-key/);
  writeFileSync(primary, raw.replace('https://device.example', 'https://changed.example'));
  const tampered = new Store(folder, [], vault).read();
  assert.equal(tampered.profile.key, null);
  assert.equal(tampered.warning, true);
  assert.equal(tampered.locked, true);
});

test('read failure or a locked vault cannot overwrite the saved profile', t => {
  const { folder, store, primary } = setup(t);
  store.write(paired);
  const raw = readFileSync(primary, 'utf8');
  const unavailable = new Store(folder, [], null);
  assert.equal(unavailable.read().profile.key, null);
  assert.equal(unavailable.read().warning, true);
  assert.equal(unavailable.read().locked, true);
  assert.throws(() => unavailable.write(paired), issue('secret'));
  const broken = new Store(folder, [], { encrypt: () => Buffer.from('opaque'), decrypt: () => 'wrong' });
  assert.throws(() => broken.write(paired), issue('secret'));
  assert.equal(readFileSync(primary, 'utf8'), raw);
  assert.deepEqual(store.read().profile, paired);
});

test('explicit forget works without vault access and does not leave credentials in any fallback', t => {
  const { folder, store, primary, backup } = setup(t);
  store.write(paired);
  new Store(folder, [], null).write({ ...paired, key: null });
  assert.equal(store.read().profile.key, null);
  assert.equal(store.read().locked, false);
  assert.equal(JSON.parse(readFileSync(primary, 'utf8')).protectedKey, null);
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).protectedKey, null);
  assert.deepEqual(readdirSync(folder).sort(), ['profile.v1.json', 'profile.v1.json.bak']);
  writeFileSync(primary, '{broken');
  assert.equal(store.read().profile.key, null);
  assert.equal(store.read().warning, true);
  assert.equal(readFileSync(primary, 'utf8'), '{broken');
});

test('a stale or injected backup never supplies a credential and is never passed to the vault', t => {
  const { folder, primary, backup, store } = setup(t);
  store.write(paired);
  writeFileSync(backup, readFileSync(primary));
  writeFileSync(primary, 'null');
  let vaultCalls = 0;
  const forbidden = (): never => { vaultCalls += 1; throw new Error(); };
  const readout = new Store(folder, [], { encrypt: forbidden, decrypt: forbidden }).read();
  assert.equal(vaultCalls, 0);
  assert.equal(readout.profile.key, null);
  assert.equal(readout.profile.prefs.theme, 'dark');
  assert.equal(readout.warning, true);
});

test('non-UTF-8 profile bytes block replacement while a truncated UTF-8 file permits explicit recovery', t => {
  for (const fallback of [false, true]) {
    const { folder, primary, backup, store, vault } = setup(t);
    store.write(paired);
    const good = readFileSync(primary);
    const bad = Buffer.from([0x7b, 0xff]);
    writeFileSync(primary, fallback ? '{' : bad);
    writeFileSync(backup, fallback ? bad : good);
    const expected = fallback ? initial() : { ...paired, key: null };
    assert.throws(() => store.checkPairing(expected), issue('storage'));
    assert.throws(() => store.write(expected), issue('storage'));
    const view = store.read();
    assert.equal(view.storageBlocked, true);
    assert.equal(view.warning, true);
    assert.deepEqual(view.profile, expected);
    assert.throws(() => migrate(store, false), issue('storage'));
    assert.deepEqual(readFileSync(primary), fallback ? Buffer.from('{') : bad);
    assert.deepEqual(readFileSync(backup), fallback ? bad : good);

    writeFileSync(primary, '{');
    writeFileSync(backup, good);
    assert.throws(() => store.write(initial()), issue('storage'));
    const reopened = new Store(folder, [], vault);
    assert.equal(reopened.read().storageBlocked, false);
    assert.deepEqual(migrate(reopened, false), { ...paired, endpoint:'', key:null, migration:'dismissed' });
    assert.equal(JSON.parse(readFileSync(backup, 'utf8')).protectedKey, null);
  }
});

test('duplicate primary members never authorize a credential or permit overwriting either copy', t => {
  const { folder, primary, backup, store } = setup(t);
  store.write(paired);
  const raw = readFileSync(primary, 'utf8');
  writeFileSync(backup, raw);
  let vaultCalls = 0;
  const forbidden = (): never => { vaultCalls++; throw new Error(); };
  for (const ambiguous of [
    raw.replace('{', '{"version":2,'),
    raw.replace('{', '{"\\u0065ndpoint":"https://other.example",'),
    raw.replace('{', '{"excluded":[],'),
    raw.replace('{', '{"protectedKey":null,'),
    raw.replace(/}\s*$/, ',"protected\\u004bey":null}'),
    raw.replace('"prefs":{', '"prefs":{"th\\u0065me":"light",'),
  ]) {
    assert.notEqual(ambiguous, raw);
    writeFileSync(primary, ambiguous);
    const reader = new Store(folder, [], { encrypt: forbidden, decrypt: forbidden });
    const view = reader.read();
    assert.equal(view.storageBlocked, true);
    assert.equal(view.warning, true);
    assert.deepEqual(view.profile, { ...paired, key: null });
    assert.throws(() => reader.checkPairing(view.profile), issue('storage'));
    assert.throws(() => reader.write(initial()), issue('storage'));
    assert.throws(() => migrate(reader, false), issue('storage'));
    assert.equal(readFileSync(primary, 'utf8'), ambiguous);
    assert.equal(readFileSync(backup, 'utf8'), raw);
    assert.equal(vaultCalls, 0);
  }
});

test('an ambiguous backup blocks writes and pairing even if it changed after a clean read', t => {
  const { primary, backup, store } = setup(t);
  store.write(initial());
  const expected = store.read().profile;
  store.checkPairing(expected);
  const before = readFileSync(primary, 'utf8');
  const ambiguous = before.replace('{', '{"excluded":["Private.exe"],');
  writeFileSync(backup, ambiguous);
  assert.throws(() => store.checkPairing(expected), issue('storage'));
  assert.throws(() => store.write(paired), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), before);
  assert.equal(readFileSync(backup, 'utf8'), ambiguous);
  writeFileSync(primary, '{"version":');
  const view = store.read();
  assert.equal(view.storageBlocked, true);
  assert.equal(view.warning, true);
  assert.deepEqual(view.profile, initial());
});

test('invalid preferences, transport settings and extra approval fields fail before touching storage', t => {
  const { store, folder } = setup(t);
  for (const invalid of [
    { ...paired, endpoint: 'http://external.example' },
    { ...paired, prefs: { ...DEFAULTS, interval: 0 } },
    { ...paired, excluded: ['bad/path.exe'] },
    { ...paired, excluded: ['Foo.exe', 'foo.exe'] },
    { ...paired, enableScreenshot: true },
  ]) {
    assert.throws(() => store.write(invalid as Profile), issue('storage'));
  }
  assert.throws(() => store.write({ ...paired, key: 'bad\nkey' }), issue('secret'));
  assert.throws(() => readdirSync(folder), { code: 'ENOENT' });
});

test('write errors surface cleanly and cannot remove a previous working primary', t => {
  const { primary, backup, store, folder } = setup(t);
  store.write(paired);
  const original = readFileSync(primary, 'utf8');
  mkdirSync(backup);
  assert.throws(() => store.write(initial()), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), original);
  assert.equal(readdirSync(folder).some(name => name.endsWith('.tmp')), false);
  assert.deepEqual(store.read().profile, paired);
});

test('damaged current and fallback files are left untouched by read', t => {
  const { folder, primary, backup, store } = setup(t);
  mkdirSync(folder);
  writeFileSync(primary, '{"version":99,"secret":"synthetic"}');
  writeFileSync(backup, 'not JSON');
  assert.deepEqual(store.read(), { profile: initial(), legacy: 'none', priorFeatures: [], warning: true, storageBlocked: true, locked: false });
  assert.throws(() => store.checkPairing(initial()), issue('storage'));
  assert.equal(readFileSync(backup, 'utf8'), 'not JSON');
  assert.match(readFileSync(primary, 'utf8'), /"version":99/);
});

test('an encrypted profile that cannot be opened is not forgotten by a migration choice', t => {
  const { store, folder, primary, legacy } = setup(t);
  writeFileSync(legacy, '{"themeMode":"system"}');
  store.write(paired);
  const before = readFileSync(primary, 'utf8');
  const locked = new Store(folder, [legacy], null);
  assert.throws(() => migrate(locked, true), issue('secret'));
  assert.throws(() => migrate(locked, false), issue('secret'));
  assert.equal(readFileSync(primary, 'utf8'), before);
});

test('the previous settings backup retains newly added exclusions without ever retaining authority', t => {
  const { store, primary } = setup(t);
  store.write(paired);
  store.write({ ...paired, prefs: { ...paired.prefs, theme: 'light' }, excluded: ['Private.exe', 'Mail.exe'] });
  writeFileSync(primary, '{');
  const readout = store.read();
  assert.equal(readout.profile.key, null);
  assert.equal(readout.profile.prefs.theme, 'dark');
  assert.deepEqual(readout.profile.excluded, ['Private.exe', 'Mail.exe']);
  assert.equal(readout.warning, true);
});

test('declining or forgetting cannot leave a malformed backup containing a stale protected key', t => {
  const { store, primary, backup } = setup(t);
  store.write(paired);
  const stale = JSON.parse(readFileSync(primary, 'utf8'));
  stale.prefs = null;
  writeFileSync(primary, 'invalid');
  writeFileSync(backup, JSON.stringify(stale));
  store.write(initial());
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).protectedKey, null);
  assert.equal(store.read().profile.key, null);
});

test('a newer schema is never downgraded or replaced by a rollback client', t => {
  const { store, folder, primary } = setup(t);
  mkdirSync(folder);
  const future = '{"version":2,"options":{"unknown":true}}';
  writeFileSync(primary, future);
  assert.equal(store.read().warning, true);
  assert.throws(() => store.write(initial()), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), future);
});

test('preflight never adopts a different profile or decrypts a replacement key', t => {
  const { store, folder, primary } = setup(t);
  const expected = { ...paired, key: null };
  store.write(expected);
  assert.throws(() => store.checkPairing(initial()), issue('storage'));
  store.checkPairing(expected);
  store.write(paired);
  const bytes = readFileSync(primary);
  const forbidden = () => assert.fail('preflight must not open the vault');
  const reader = new Store(folder, [], { encrypt: forbidden, decrypt: forbidden });
  assert.throws(() => reader.checkPairing(expected), issue('storage'));
  assert.deepEqual(readFileSync(primary), bytes);
  assert.equal(reader.storageBlocked, false);
});

test('Windows read-only targets block preflight only while the attribute is set',
  { skip: process.platform !== 'win32' }, t => {
    const { store, primary, backup } = setup(t);
    store.write(initial());
    store.write(initial());
    for (const target of [primary, backup]) {
      chmodSync(target, 0o400);
      try { assert.throws(() => store.checkPairing(initial()), issue('storage')); }
      finally { chmodSync(target, 0o600); }
      store.checkPairing(initial());
    }
  });

test('a storage path collision cannot mutate a legacy file even on explicit dismissal', t => {
  const { folder, primary } = setup(t);
  mkdirSync(folder);
  const original = '{"themeMode":"dark"}';
  writeFileSync(primary, original);
  const store = new Store(folder, [primary], null);
  assert.throws(() => store.checkPairing(initial()), issue('storage'));
  assert.throws(() => migrate(store, false), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), original);
});

test('a parent directory alias cannot redirect a dismissal onto a damaged legacy original', t => {
  const { folder, primary } = setup(t);
  const alias = folder + '-alias';
  mkdirSync(folder);
  symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(primary, '{');
  const store = new Store(folder, [join(alias, 'profile.v1.json')], null);
  assert.equal(store.reviewMigration(2).source, 'damaged');
  assert.throws(() => migrate(store, false), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), '{');
  assert.deepEqual(readdirSync(folder), ['profile.v1.json']);
});

test('storage errors and vault exceptions never expose platform text or secret values', t => {
  const { folder } = setup(t);
  const fail = (): never => { throw new Error('synthetic-private-content'); };
  const store = new Store(folder, [], { encrypt: fail, decrypt: fail });
  assert.throws(() => store.write(paired), (error: unknown) =>
    issue('secret')(error) && !/synthetic-private-content|synthetic-device-key/.test(String(error)));
});

test('a vault adapter returning the original plaintext is rejected', t => {
  const { folder } = setup(t);
  const store = new Store(folder, [], {
    encrypt: value => Buffer.from(value),
    decrypt: bytes => bytes.toString(),
  });
  assert.throws(() => store.write(paired), issue('secret'));
});

test('malformed consent inputs cannot trigger legacy import', t => {
  const { store, legacy } = setup(t);
  writeFileSync(legacy, '{"themeMode":"dark"}');
  assert.throws(() => migrate(store, 'false' as unknown as boolean), issue('legacy'));
  assert.equal(store.read().legacy, 'available');
});

test('a malformed primary cannot launder a locked credential through the preferences backup', t => {
  const { store, primary } = setup(t);
  store.write(initial());
  store.write(paired);
  const data = JSON.parse(readFileSync(primary, 'utf8'));
  data.excluded = 'invalid';
  writeFileSync(primary, JSON.stringify(data));
  assert.equal(store.read().profile.key, null);
  assert.equal(store.read().locked, true);
  assert.equal(store.read().warning, true);
  assert.throws(() => migrate(store, false), issue('secret'));
  store.write(initial());
  assert.equal(store.read().locked, false);
});

test('forgetting an unusable key preserves independent v1 exclusions without trusting damaged settings', t => {
  for (const damage of ['theme', 'origin']) {
    const { store, folder, primary, backup } = setup(t);
    store.write(paired);
    const raw = JSON.parse(readFileSync(primary, 'utf8'));
    if (damage === 'theme') raw.prefs.theme = 'future';
    else raw.endpoint = 'http://invalid.example';
    writeFileSync(primary, JSON.stringify(raw));
    const saved = readFileSync(primary);
    const reader = new Store(folder, [], null);
    const view = reader.read();
    assert.ok(view.warning && view.locked && !view.storageBlocked);
    assert.deepEqual(view.profile, { ...initial(), endpoint:'', excluded: paired.excluded });
    assert.throws(() => migrate(reader, false), issue('secret'));
    assert.throws(() => reader.checkPairing(view.profile), issue('storage'));
    assert.throws(() => reader.write(initial()), issue('storage'));
    assert.deepEqual(readFileSync(primary), saved);
    reader.write(view.profile);
    for (const path of [primary, backup]) {
      const clean = JSON.parse(readFileSync(path, 'utf8'));
      assert.deepEqual(clean.excluded, paired.excluded);
      assert.equal(clean.protectedKey, null);
    }
    assert.equal(reader.read().locked, false);
  }
});

test('repair merges only fallback rules and never resurrects a later intentional deletion', t => {
  const { store, primary, backup } = setup(t);
  store.write({ ...paired, key: null });
  const raw = JSON.parse(readFileSync(primary, 'utf8'));
  const longest = '😀'.repeat(62) + '.exe';
  raw.excluded.push('É.exe');
  const saved = { ...raw, excluded: ['private.EXE', 'é.EXE', '第二.exe', longest] };
  writeFileSync(backup, JSON.stringify(saved));
  raw.prefs.theme = 'future';
  writeFileSync(primary, JSON.stringify(raw));
  const view = store.read();
  assert.ok(view.warning && !view.locked && !view.storageBlocked);
  assert.deepEqual(view.profile.excluded, ['Private.exe', 'É.exe', '第二.exe', longest]);
  assert.throws(() => store.checkPairing({ ...view.profile, excluded: [] }), issue('storage'));
  store.checkPairing(view.profile);
  store.write(view.profile);
  store.write({ ...view.profile, excluded: [] });
  assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).excluded, []);
  writeFileSync(backup, JSON.stringify(saved));
  assert.deepEqual(store.read().profile.excluded, []);
  store.write(initial());
  assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).excluded, []);
});

test('a valid JSON document with a foreign root must not be replaced as a truncation', t => {
  for (const copy of ['primary','backup'] as const) {
    const { store, primary, backup } = setup(t);
    store.write(initial());
    const target = copy === 'primary' ? primary : backup;
    const document = '[{"excluded":["Private.exe"]}]';
    writeFileSync(target, document);
    assert.ok(store.read().storageBlocked);
    assert.throws(() => store.write(initial()), issue('storage'));
    assert.equal(readFileSync(target, 'utf8'),document);
  }
});

test('unknown settings or unrecoverable lists keep the original files intact', t => {
  for (const damage of ['root', 'preference', 'invalid rule', 'invisible rule', 'long rule', 'overflow']) {
    const { store, primary, backup } = setup(t);
    store.write(paired);
    const raw = JSON.parse(readFileSync(primary, 'utf8'));
    const older = { ...raw, excluded: Array.from({ length: 64 }, (_, n) => n + '.exe') };
    writeFileSync(backup, JSON.stringify(older));
    if (damage === 'root') raw.next = true;
    if (damage === 'preference') raw.prefs.next = true;
    if (damage === 'invalid rule') raw.excluded.push('bad/path.exe');
    if (damage === 'invisible rule') raw.excluded.push('Notes\u200b.exe');
    if (damage === 'long rule') raw.excluded.push('😀'.repeat(62) + 'a.exe');
    if (damage === 'overflow') raw.prefs.theme = 'future';
    writeFileSync(primary, JSON.stringify(raw));
    const before = [readFileSync(primary), readFileSync(backup)];
    const view = store.read();
    assert.ok(view.warning && view.storageBlocked && view.locked);
    assert.equal(view.profile.key, null);
    assert.throws(() => store.write(view.profile), issue('storage'));
    assert.throws(() => migrate(store, false), issue('storage'));
    assert.deepEqual([readFileSync(primary), readFileSync(backup)], before);
  }
});

test('future settings in a backup block replacement without overriding the healthy primary', t => {
  const { store, primary, backup } = setup(t);
  store.write(initial());
  const good = readFileSync(primary, 'utf8');
  const newer = JSON.parse(good);
  newer.prefs.future = true;
  newer.excluded = ['Old.exe'];
  writeFileSync(backup, JSON.stringify(newer));
  const view = store.read();
  assert.ok(view.storageBlocked && view.warning);
  assert.deepEqual(view.profile, initial());
  assert.throws(() => store.write(view.profile), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), good);
  assert.equal(readFileSync(backup, 'utf8'), JSON.stringify(newer));
});

test('a stale recovery cannot replace a new primary or changed backup', t => {
  for (const target of ['primary', 'backup']) {
    const { store, primary, backup } = setup(t);
    store.write(paired);
    const raw = JSON.parse(readFileSync(primary, 'utf8'));
    writeFileSync(backup, JSON.stringify({ ...raw, protectedKey: null }));
    raw.prefs.theme = 'future';
    writeFileSync(primary, JSON.stringify(raw));
    const view = store.read();
    const file = target === 'primary' ? primary : backup;
    const changed = JSON.parse(readFileSync(file, 'utf8'));
    changed.excluded.push('Recent.exe');
    writeFileSync(file, JSON.stringify(changed));
    const before = [readFileSync(primary), readFileSync(backup)];
    assert.throws(() => store.write(view.profile), issue('storage'));
    assert.throws(() => migrate(store, false), issue('storage'));
    assert.throws(() => store.write(view.profile), issue('storage'));
    assert.deepEqual([readFileSync(primary), readFileSync(backup)], before);
  }
});

test('a primary changed during staging is never replaced by the pending edit', t => {
  const { store, primary, backup } = setup(t);
  store.write(paired);
  store.write(paired);
  const original = store.read().profile;
  const changed = JSON.parse(readFileSync(primary, 'utf8'));
  changed.excluded.push('Recent.exe');
  const next = JSON.stringify(changed);
  let checks = 0;
  assert.throws(() => store.write({ ...original, excluded: [] }, () => {
    if (++checks === 1) writeFileSync(primary, next);
  }), issue('storage'));
  assert.equal(readFileSync(primary, 'utf8'), next);
  assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).excluded, paired.excluded);
});

for (const damaged of [false, true]) {
  test('failed primary replacement preserves recovery exclusions · ' + (damaged ? 'backup source' : 'current source'), t => {
    const { store, primary, backup, folder } = setup(t);
    store.write(paired);
    store.write(paired);
    if (damaged) {
      // Even an injected old backup must be sanitized on the recovery path.
      writeFileSync(backup, readFileSync(primary));
      writeFileSync(primary, 'invalid');
    }
    const before = readFileSync(primary);
    const attempt = () => assert.throws(() => store.write(initial()), issue('storage'));
    if (process.platform === 'win32' && process.arch === 'x64') {
      // Keep read access, deny FILE_SHARE_DELETE only for the temporary
      // synthetic primary. Both backup renames must still be possible.
      const kernel = (require('koffi') as typeof import('koffi')).load('kernel32.dll');
      const open = kernel.func('CreateFileW', 'uintptr_t',
        ['str16', 'uint32_t', 'uint32_t', 'void *', 'uint32_t', 'uint32_t', 'uintptr_t']);
      const close = kernel.func('CloseHandle', 'int32_t', ['uintptr_t']);
      const handle = open(primary, 0x80000000, 1, null, 3, 0x80, 0);
      assert.notEqual(BigInt.asIntN(64, BigInt(handle)), -1n);
      try { attempt(); } finally { assert.equal(close(handle), 1); }
    } else {
      const fs: typeof import('node:fs') = require('node:fs');
      const rename = fs.renameSync;
      const blocked = t.mock.method(fs, 'renameSync', (source: string, target: string) => {
        if (target === primary) throw new Error('synthetic lock');
        rename(source, target);
      });
      try { attempt(); } finally { blocked.mock.restore(); }
    }
    assert.deepEqual(readFileSync(primary), before);
    assert.deepEqual(store.read().profile.excluded, paired.excluded);
    assert.equal(store.read().warning, damaged);
    assert.equal(store.read().profile.key, damaged ? null : paired.key);
    const recovery = JSON.parse(readFileSync(backup, 'utf8'));
    assert.deepEqual(recovery.excluded, paired.excluded);
    assert.equal(recovery.protectedKey, null);
    assert.deepEqual(readdirSync(folder).sort(), ['profile.v1.json', 'profile.v1.json.bak']);

    store.write(initial());
    assert.deepEqual(store.read().profile, initial());
    assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).excluded, []);
  });
}

for (const fallback of [false,true]) {
  test('unreadable at startup, readable on write · ' + (fallback ? 'backup' : 'primary'), t => {
    const {store,primary,backup,folder,legacy,vault} = setup(t);
    store.write(paired);
    store.write(paired);
    if (fallback) writeFileSync(primary,'{');
    const before = [readFileSync(primary),readFileSync(backup)];
    const fs: typeof import('node:fs') = require('node:fs');
    const original = fs.openSync;
    const fail = t.mock.method(fs,'openSync',(path: string,flags: string)=>{
      if (path === (fallback ? backup : primary)) throw new Error('synthetic temporary access failure');
      return original(path,flags);
    });
    const view = store.read();
    fail.mock.restore();
    assert.equal(view.warning,true);
    assert.equal(view.storageBlocked,true);
    assert.throws(()=>store.checkPairing(view.profile),issue('storage'));
    assert.equal(view.profile.key,null);
    view.profile.prefs.theme='light';
    assert.throws(()=>store.write(view.profile),issue('storage'));
    assert.throws(()=>migrate(store, false),issue('storage'));
    assert.equal(store.read().warning,true);
    assert.deepEqual([readFileSync(primary),readFileSync(backup)],before);
    const reopened = new Store(folder,[legacy],vault).read();
    assert.deepEqual(reopened.profile.excluded,paired.excluded);
    assert.equal(reopened.profile.key,fallback ? null : paired.key);
  });
}

test('cancellation before either file replacement never commits credentials or narrows the fallback rules', t => {
  for (const when of [1, 2]) {
    const { store, folder, primary, backup } = setup(t);
    const previous = { ...initial(), excluded: ['Private.exe'] };
    store.write(previous);
    store.write(previous);
    const original = readFileSync(primary);
    let calls = 0;
    assert.throws(() => store.write({ ...paired, excluded: [] }, () => {
      if (++calls === when) throw new Fault('cancelled');
    }), issue('cancelled'));
    assert.equal(calls, when);
    assert.deepEqual(readFileSync(primary), original);
    assert.deepEqual(store.read().profile, previous);
    assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).excluded, previous.excluded);
    assert.deepEqual(readdirSync(folder).sort(), ['profile.v1.json', 'profile.v1.json.bak']);
  }
  const { store, folder } = setup(t);
  assert.throws(() => store.write(paired, () => { throw new Fault('stale'); }), issue('stale'));
  assert.deepEqual(readdirSync(folder), []);
});

test('recover preferences and filters without promoting a backup destination on import', t => {
  const { folder,store,primary,backup,legacy,vault } = setup(t);
  store.write(paired);
  // Older backups can contain an earlier service, and even a copied key.
  writeFileSync(backup,readFileSync(primary));
  writeFileSync(primary,'{');
  writeFileSync(legacy,JSON.stringify({ themeMode:'light', privacyRules:['Second.exe'] }));
  const recovered = new Store(folder,[legacy],vault);
  assert.equal(recovered.read().profile.endpoint,'');
  const imported = migrate(recovered,true);
  assert.equal(imported.endpoint,'');
  assert.equal(imported.prefs.theme,'light');
  assert.deepEqual(imported.excluded,['Private.exe','Second.exe']);
  for (const file of [primary,backup]) {
    const saved = JSON.parse(readFileSync(file,'utf8'));
    assert.equal(saved.endpoint,'');
    assert.equal(saved.protectedKey,null);
    assert.deepEqual(saved.excluded,imported.excluded);
  }
  const reopened = new Store(folder,[legacy],vault);
  assert.deepEqual(reopened.read().profile,imported);
  reopened.checkPairing(imported);
});

test('blank destinations are valid only without credentials', t => {
  const { folder,store,primary,vault } = setup(t);
  assert.throws(() => store.write({ ...paired, endpoint:'' }), issue('storage'));
  store.write(paired);
  const changed = JSON.parse(readFileSync(primary,'utf8'));
  changed.endpoint = '';
  writeFileSync(primary,JSON.stringify(changed));
  const before = readFileSync(primary);
  const reopened = new Store(folder,[],vault);
  const view = reopened.read();
  assert.ok(view.locked && view.warning && !view.profile.key);
  assert.deepEqual(view.profile.excluded,paired.excluded);
  assert.throws(() => reopened.checkPairing(view.profile), issue('storage'));
  assert.throws(() => migrate(reopened,true), issue('secret'));
  assert.deepEqual(readFileSync(primary),before);
});
