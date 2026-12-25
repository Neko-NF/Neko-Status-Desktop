// A loopback counter in front of the actual Next.js routes. No static server,
// forwarding targets supplied by clients, request logs, or credential files.
import { createServer, request as forward } from 'node:http';
import { once } from 'node:events';

const paths = new Set([
  '/api/auth/login', '/api/auth/device-key', '/api/auth/logout',
  '/api/v2/status/report', '/api/v2/status/lifecycle',
]);
const validate = /^\/api\/device\/validate(?:\?fingerprint=[a-f0-9]{64})?$/i;

export async function observe(port, fixture) {
  const counts = { paired: 0, conflicting: 0, unbound: 0, logins: 0, exchanges: 0,
    logouts: 0, reports: 0, images: 0, laterPlain: 0, exits: 0, takeovers: 0 };
  const server = createServer({ requestTimeout: 25_000 }, (req, res) => {
    const url = req.url;
    const allowed = req.method === 'GET' ? validate.test(url) : req.method === 'POST' && paths.has(url);
    if (!allowed || req.headers.host !== '127.0.0.1:' + server.address().port) {
      res.writeHead(404).end();
      return;
    }
    const headers = {};
    for (const h of ['authorization', 'content-type', 'content-length', 'accept']) {
      if (req.headers[h] !== undefined) headers[h] = req.headers[h];
    }
    const upstream = forward({ hostname: '127.0.0.1', port, method: req.method, path: url, headers }, reply => {
      const data = [];
      let size = 0;
      reply.on('data', chunk => {
        if ((size += chunk.length) > 128 * 1024) return reply.destroy();
        data.push(chunk);
      });
      reply.on('aborted', () => res.destroy());
      reply.on('end', () => {
        const body = Buffer.concat(data);
        let value;
        try { value = JSON.parse(body); } catch { /* Return the original bytes. */ }
        if (value?.takeover?.occurred) ++counts.takeovers;
        if (validate.test(url)) {
          if (headers.authorization === 'Bearer ' + fixture.conflict &&
              (value?.errorCode === 'KEY_REVOKED' || value?.warning === 'KEY_BOUND_TO_OTHER_DEVICE')) ++counts.conflicting;
          if (value?.valid === true && reply.statusCode === 200) {
            if (headers.authorization === 'Bearer ' + fixture.key) ++counts.paired;
            if (headers.authorization === 'Bearer ' + fixture.unbound) ++counts.unbound;
          }
        } else if (reply.statusCode === 200 && value?.success === true) {
          if (url === '/api/auth/login') ++counts.logins;
          if (url === '/api/auth/device-key') ++counts.exchanges;
          if (url === '/api/auth/logout') ++counts.logouts;
          if (url === '/api/v2/status/lifecycle') ++counts.exits;
          if (url === '/api/v2/status/report') {
            ++counts.reports;
            if (value.screenshot?.uploaded && !value.screenshot.error) ++counts.images;
            if (counts.images && value.screenshot?.uploaded === false && value.screenshot.size == null) ++counts.laterPlain;
          }
        }
        res.writeHead(reply.statusCode, reply.headers).end(body);
      });
    });
    upstream.setTimeout(20_000, () => upstream.destroy());
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { counts, origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
