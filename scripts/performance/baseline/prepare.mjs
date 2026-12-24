// Build only from a disposable, locked checkout. Do not install, sign or
// publish the application and do not run its original entry point here.
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { check, workload, localFetch, isolateInputs, allowedSampler, KEY } from './policy.cjs';
import { startFixture } from './fixture.mjs';

export const revision = '83349259253ccdaaab290e7cbca887b918c30f71';
const digest = 'e2f210c8bc51dc9238295fc72ecf3ea189415a3829db13d5dad20b4217b4cda5';
const here = dirname(fileURLToPath(import.meta.url));
const sha = data => createHash('sha256').update(data);
const injected = ['entry.cjs', 'policy.cjs'];

// Compare the actual inputs, including untracked additions. Works with a
// git archive as well as a shallow checkout with autocrlf enabled.
export function verifySource(root) {
  const files = [];
  function collect(relative) {
    const name = join(root, relative);
    const info = lstatSync(name);
    if (info.isDirectory()) {
      for (const child of readdirSync(name)) collect(relative + '/' + child);
    } else {
      check(info.isFile());
      files.push(relative);
    }
  }
  for (const item of ['src', 'assets', 'package.json', 'package-lock.json']) collect(item);
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const bytes = readFileSync(join(root, name));
    const source = /\.(png|ico)$/.test(name) ? bytes : bytes.toString('utf8').replaceAll('\r\n', '\n');
    hash.update(name + '\0').update(sha(source).digest());
  }
  check(hash.digest('hex') === digest);
}

