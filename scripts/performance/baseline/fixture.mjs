// Per-round service double. No upstreams, request traces or persisted data.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY, FINGERPRINT, PING, REPORT, META, EXIT, check, allowedReport, allowedMeta, allowedExit } from './policy.cjs';

export async function startFixture() {
  const counts = { reports: 0, confirmed: 0, images: 0, exits: 0, metricProbes: 0,
    authorizations: 0, metadata: 0, unexpected: 0 };
  let offline = false;
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    const reply = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      check(req.headers.host === '127.0.0.1:' + server.address().port);
      const auth = req.headers.authorization === 'Bearer ' + KEY;
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        check((size += chunk.length) <= 8192);
        chunks.push(chunk);
      }
      if (req.method === 'GET' && size === 0) {
        if (req.url === '/counts') return reply(counts);
        if (req.url === PING) {
          counts.metricProbes++;
          return reply({ success: true });
        }
        // A second candidate may perform its own preflight. The reference
        // client never needs to pair or log in to run this workload.
        check(auth && /^\/api\/device\/validate\?fingerprint=[\da-f]{64}$/i.test(req.url));
        counts.authorizations++;
        if (offline) return req.socket.destroy();
        return reply({ success: true, valid: true, fingerprintMatch: true });
      }
      check(req.method === 'POST');
      const bytes = Buffer.concat(chunks);
      if (req.url === META) {
        check(allowedMeta(JSON.parse(bytes)));
        counts.metadata++;
        return reply({ success: true });
      }
      check(auth);
      if (req.url === EXIT) {
        const data = JSON.parse(bytes);
        check(allowedExit(data));
        counts.exits++;
        return reply({ success: true, eventId: data.eventId });
      }
      check(req.url === REPORT);
      counts.reports++;
      const form = await new Response(bytes, { headers: { 'Content-Type': req.headers['content-type'] ?? '' } }).formData();
      if (form.has('screenshot') || form.has('file')) counts.images++;
      check([...form].length === 1 && typeof form.get('data') === 'string');
      const report = JSON.parse(form.get('data'));
      check(allowedReport(report) && [FINGERPRINT, ''].includes(report.deviceFingerprint));
      if (offline) return req.socket.destroy();
      counts.confirmed++;
      return reply({ success: true, screenshot: { uploaded: false, error: null } });
    } catch {
      counts.unexpected++;
      if (!res.destroyed && !res.headersSent) reply({ success: false }, 400);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port, counts,
    setOffline(value) { offline = value; },
    close() { return new Promise(done => { server.close(done); server.closeAllConnections(); }); } };
}

async function cli() {
  const fixture = await startFixture();
  try {
    console.log(fixture.origin);
    for await (const command of createInterface({ input: process.stdin })) {
      if (command === 'quit') break;
      if (command === 'offline' || command === 'online') fixture.setOffline(command === 'offline');
      else check(command === 'counts');
      console.log(JSON.stringify(fixture.counts));
    }
    if (fixture.counts.unexpected) process.exitCode = 1;
  } finally {
    // The parent can wait for our process before it releases the pipe.
    process.stdin.destroy();
    await fixture.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await cli(); } catch { process.exitCode = 1; }
}
