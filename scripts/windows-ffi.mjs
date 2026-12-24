// Electron comparison build only. npm ci verifies the same pinned native binary
// on the Windows CI runner and on a Linux cross-build host.
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, copyFile, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export async function windowsBindings() {
  const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
  const platform = '@koromix/koffi-win32-x64';
  const name = 'neko-windows-ffi';
  const version = lock.packages['node_modules/koffi'].version;
  const work = resolve('dist', 'bindings', version);
  const out = join(work, 'resource');
  const packages = { '': { name, version, optionalDependencies: { [platform]: version } } };
  const { resolved, integrity } = lock.packages['node_modules/' + platform];
  packages['node_modules/' + platform] = { version, resolved, integrity, optional: true, os: ['win32'], cpu: ['x64'], license: 'MIT' };
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'package.json'), JSON.stringify(packages['']));
  await writeFile(join(work, 'package-lock.json'), JSON.stringify({ name, version, lockfileVersion: 3, packages }));
  const npmCli = process.env.npm_execpath;
  const bin = npmCli ? process.execPath : 'npm';
  const args = [...(npmCli ? [npmCli] : []), 'ci', '--os=win32', '--cpu=x64', '--ignore-scripts', '--no-fund', '--no-audit', '--prefer-offline'];
  await new Promise((ok, fail) => {
    const proc = spawn(bin, args, { cwd: work, stdio: 'inherit' });
    proc.once('error', fail);
    proc.once('exit', code => code === 0 ? ok() : fail(new Error('Failed to install pinned Win32 bindings')));
  });
  const native = join(work, 'node_modules', platform, 'win32_x64', 'koffi.node');
  await access(native);
  await mkdir(join(out, 'win32_x64'), { recursive: true });
  await mkdir(join(out, 'src'), { recursive: true });
  await copyFile(native, join(out, 'win32_x64', 'koffi.node'));
  await copyFile('node_modules/koffi/LICENSE.txt', join(out, 'LICENSE.txt'));
  for (const file of ['index.cjs','src/static.cjs']) await copyFile(join('node_modules/koffi/src/koffi', file), join(out, file));
  return out;
}