// Only after the source hash matches. Exercise the pinned wire encoder
// with fake dependencies, no Electron, filesystem, OS or real credentials.
async function checkContract(root) {
  const system = readFileSync(join(root, 'src/main/system-utils.js'), 'utf8');
  const scripts = [...system.matchAll(/const (?:script|netScript) = `([^`]*)`\.trim\(\);/g)];
  const admitted = scripts.filter(([, code]) => allowedSampler('powershell',
    ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-Command', code.trim().replaceAll('\r\n', '\n')]));
  check(admitted.length === 2 && admitted.some(([, code]) => code.includes('Win32_Battery')) &&
    admitted.some(([, code]) => code.includes('Get-NetAdapterStatistics')));
  const fixture = await startFixture();
  try {
    const module = { exports: {} };
    const store = { getServerUrl: () => fixture.origin, get: () => undefined };
    const modules = { './config-store': store, './report-recovery-policy': {}, os: { hostname: () => 'Fixture' } };
    runInNewContext(readFileSync(join(root, 'src/main/api-service.js'), 'utf8'), {
      module, AbortSignal, URL, FormData, Blob,
      fetch: localFetch(workload(fixture.origin, 'common'), fetch),
      require(name) { check(Object.hasOwn(modules, name)); return modules[name]; },
    }, { timeout: 3000 });
    const api = module.exports;
    isolateInputs({ root, store, api, system: {}, identity: {} });
    const clientVersion = JSON.parse(readFileSync(join(root, 'package.json'))).version;
    const runtimeSessionId = randomUUID(), eventId = randomUUID();
    check((await api.testConnection()).ok);
    check((await api.reportStatusV2({ deviceKey: KEY, runtimeSessionId, clientVersion })).success);
    const reply = await api.reportLifecycleEvent(KEY, { runtimeSessionId, eventId, clientVersion,
      source: 'window_close', reason: 'user_requested', eventType: 'client_exit', occurredAt: new Date().toISOString() });
    const { reports, confirmed, images, exits, metricProbes, unexpected } = fixture.counts;
    check(reply.success && reply.eventId === eventId && reports === 1 && confirmed === 1 &&
      exits === 1 && metricProbes === 1 && !images && !unexpected);
  } finally { await fixture.close(); }
}

// electron-builder 25 appends extraResources passed as option overrides.
// Give it an explicit file so the disabled helper is actually excluded.
export function buildConfig(base, electronDist, electronVersion) {
  return { ...base, directories: { ...base.directories, app: '.' },
    electronDist, electronVersion, npmRebuild: false, extraMetadata: { main: 'src/main/entry.cjs' },
    extraResources: base.extraResources.filter(file => ['app_icon.ico', 'app_icon.png'].includes(file.to)) };
}

let stage = 'arguments';
async function checkInputs(root) {
  stage = 'pinned inputs';
  verifySource(root);
  stage = 'pinned request format or sampler allowlist';
  await checkContract(root);
  console.log('Isolated baseline preflight passed', revision);
}

async function prepare(root) {
  stage = 'hosted environment';
  const { RUNNER_OS, RUNNER_ENVIRONMENT, GITHUB_ACTIONS } = process.env;
  check(process.platform === 'win32' && process.arch === 'x64' &&
    RUNNER_OS === 'Windows' && RUNNER_ENVIRONMENT === 'github-hosted' && GITHUB_ACTIONS === 'true');
  check(!process.env.CSC_LINK && !process.env.WIN_CSC_LINK);
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  stage = 'source tree or existing output';
  check(root !== resolve(here, '../../..') && !existsSync(join(root, 'dist')));
  await checkInputs(root);
  stage = 'pinned npm ci installation';
  const require = createRequire(join(root, 'package.json'));
  const lock = require('./package-lock.json').packages;
  const installed = require('./node_modules/.package-lock.json').packages;
  for (const [name, item] of Object.entries(lock)) {
    if (!name || (item.dev && !['node_modules/electron', 'node_modules/electron-builder', 'node_modules/@electron/asar'].includes(name))) continue;
    if (item.optional && !installed[name]) continue;
    check(installed[name]?.integrity === item.integrity &&
      require('./' + name + '/package.json').version === item.version);
  }
  const electronDist = join(root, 'node_modules/electron/dist');
  check(existsSync(join(electronDist, 'electron.exe')));
  const { build, Platform, Arch } = require('electron-builder');
  const { extractFile } = require('@electron/asar');
  const staged = [];
  try {
    stage = 'isolated staging';
    for (const file of injected) {
      const to = join(root, 'src/main', file);
      copyFileSync(join(here, file), to, constants.COPYFILE_EXCL);
      staged.push(to);
    }
    // Keep the packaged main/renderer and discard the disabled helper.
    const config = join(root, 'baseline-builder.json');
    const options = buildConfig(require('./package.json').build, electronDist, lock['node_modules/electron'].version);
    writeFileSync(config, JSON.stringify(options), { flag: 'wx' });
    staged.push(config);
    stage = 'Windows dir packaging';
    await build({ projectDir: root, targets: Platform.WINDOWS.createTarget(['dir'], Arch.x64), publish: 'never',
      config });
    stage = 'packaged entry or resources';
    const output = join(root, 'dist/win-unpacked');
    const asar = join(output, 'resources/app.asar');
    check(existsSync(join(output, 'NekoStatus.exe')) && !existsSync(join(output, 'resources/NekoPresenceAgent.exe')));
    check(JSON.parse(extractFile(asar, 'package.json')).main === 'src/main/entry.cjs');
    for (const file of [...injected, 'main.js', 'status-service.js']) {
      check(extractFile(asar, join('src/main', file)).equals(readFileSync(join(root, 'src/main', file))));
    }
    console.log('Isolated baseline', revision, 'ASAR SHA-256', sha(readFileSync(asar)).digest('hex'));
  } finally {
    // Only remove the exact files that this invocation created.
    for (const file of staged) unlinkSync(file);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length === 4 && process.argv[2] === '--check') await checkInputs(resolve(process.argv[3]));
    else {
      check(process.argv.length === 3);
      await prepare(resolve(process.argv[2]));
    }
  } catch {
    console.error('Baseline preparation failed at ' + stage + '.');
    process.exitCode = 1;
  }
}
