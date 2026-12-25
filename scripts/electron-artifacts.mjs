import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function sha256(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

export async function writeSums(output, version, formats) {
  const sums = [];
  for (const target of formats) {
    const name = `NekoNext-Electron-${version}-win-x64.${target === 'nsis' ? 'exe' : 'zip'}`;
    sums.push(await sha256(join(output, name)) + '  ' + name);
  }
  await writeFile(join(output, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
}
