// Linux lab only. All database and upload state lives in a new private directory.
// Neither the fixture nor its test child consumes any user database URL.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { observe } from './observe.mjs';
import { random, seed } from './fixture.mjs';

const commit = '1d1303e3d6e12f9e059f58ad296c8f060de29916';
const source = process.env.NEKO_SERVICE_SRC;
const maria = resolve(process.env.NEKO_MARIA_PREFIX ?? '/usr');
const command = process.argv.slice(3);
const node = process.execPath;
const jobs = new Set();
let stage = 'arguments', interrupted = false;

function check(condition) {
  if (!condition || interrupted) throw new Error('fixture failure');
}

function launch(binary, args, cwd, env, input, timeout = 0) {
  check(!interrupted);
  const child = spawn(binary, args, { cwd, env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const stop = (signal = 'SIGTERM') => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, signal); } catch { /* exited during the signal */ }
    }
  };
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const timer = timeout && setTimeout(() => stop('SIGKILL'), timeout);
  const done = new Promise(resolve => {
    child.once('error', () => resolve(-1));
    child.once('close', code => resolve(code));
  }).finally(() => { clearTimeout(timer); jobs.delete(job); });
  const job = { done, stop };
  jobs.add(job);
  return job;
}

async function run(binary, args, cwd, env, input, timeout = 120_000) {
  check(await launch(binary, args, cwd, env, input, timeout).done === 0);
}

async function ready(job, probe) {
  for (let n = 0; n < 100 && jobs.has(job) && !interrupted; ++n) {
    try {
      if (await probe()) return;
    } catch { /* startup in progress */ }
    await delay(150);
  }
  check(false);
}

async function allocatePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(ok => server.close(ok));
  return port;
}

async function startMaria(directory, env) {
  const data = join(directory, 'data');
  const socket = join(directory, 'db.sock');
  check(Buffer.byteLength(socket) < 100);
  await mkdir(data, { mode: 0o700 });
  const user = userInfo().username;
  check(/^[a-zA-Z0-9_.-]+$/.test(user));
  const flags = ['--no-defaults', '--basedir=' + maria, '--datadir=' + data, '--skip-name-resolve',
    '--skip-networking', '--innodb-buffer-pool-size=32M', '--innodb-log-file-size=8M'];
  const dbEnv = { ...env, USER: user,
    LD_LIBRARY_PATH: join(maria, 'lib/x86_64-linux-gnu') + (env.LD_LIBRARY_PATH ? ':' + env.LD_LIBRARY_PATH : '') };
  stage = 'mariadb-install-db';
  await run(join(maria, 'bin/mariadb-install-db'), [...flags, '--skip-test-db',
    '--auth-root-authentication-method=socket', '--auth-root-socket-user=' + user], directory, dbEnv);
  stage = 'socket';
  const job = launch(join(maria, 'sbin/mariadbd'), [...flags, '--socket=' + socket,
    '--pid-file=' + join(directory, 'db.pid'), '--secure-file-priv=' + data,
    '--local-infile=0', '--max-connections=24', '--performance-schema=0'], directory, dbEnv);
  const query = sql => run(join(maria, 'bin/mariadb'), ['--no-defaults', '--protocol=socket',
    '--socket=' + socket, '--user=' + user], directory, dbEnv, sql, 5000);
  await ready(job, () => query('SELECT 1;').then(() => true));
  const password = random(24);
  stage = 'new database';
  await query(`CREATE DATABASE fixture CHARACTER SET utf8mb4;
    CREATE USER 'neko_test'@'localhost' IDENTIFIED BY '${password}';
    GRANT ALL PRIVILEGES ON fixture.* TO 'neko_test'@'localhost';`);
  return `mysql://neko_test:${password}@localhost:3306/fixture?socket=${encodeURIComponent(socket)}&connection_limit=3`;
}

