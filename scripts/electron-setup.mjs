// Keep the ZIP and installer on the very same Electron payload. Membership
// comes from the build, never from install-time paths or an editable file list.
import { createHash } from 'node:crypto';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from './electron-artifacts.mjs';

async function inventory(folder, output) {
  const files = [], dirs = [], seen = new Set();
  async function visit(path, prefix) {
    const entries = await readdir(path, { withFileTypes: true });
    for (const item of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const name = prefix + item.name;
      // These strings become NSIS literals, file names and INI keys.
      if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(item.name) ||
          /^(?:con|prn|aux|nul|(?:com|lpt)[0-9])(?:\.|$)/i.test(item.name) ||
          name.length > 112 || seen.has(name.toLowerCase()) || item.isSymbolicLink()) {
        throw new Error('Unsafe Electron payload entry: ' + name);
      }
      seen.add(name.toLowerCase());
      const full = join(path, item.name);
      if (item.isDirectory()) {
        dirs.push(name);
        await visit(full, name + '\\');
      } else if (item.isFile()) {
        files.push([name, await sha256(full)]);
      } else throw new Error('Unexpected Electron payload entry: ' + name);
    }
  }
  await visit(folder, '');
  for (const required of ['NekoNextElectron.exe', 'resources\\app.asar', 'resources\\koffi\\win32_x64\\koffi.node']) {
    if (!files.some(([name]) => name === required)) throw new Error('Missing Electron file: ' + required);
  }
  if (['neko-electron.install', 'neko-electron.files', 'resources\\elevate.exe'].some(name => seen.has(name))) {
    throw new Error('Unexpected installer metadata in Electron payload');
  }
  // The updater only knows this build's literal paths. A layout change
  // needs the previous build's own uninstaller to remove retired members.
  const names = files.map(([name]) => name).sort().join('\n') + '\n';
  const layout = createHash('sha256').update(names, 'utf8').digest('hex');
  const lines = [
    '!define NEKO_LAYOUT_SHA256 "' + layout + '"',
    '!macro payloadFiles action',
    ...files.map(([name, hash]) => '  !insertmacro ${action} "' + name + '" "' + hash + '"'),
    '!macroend',
    '!macro payloadFolders action',
    ...dirs.map(name => '  !insertmacro ${action} "' + name + '"'),
    '!macroend',
    '!macro removeEmptyFolders root',
    ...dirs.reverse().map(name => '  RMDir "${root}\\' + name + '"'),
    '!macroend',
  ];
  await writeFile(output, lines.join('\n') + '\n');
}

export function electronSetup(root) {
  const include = join(root, 'dist', 'electron-next', 'electron-files.nsh');
  const manifest = ({ appOutDir }) => inventory(appOutDir, include);
  return {
    publish: null, afterPack: manifest,
    // On Windows the executable's resources may be edited after afterPack.
    ...(process.platform === 'win32' ? { afterSign: manifest } : {}),
    nsis: {
      include, script: join(root, 'build', 'electron-v2.nsh'),
      artifactName: 'NekoNext-Electron-${version}-win-x64.${ext}',
      installerLanguages: ['zh_CN', 'en_US'], unicode: true,
      oneClick: true, perMachine: false, allowElevation: false, packElevateHelper: false,
      runAfterFinish: false, deleteAppDataOnUninstall: false,
      differentialPackage: false, createDesktopShortcut: false,
    },
  };
}
