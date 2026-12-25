// Private counterpart of baseline/fixture.mjs. Neither port nor requests
// leave the direct parent/child pipe. Both versions use the same counter keys.
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../../tests/next/server.mjs';

const fields = 'deviceKey deviceFingerprint clientVersion appVersion runtimeSessionId appName packageName status batteryLevel isCharging screenStatus'.split(' ');
const lifecycle = 'eventId eventType reason source runtimeSessionId occurredAt clientVersion'.split(' ');

function expect(ok) {
  if (!ok) throw new Error('Rejected exchange');
}
function shape(object, keys) {
  return !!object && typeof object === 'object' && Object.keys(object).length === keys.length
    && keys.every(k => Object.hasOwn(object, k));
}

export async function startFixture() {
  const extra = { metricProbes: 0, authorizations: 0, metadata: 0, unexpected: 0 };
  let seen = 0;
  const server = await startServer({ onRequest({ method, route, auth, data, image, fields: parts }) {
    if (route === '/api/v2/status/report' && method === 'POST') seen++;
    try {
      expect(auth === 'Bearer ' + server.key);
      if (route === '/api/device/validate' && method === 'GET') {
        extra.authorizations++;
      } else if (route === '/api/v2/status/report' && method === 'POST') {
        expect(!image && parts.length === 1 && parts[0] === 'data');
        expect(shape(data, fields) && data.deviceKey === server.key && data.deviceFingerprint === ''
          && data.appName === '隐身模式' && data.packageName === '' && data.screenStatus === 'on'
          && ['online','away'].includes(data.status) && typeof data.isCharging === 'boolean'
          && Number.isInteger(data.batteryLevel) && data.batteryLevel >= 0 && data.batteryLevel <= 100);
      } else {
        expect(route === '/api/v2/status/lifecycle' && method === 'POST' && shape(data, lifecycle)
          && data.eventType === 'client_exit' && data.reason === 'user_requested');
      }
    } catch {
      extra.unexpected++;
      throw new Error('Rejected exchange');
    }
  } });
  return { origin: server.origin, close: server.close, setOffline: server.setOffline,
    counts: () => ({ ...server.counts, ...extra,
      unexpected: extra.unexpected + Math.max(0, server.counts.reports - seen) }) };
}

async function cli() {
  const service = await startFixture();
  try {
    console.log(service.origin);
    for await (const command of createInterface({ input: process.stdin })) {
      if (command === 'quit') break;
      if (command === 'online' || command === 'offline') service.setOffline(command === 'offline');
      else expect(command === 'counts');
      console.log(JSON.stringify(service.counts()));
    }
  } finally {
    process.stdin.destroy();
    await service.close();
    if (service.counts().unexpected) process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await cli(); } catch { process.exitCode = 1; }
}
