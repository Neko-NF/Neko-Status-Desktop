'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

async function stub(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const filename = require.resolve('../../src/main/api-service');
  const module = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    require: name => name === './config-store' ? { getServerUrl: () => url } : createRequire(filename)(name),
    module, fetch, URL, URLSearchParams, Buffer, FormData, Blob, AbortSignal, console,
  }, { filename });
  return module.exports;
}

test('a report is a single multipart request, not a redirected credential or an HTML receipt', async t => {
  const requests = [];
  const responses = [
    [307, 'redirect'], [200, 'html'], [200, { success: false }], [200, {}], [200, { success: true }],
  ];
  const api = await stub(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ body, path: req.url, auth: req.headers.authorization });
    const [status, response] = responses.shift() || [500, 'unexpected'];
    res.writeHead(status, { location: '/wrong', 'Content-Type': response === 'html' ? 'text/html' : 'application/json' });
    res.end(JSON.stringify(response));
  });
  const send = () => api.reportStatusV2({ deviceKey: 'fixture', appName: '隐身模式', status: 'online' });
  for (let i = 0; i < 4; i++) await assert.rejects(send);
  assert.equal((await send()).success, true);
  assert.equal(requests.length, 5);
  for (const req of requests) {
    assert.equal(req.path, '/api/v2/status/report');
    assert.equal(req.auth, 'Bearer fixture');
    assert.match(req.body, /name="data"/);
    assert.match(req.body, /"deviceKey":"fixture"/);
    assert.doesNotMatch(req.body, /name="(screenshot|file)"/);
  }
});

test('cancellation interrupts a pending HTTP request without waiting for the application timeout', { timeout: 3500 }, async t => {
  const received = Promise.withResolvers();
  const api = await stub(t, () => received.resolve());
  const cancel = new AbortController();
  const request = api.reportStatusV2({ deviceKey: 'fixture', signal: cancel.signal });
  await received.promise;
  cancel.abort();
  await assert.rejects(request, { name: 'AbortError' });
});

test('a failed connectivity probe never falls through to the status endpoint', async t => {
  const paths = [];
  const api = await stub(t, req => {
    paths.push(req.method + ' ' + req.url);
    req.socket.destroy();
  });
  assert.equal((await api.testConnection()).ok, false);
  assert.deepEqual(paths, ['GET /api/v1/auth/ping']);
});

test('a missing legacy ping must fall back to a positive health envelope, never arbitrary HTML', async t => {
  const paths = [];
  const responses = [
    [404, null], [200, { success: true, data: { status: 'alive' } }],
    [404, null], [200, { success: true, data: { status: 'offline' } }],
    [500, null], [200, null], [200, { success: true }],
  ];
  const api = await stub(t, (req, res) => {
    paths.push(req.url);
    const [code, json] = responses.shift();
    res.writeHead(code, { 'Content-Type': json ? 'application/json' : 'text/html' });
    res.end(json ? JSON.stringify(json) : '<html>unrelated</html>');
  });
  for (const expected of [true, false, false, false, true]) assert.equal((await api.testConnection()).ok, expected);
  assert.deepEqual(paths, ['/api/v1/auth/ping','/api/health','/api/v1/auth/ping','/api/health',
    '/api/v1/auth/ping','/api/v1/auth/ping','/api/v1/auth/ping']);
});
