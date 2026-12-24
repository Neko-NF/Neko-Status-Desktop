// Local-only protocol double. It never proxies requests or writes their contents.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';

export async function startServer({ port = 0, latency = 0, onRequest = () => {}, scenarios = [] } = {}) {
  const counts = { reports: 0, confirmed: 0, images: 0, exits: 0 };
  const key = 'neko-test-only';
  let offline = false, conflict = false;
  const server = createServer({ requestTimeout: 8000 }, async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const route = url.pathname;
    const auth = request.headers.authorization;
    const json = (value, status = 200, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
      response.end(JSON.stringify(value));
    };
    try {
      if (!/^127\.0\.0\.1:\d+$/.test(request.headers.host ?? '')) return json({}, 400);
      if (request.method === 'GET' && route === '/counts') return json(counts);
      const bytes = [];
      let length = 0;
      for await (const part of request) {
        if ((length += part.length) > 6 * 1024 * 1024) return json({}, 413);
        bytes.push(part);
      }
      const body = Buffer.concat(bytes);
      const received = { method: request.method, route, auth };
      if (route === '/api/v2/status/report' && request.method === 'POST') {
        counts.reports++;
        const multipart = await new Response(body, { headers: { 'Content-Type': request.headers['content-type'] ?? '' } }).formData();
        const data = JSON.parse(multipart.get('data'));
        const image = multipart.get('screenshot');
        if (image) counts.images++;
        onRequest({ ...received, data, image, fields: [...multipart.keys()] });
        if (auth !== 'Bearer ' + key || data.deviceKey !== key) return json({ code: 'KEY_REVOKED' }, 403);
        if (offline) return request.socket.destroy();
        const scenario = scenarios.shift() ?? 'success';
        if (latency) await new Promise(done => setTimeout(done, latency));
        if (response.destroyed) return;
        if (scenario === 'drop') return request.socket.destroy();
        if (scenario === 'gateway') return json({ success: false }, 503);
        if (scenario === 'redirect') return json({}, 307, { Location: '/other' });
        if (scenario === 'refused') return json({ success: false });
        if (scenario === 'empty') return json({});
        if (scenario === 'expired') return json({ code: 'KEY_REVOKED' }, 403);
        if (scenario === 'limited') return json({}, 429, { 'Retry-After': '30' });
        if (scenario === 'html') return json({ success: true }, 200, { 'Content-Type': 'text/html' });
        if (scenario === 'hang') return;
        counts.confirmed++;
        if (scenario === 'no-image-receipt') return json({ success: true });
        if (scenario === 'image-error') return json({ success: true, screenshot: { uploaded: true, error: 'Database update failed' } });
        if (scenario === 'image-refused') return json({ success: true, screenshot: { uploaded: false, error: 'File write failed' } });
        return json({ success: true, screenshot: { uploaded: !!image, error: null } });
      }
      const data = body.length ? JSON.parse(body) : {};
      onRequest({ ...received, data });
      if (route === '/api/device/validate' && request.method === 'GET') {
        if (offline) return request.socket.destroy();
        if (auth !== 'Bearer ' + key) return json({ success: true, valid: false, errorCode: 'KEY_NOT_FOUND' });
        if (!url.searchParams.get('fingerprint')) return json({ success: true, valid: true, warning: 'KEY_BOUND_TO_OTHER_DEVICE' });
        if (conflict) return json({ success: false, valid: true, errorCode: 'KEY_REVOKED' }, 403);
        return json({ success: true, valid: true, fingerprintMatch: true });
      }
      if (route === '/api/auth/login' && request.method === 'POST') {
        if (data.username !== 'fixture' || data.password !== 'synthetic') return json({ success: false }, 401);
        return json({ success: true, accessToken: 'test-access', refreshToken: 'test-refresh', user: { id: 1 } });
      }
      if (route === '/api/auth/device-key' && auth === 'Bearer test-access' && request.method === 'POST') {
        return json({ success: true, deviceKey: key });
      }
      if (route === '/api/auth/logout' && data.refreshToken === 'test-refresh') return json({ success: true });
      if (route === '/api/v2/status/lifecycle' && auth === 'Bearer ' + key && data.eventType === 'client_exit') {
        counts.exits++;
        return json({ success: true, eventId: data.eventId });
      }
      return json({ success: false }, 404);
    } catch {
      if (!response.headersSent && !response.destroyed) json({ success: false }, 400);
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port, counts, key,
    setConflict: value => { conflict = value; },
    setOffline: value => { offline = value; },
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); }),
  };
}

async function cli() {
  const port = Number(process.argv[2] || 9393);
  const server = await startServer({ port });
  console.log('Neko fixture • ' + server.origin + ' • GET /counts • device key neko-test-only');
  console.log('Type offline, online, counts or quit.');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async value => {
    switch (value.trim()) {
      case 'offline': server.setOffline(true); break;
      case 'online': server.setOffline(false); break;
      case 'counts': console.log(JSON.stringify(server.counts)); break;
      case 'quit': await server.close(); process.exit(0);
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve('tests/next/server.mjs')) void cli();
