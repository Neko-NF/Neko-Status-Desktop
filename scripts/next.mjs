// Build the Electron desktop separately from the v1 renderer, agent and test scenarios.
import { build } from 'esbuild';
import { windowsBindings } from './windows-ffi.mjs';
import { electronSetup } from './electron-setup.mjs';
import { writeSums } from './electron-artifacts.mjs';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, copyFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const command = process.argv[2] ?? 'build';
const out = join(root, 'dist', 'next');
const web = join(out, 'web');
const tests = join(root, 'dist', 'test-next');
const version = JSON.parse(await readFile('client/version.json', 'utf8')).version;
const banner = { js: '// Neko Status Desktop · isolated candidate' };
const common = { bundle: true, legalComments: 'none', banner, define: { NEKO_VERSION: JSON.stringify(version) } };
const linuxPack = command === 'linux' && process.platform === 'linux';
const benchmark = linuxPack && process.argv.includes('--bench');
// These directories exist only for the isolated Windows measurement job.
// Neither attaches a debugger or enables the Linux instrumentation.
const comparison = command === 'compare-win' || command === 'compare-release';
const keep = command === 'compare-win' || (benchmark && process.argv.includes('--keep-window'));
const host = { ...common, minifySyntax: true, define: { ...common.define,
  NEKO_BENCH: String(benchmark), NEKO_KEEP_WINDOW: String(keep) }, platform: 'node', format: 'cjs', target: 'node22', external: ['electron','koffi'] };

async function run(binary, args, env = {}) {
  return new Promise((ok, fail) => {
    const childEnv = { ...process.env, ...env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(binary, args, { stdio: 'inherit', env: childEnv });
    child.once('error', fail);
    child.once('exit', (code, signal) => code === 0 ? ok() : fail(new Error(`process ended with ${signal || code}`)));
  });
}

async function buildWeb() {
  await mkdir(web, { recursive: true });
  await build({ ...common, entryPoints: ['client/web/app.ts'], outfile: join(web, 'app.js'),
    platform: 'browser', loader: { '.svg': 'text' }, target: 'chrome120', format: 'iife', minify: true });
  await copyFile('client/web/index.html', join(web, 'index.html'));
}
async function buildApp() {
  await buildWeb();
  await build({ ...host, entryPoints: ['client/host/main.ts', 'client/host/preload.ts'],
    outdir: out, outExtension: { '.js': '.cjs' } });
  await copyFile('client/assets/neko.png', join(out, 'icon.png'));
  await copyFile('client/assets/neko.ico', join(out, 'icon.ico'));
  const meta = { name: 'neko-next', productName: 'Neko Next', main: 'main.cjs', version,
    description: 'Neko • 设备状态与分享', author: 'NF Team', license: 'ISC' };
  await writeFile(join(out, 'package.json'), JSON.stringify(meta, null, 2));
}
async function test() {
  const suites = (await readdir('tests/next')).filter(p => p.endsWith('.test.ts')).sort();
  if (!suites.length) throw new Error('No candidate tests registered');
  await build({ ...host, entryPoints: suites.map(p => 'tests/next/' + p), outdir: tests, outExtension: { '.js': '.cjs' } });
  await run(process.execPath, ['--test', ...suites.map(p => join(tests, p.replace(/\.ts$/, '.cjs')))]);
}

switch (command) {
  case 'web': await buildWeb(); break;
  case 'build': await buildApp(); break;
  case 'test': await test(); break;
  case 'run': {
    await buildApp();
    const args = process.argv.slice(3);
    await run(require('electron'), [out, ...args]); break;
  }
  case 'linux': {
    if (!linuxPack) throw new Error('Use a Linux host to package the Linux test directory.');
    await buildApp();
    const { build: pack, Platform, Arch } = require('electron-builder');
    const output = benchmark ? (keep ? 'bench-keep' : 'bench-release') : 'electron-linux';
    await pack({ projectDir: out, targets: Platform.LINUX.createTarget(['dir'], Arch.x64), publish: 'never',
      config: { appId: 'com.koirin.neko.next.electron', productName: 'Neko Next',
        electronVersion: require('electron/package.json').version, electronDist: resolve(root, 'node_modules/electron/dist'),
        npmRebuild: false, directories: { output: resolve(root, 'dist', output) },
        files: ['package.json', 'web/index.html', 'web/app.js', 'web/app.css', 'icon.png', 'main.cjs', 'preload.cjs'],
        linux: { executableName: 'neko-next', icon: resolve(out, 'icon.png'), category: 'Utility' } },
    });
    break;
  }
  case 'compare-win':
  case 'compare-release':
  case 'pack-all':
  case 'pack-setup':
  case 'pack': {
    await buildApp();
    const { build: pack, Platform, Arch } = require('electron-builder');
    const bindings = await windowsBindings();
    const formats = comparison ? ['dir'] : command === 'pack-all' ? ['zip','nsis'] : command === 'pack-setup' ? ['nsis'] : ['zip'];
    const output = resolve(root, 'dist', comparison ? (keep ? 'compare-keep' : 'compare-release') : 'electron-next');
    await pack({ projectDir: out, targets: Platform.WINDOWS.createTarget(formats, Arch.x64), publish: 'never',
      config: { appId: 'com.koirin.neko.next.electron', productName: 'Neko Next',
        ...(formats.includes('nsis') ? electronSetup(root) : {}),
        electronVersion: require('electron/package.json').version,
        extraResources: [{ from: bindings, to: 'koffi', filter: ['index.cjs', 'src/static.cjs', 'win32_x64/koffi.node','LICENSE.txt'] }],
        directories: { output },
        files: ['package.json', 'web/index.html', 'web/app.js', 'web/app.css', 'icon.*', 'main.cjs', 'preload.cjs'],
        win: { executableName: 'NekoNextElectron', icon: resolve(root, 'client/assets/neko.ico'),
          signAndEditExecutable: process.platform === 'win32', artifactName: 'NekoNext-Electron-${version}-win-x64.${ext}' } },
    });
    if (!comparison) await writeSums(output, version, formats);
    break;
  }
  default: throw new Error('Unsupported candidate build command');
}