async function startNext(directory, env, db) {
  stage = 'next webpack';
  const port = await allocatePort();
  const origin = 'http://127.0.0.1:' + port;
  const preload = fileURLToPath(new URL('./local-fetch.cjs', import.meta.url));
  const next = launch(node, ['node_modules/next/dist/bin/next', 'dev', '--webpack', '-H', '127.0.0.1', '-p', String(port)],
    directory, { ...env, NODE_ENV: 'development', NODE_OPTIONS: '--require=' + JSON.stringify(preload),
      PUBLIC_ORIGIN: origin, JWT_SECRET: random(32), DATABASE_URL: db });
  await ready(next, async () => {
    const r = await fetch(origin + '/api/health/ready', { signal: AbortSignal.timeout(12_000), redirect: 'error' });
    return r.ok && (await r.json())?.data?.dependencies?.database === 'ready';
  });
  // Compile each actual route before timeout-sensitive client tests. No user
  // identifiers, valid login, mutation or upload is sent during warm-up.
  stage = 'warmup';
  for (const path of ['auth/login', 'auth/device-key', 'auth/logout', 'device/validate', 'v2/status/report', 'v2/status/lifecycle']) {
    const r = await fetch(origin + '/api/' + path, { method: 'OPTIONS', signal: AbortSignal.timeout(16_000), redirect: 'error' });
    check(r.ok || r.status === 405);
    await r.body?.cancel();
  }
  return port;
}

async function execute() {
  check(process.platform === 'linux' && process.getuid() !== 0 && source && command.length && process.argv[2] === '--');
  process.umask(0o077);
  const dir = await mkdtemp(join(tmpdir(), 'neko-live-'));
  const root = join(dir, 'server');
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8',
    NEXT_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' };
  if (process.env.LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH;
  const interrupt = () => { interrupted = true; for (const job of jobs) job.stop(); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let fixture, proxy;
  try {
    stage = 'git archive';
    await mkdir(root, { mode: 0o700 });
    await run('git', ['-C', resolve(source), 'archive', '--format=tar', '-o', join(dir, 'source.tar'), commit], dir, env);
    await run('tar', ['xf', join(dir, 'source.tar'), '--no-same-owner'], root, env);

    // Use only the lockfile in the pinned archive. Disable package scripts.
    stage = 'npm ci';
    const installEnv = { ...env, npm_config_cache: join(userInfo().homedir, '.npm') };
    for (const key of ['HTTPS_PROXY','HTTP_PROXY','NO_PROXY','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE']) {
      if (process.env[key]) installEnv[key] = process.env[key];
    }
    await run('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--ignore-scripts'], root, installEnv, null, 300_000);
    stage = 'prisma generate';
    await run(node, ['node_modules/prisma/build/index.js', 'generate'], root, installEnv);
    const db = await startMaria(dir, env);
    stage = 'prisma db push';
    await run(node, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], root, { ...env, DATABASE_URL: db });
    stage = 'synthetic identities';
    fixture = await seed(root, db);
    const port = await startNext(root, env, db);
    stage = 'observer';
    proxy = await observe(port, fixture.values);
    console.log('[live] Ready on loopback • Next.js webpack • Prisma • MariaDB socket');
    stage = 'client test';
    // Keep client toolchain paths, never pass a DB URL or service signing key.
    const testEnv = { ...env, NEKO_LIVE: JSON.stringify({ origin: proxy.origin, ...fixture.values }) };
    for (const key of ['RUSTUP_HOME','CARGO_HOME','CARGO_TARGET_DIR']) {
      if (process.env[key]) testEnv[key] = process.env[key];
    }
    const code = await launch(command[0], command.slice(1), process.cwd(), testEnv, null, 180_000).done;
    console.log('[live] HTTP', JSON.stringify(proxy.counts));
    check(code === 0);
    stage = 'database assertions';
    const results = await fixture.verify(proxy.counts);
    console.log('[live] Persisted', JSON.stringify(results));
    check(Object.values(results).every(Boolean));
  } finally {
    const pending = [...jobs];
    for (const job of pending) job.stop();
    const force = setTimeout(() => { for (const job of pending) job.stop('SIGKILL'); }, 5000);
    await Promise.allSettled([proxy?.close(), fixture?.close(), ...pending.map(job => job.done)]);
    clearTimeout(force);
    // Only the private directory allocated above is eligible for removal.
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    console.log('[live] Removed the temporary runtime and database.');
  }
}

try {
  await execute();
} catch {
  // Never print exception details, command lines or traces containing credentials.
  console.error('[live] Failed during ' + stage + '.');
  process.exitCode = 1;
}
