'use strict';

// Read-only comparison of two independent, complete Linux captures. There is
// no way to accept, substitute, resize, mask or rewrite a reference here.
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { comparePixels, channelThreshold, maxRatio } = require('./pixels.cjs');
const assert = require('node:assert/strict');

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], {
    env, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  const { nativeImage, app } = require('electron');
  app.disableHardwareAcceleration();
  try {
    const [before, after, extra] = process.argv.slice(2);
    assert.ok(before && after && !extra, 'Pass two independent artifact directories');
    assert.notEqual(fs.realpathSync(before), fs.realpathSync(after), 'Cannot compare an archive against itself');
    const matrix = path.join(__dirname, '..', '..', 'tests', 'visual');
    // Derive expected scenario names only. Do not use Windows pixels as a Linux oracle.
    const names = fs.readdirSync(path.join(matrix, 'baselines', 'win32'))
      .filter(name => name.endsWith('.png')).map(name => name.replace(/\.png$/, '.actual.png')).sort();
    assert.equal(names.length, 52, 'Review the scenario matrix if the suite changes');
    for (const dir of [before, after]) {
      const actual = fs.readdirSync(dir).filter(name => name.endsWith('.actual.png')).sort();
      assert.deepEqual(actual, names, 'Missing or unexpected screenshots');
    }
    const scenario = (name) => {
      const decode = (dir) => {
        const bytes = fs.readFileSync(path.join(dir, name));
        const image = nativeImage.createFromBuffer(bytes);
        assert.deepEqual(image.getSize(), { width: 1280, height: 840 }, 'Unexpected frame size in ' + name);
        const pixels = image.toBitmap();
        return { pixels, hash: createHash('sha256').update(bytes).digest('hex') };
      };
      const a = decode(before);
      const b = decode(after);
      return {
        name: name.replace(/\.actual\.png$/, ''),
        before: a.hash,
        after: b.hash,
        ...comparePixels(a.pixels, b.pixels, 1280, 840),
      };
    };
    const rows = names.map(scenario);
    const failed = rows.filter(row => !row.ok).length;
    const report = { channelThreshold, maxRatio, count: rows.length, failed, rows };
    process.stdout.write(JSON.stringify(report, null, 2) + '\n', () => app.exit(failed ? 1 : 0));
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}
