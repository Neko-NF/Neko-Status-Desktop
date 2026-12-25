// The observer sees counts only. The fixture listens inside the test's private
// network namespace. Do not add request bodies, paths or application logs.
import { createInterface } from 'node:readline';
import { startServer } from '../../../tests/next/server.mjs';

const calls = { metricProbes: 0, authorizations: 0, metadata: 0 };
const server = await startServer({ onRequest({ method, route, data }) {
  if (route === '/api/v2/status/report') {
    // Common workload: no application data or screen capture.
    if (data.packageName || data.music || !['', '隐身模式'].includes(data.appName)) {
      throw new Error('unexpected payload');
    }
  }
  if (method === 'GET' && route === '/api/v1/auth/ping') calls.metricProbes++;
  if (method === 'GET' && route === '/api/device/validate') calls.authorizations++;
  if (method === 'POST' && route === '/api/device/meta') calls.metadata++;
} });
console.log(server.origin);
for await (const command of createInterface({ input: process.stdin })) {
  if (command === 'quit') break;
  if (command === 'offline') server.setOffline(true);
  if (command === 'online') server.setOffline(false);
  console.log(JSON.stringify({ ...server.counts, ...calls }));
}
await server.close();
