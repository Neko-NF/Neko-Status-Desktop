const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWriteJson, readResilientJson } = require('../../src/main/resilient-json-store');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-config-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'neko-config.json');
}

function failOnce(t, method, target, code) {
  const original = fs[method];
  let failed = false;
  t.mock.method(fs, method, (...args) => {
    if (!failed && args[0] === target) {
      failed = true;
      throw Object.assign(new Error('private error detail'), { code });
    }
    return original(...args);
  });
}

test('missing files allow first-run writes and recovery of an existing backup', t => {
  const file = fixture(t);
  assert.equal(readResilientJson(file).source, 'missing');
  atomicWriteJson(file, { version: 1 });
  fs.renameSync(file, file + '.bak');
  assert.equal(readResilientJson(file).source, 'backup');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);
});

test('invalid UTF-8 is corrupt even inside a JSON string, an encoded replacement character is valid', t => {
  const file = fixture(t);
  const invalid = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  fs.writeFileSync(file, invalid);
  const result = readResilientJson(file);
  assert.equal(result.source, 'corrupt');
  assert.equal(result.isolated.length, 1);
  assert.deepEqual(fs.readFileSync(result.isolated[0]), invalid);
  fs.writeFileSync(file, JSON.stringify({ name: '\ufffd' }));
  assert.equal(readResilientJson(file).source, 'primary');
});

for (const primary of ['valid', 'missing', 'corrupt']) {
  test('I/O failure preserves both files with a ' + primary + ' primary', t => {
    const file = fixture(t);
    if (primary !== 'missing') fs.writeFileSync(file, primary === 'valid' ? '{"a":1}' : '{bad');
    fs.writeFileSync(file + '.bak', '{"a":0}');
    const snapshot = () => fs.readdirSync(path.dirname(file)).map(name =>
      [name, fs.readFileSync(path.join(path.dirname(file), name), 'utf8')]);
    const before = snapshot();
    failOnce(t, 'readFileSync', primary === 'valid' ? file : file + '.bak', primary === 'valid' ? 'EBUSY' : 'EIO');
    const result = readResilientJson(file);
    assert.equal(result.source, 'unreadable');
    assert.equal(result.value, null);
    assert.deepEqual(result.isolated, []);
    assert.doesNotMatch(result.warning, /private error detail/);
    assert.deepEqual(snapshot(), before);
  });
}

test('a failed restore does not quarantine a readable backup', t => {
  const file = fixture(t);
  fs.writeFileSync(file, '{bad');
  fs.writeFileSync(file + '.bak', '{"a":0}');
  t.mock.method(fs, 'renameSync', () => { throw new Error('file is busy'); }, { times: 1 });
  assert.equal(readResilientJson(file).source, 'unreadable');
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), '{"a":0}');
  assert.equal(readResilientJson(file).source, 'backup');
});

test('only errors decoding successfully read bytes can mark a file as corrupt', t => {
  const file = fixture(t);
  fs.writeFileSync(file, '{"a":1}');
  t.mock.method(fs, 'readFileSync', () => { throw new SyntaxError('reader failure'); }, { times: 1 });
  assert.equal(readResilientJson(file).source, 'unreadable');
  assert.equal(readResilientJson(file).source, 'primary');
});

for (const method of ['readFileSync', 'copyFileSync']) {
  test('atomic write stops on ' + method + ' failure while protecting the old primary', t => {
    const file = fixture(t);
    fs.writeFileSync(file, '{"a":1}');
    fs.writeFileSync(file + '.bak', '{"a":0}');
    failOnce(t, method, file, 'EACCES');
    assert.throws(() => atomicWriteJson(file, { a: 2 }));
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), '{"a":0}');
    assert.equal(fs.readdirSync(path.dirname(file)).length, 2);
  });
}

test('atomic config writes validate data and keep a recoverable backup', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-config-test-'));
  const filePath = path.join(directory, 'neko-config.json');
  try {
    atomicWriteJson(filePath, { version: 1, value: 'first' });
    atomicWriteJson(filePath, { version: 1, value: 'second' });
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { version: 1, value: 'second' });
    assert.deepEqual(JSON.parse(fs.readFileSync(`${filePath}.bak`, 'utf8')), { version: 1, value: 'first' });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('corrupt primary restores backup and corrupt primary plus backup are isolated', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-config-recovery-'));
  const filePath = path.join(directory, 'neko-config.json');
  try {
    fs.writeFileSync(filePath, '{broken', 'utf8');
    fs.writeFileSync(`${filePath}.bak`, JSON.stringify({ value: 'backup' }), 'utf8');
    const restored = readResilientJson(filePath);
    assert.equal(restored.source, 'backup');
    assert.equal(restored.value.value, 'backup');

    fs.writeFileSync(filePath, '{broken-again', 'utf8');
    fs.writeFileSync(`${filePath}.bak`, '{also-broken', 'utf8');
    const isolated = readResilientJson(filePath);
    assert.equal(isolated.source, 'corrupt');
    assert.equal(isolated.value, null);
    assert.equal(isolated.isolated.length, 2);
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
