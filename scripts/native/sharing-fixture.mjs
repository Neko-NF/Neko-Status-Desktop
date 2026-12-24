// Private IPC fixture for sharing-check.ps1. A command arms one UI action.
// All other requests fail closed, including auto-retries and late requests.
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../tests/next/server.mjs';

const reportFields = 'appName appVersion batteryLevel clientVersion deviceFingerprint deviceKey isCharging packageName runtimeSessionId screenStatus status';
const exitFields = 'clientVersion eventId eventType occurredAt reason runtimeSessionId source';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const shape = (value, names) => value && Object.keys(value).sort().join(' ') === names;

function requireState(ok) {
  if (!ok) throw new Error('Unexpected fixture state');
}

// Exported for local loopback tests. No configurable bind address, port,
// callback, credential, forwarding, response data or log file.
export async function startSharingFixture(mode) {
  requireState(mode === 'paused' || mode === 'active');
  const paused = mode === 'paused';
  const plan = paused
    ? ['deny', 'validate', 'pair', 'validate', 'share', 'validate', 'post',
      'validate', 'drop', 'retry', 'validate', 'post', 'resume', 'validate', 'post', 'finish']
    : ['pair', 'validate', 'share', 'validate', 'post', 'exit', 'lifecycle', 'finish'];
  let validations = 0, reports = 0, session, version, lostAt, retryMs = 0;
  let failed = false;

  const server = await startServer({
    // The shared fixture destroys the socket *after* decoding the second
    // complete report. Its preflight and the first receipt both succeed.
    scenarios: paused ? ['success', 'drop'] : [],
    onRequest({ method, route, auth, data, image, fields }) {
      try {
        requireState(!failed && auth === 'Bearer ' + server.key);
        const expected = plan.shift();
        if (expected === 'validate') {
          requireState(method === 'GET' && route === '/api/device/validate' && shape(data, ''));
          if (lostAt !== undefined) {
            // Session::failure starts at 5000 ms with at most 10% jitter.
            // An automatic retry cannot be used to claim the button worked.
            const elapsed = performance.now() - lostAt;
            requireState(elapsed >= 0 && elapsed < 4500);
            retryMs = Math.floor(elapsed);
            lostAt = undefined;
          }
          validations++;
          return;
        }
        requireState(method === 'POST');
        if (expected === 'lifecycle') {
          requireState(route === '/api/v2/status/lifecycle' && shape(data, exitFields) &&
            data.eventType === 'client_exit' && data.reason === 'user_requested' &&
            data.source === 'window_close' && data.runtimeSessionId === session &&
            data.clientVersion === version && uuid.test(data.eventId) &&
            data.eventId !== session && Number.isFinite(Date.parse(data.occurredAt)));
          return;
        }
        requireState((expected === 'post' || expected === 'drop') &&
          route === '/api/v2/status/report' && !image && fields.length === 1 && fields[0] === 'data');
        requireState(shape(data, reportFields) && data.deviceKey === server.key &&
          data.deviceFingerprint === '' && data.appName === '隐身模式' && data.packageName === '' &&
          data.screenStatus === 'on' && ['online', 'away'].includes(data.status) &&
          Number.isInteger(data.batteryLevel) && data.batteryLevel >= 0 && data.batteryLevel <= 100 &&
          typeof data.isCharging === 'boolean' && uuid.test(data.runtimeSessionId) &&
          typeof data.clientVersion === 'string' && data.clientVersion.length > 0 &&
          data.appVersion === data.clientVersion);
        session ??= data.runtimeSessionId;
        version ??= data.clientVersion;
        requireState(session === data.runtimeSessionId && version === data.clientVersion);
        reports++;
        if (expected === 'drop') lostAt = performance.now();
      } catch {
        failed = true;
        throw new Error('Rejected local exchange');
      }
    },
  });

  function command(action) {
    requireState(!failed && plan.length);
    if (action !== 'counts') {
      requireState(['deny', 'pair', 'share', 'retry', 'resume', 'exit', 'finish'].includes(action));
      requireState(plan.shift() === action);
      if (action === 'deny' || action === 'pair') server.setConflict(action === 'deny');
    }
    const counts = server.counts;
    // An invalid multipart body can fail before the onRequest callback.
    requireState(!counts.images && counts.reports === reports);
    if (action === 'finish') {
      requireState(validations === (paused ? 6 : 2) && reports === (paused ? 4 : 1) &&
        counts.confirmed === (paused ? 3 : 1) && counts.exits === (paused ? 0 : 1));
    }
    return { validations, reports, confirmed: counts.confirmed, images: counts.images,
      exits: counts.exits, retryMs };
  }

  return { origin: server.origin, command, close: server.close };
}

async function cli() {
  requireState(process.platform === 'win32' && process.arch === 'x64' &&
    process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    Number(process.versions.node.split('.')[0]) >= 22 && !process.stdin.isTTY && !process.stdout.isTTY);
  const fixture = await startSharingFixture(process.argv[2]);
  try {
    console.log(fixture.origin);
    for await (const action of createInterface({ input: process.stdin })) {
      console.log(JSON.stringify(fixture.command(action)));
      if (action === 'finish') return;
    }
    throw new Error('Incomplete fixture');
  } finally {
    process.stdin.destroy();
    await fixture.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await cli(); } catch { process.exitCode = 1; }
}
