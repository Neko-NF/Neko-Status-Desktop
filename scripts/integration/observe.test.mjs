import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { observe } from './observe.mjs';

async function fixture(t, callback) {
  const upstream = createServer(callback);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const proxy = await observe(upstream.address().port, { conflict: 'other', key: 'own', unbound: 'new' });
  t.after(async () => {
    await proxy.close();
    await new Promise(ok => { upstream.close(ok); upstream.closeAllConnections(); });
  });
  return (path, method = 'POST', auth = 'own') => fetch(proxy.origin + path, {
    method, headers: { Authorization: 'Bearer ' + auth, 'X-Private': 'never forwarded' },
    body: method === 'GET' ? null : 'sample',
  }).then(async response => ({ status: response.status, body: await response.text(), counts: { ...proxy.counts } }));
}

test('observer routes only fixture operations to its own fixed upstream', async t => {
  let calls = 0;
  const probe = await fixture(t, (req, res) => {
    ++calls;
    assert.equal(req.headers['x-private'], undefined);
    assert.equal(req.headers.authorization, 'Bearer own');
    const pieces = [];
    req.on('data', b => pieces.push(b));
    req.on('end', () => {
      assert.equal(Buffer.concat(pieces).toString(), 'sample');
      res.end('{"success":true}');
    });
  });
  for (const route of ['/api/admin', '/api/auth/login?test', '/api/device/validate?key=wrong', '/api/v2/status/report/fake']) {
    assert.equal((await probe(route)).status, 404);
  }
  assert.equal((await probe('/api/v2/status/report', 'GET')).status, 404);
  assert.equal(calls, 0);
  const ok = await probe('/api/auth/login');
  assert.equal(calls, 1);
  assert.equal(ok.body, '{"success":true}');
  assert.equal(ok.counts.logins, 1);
});

test('counter distinguishes report acceptance, stored image and a later plain report', async t => {
  const responses = [
    [500, '{"success":true}'], [200, '<html>'], [200, '{"success":false}'],
    [200, '{"success":true,"screenshot":{"uploaded":false,"error":"incomplete","size":50}}'],
    [200, '{"success":true,"screenshot":{"uploaded":true,"size":120}}'],
    [200, '{"success":true,"screenshot":{"uploaded":false,"size":null}}'],
  ];
  const probe = await fixture(t, (_, res) => {
    const [code, body] = responses.shift();
    res.writeHead(code).end(body);
  });
  for (const [n, reports, images, laterPlain] of [[1,0,0,0],[2,0,0,0],[3,0,0,0],[4,1,0,0],[5,2,1,0],[6,3,1,1]]) {
    const { counts } = await probe('/api/v2/status/report');
    assert.deepEqual([counts.reports, counts.images, counts.laterPlain], [reports, images, laterPlain], 'response ' + n);
  }
});

test('observer detects conflict separately from explicit takeover', async t => {
  const probe = await fixture(t, (req, res) => {
    if (req.method === 'POST') res.end('{"success":true,"takeover":{"occurred":true}}');
    else res.writeHead(403).end('{"valid":true,"errorCode":"KEY_REVOKED"}');
  });
  const path = '/api/device/validate?fingerprint=' + 'a'.repeat(64);
  assert.equal((await probe(path, 'GET', 'other')).counts.conflicting, 1);
  assert.equal((await probe('/api/v2/status/report')).counts.takeovers, 1);
});

test('the Next preload drops npm version probes before dispatch and disables redirects', () => {
  const preload = fileURLToPath(new URL('./local-fetch.cjs', import.meta.url));
  const code = `const assert = require('node:assert/strict');
    let n = 0;
    globalThis.fetch = (_input, opts) => { n++; assert.equal(opts.redirect, 'error'); };
    require(process.argv[1]);
    (async () => {
      await assert.rejects(fetch('https://registry.npmjs.org/-/package/next/dist-tags'));
      await assert.rejects(fetch('http://localhost.example'));
      await fetch('http://127.0.0.1:3000/api/health');
      assert.equal(n, 1);
    })().catch(() => { process.exitCode = 1; });`;
  const result = spawnSync(process.execPath, ['-e', code, preload]);
  assert.equal(result.status, 0);
});
