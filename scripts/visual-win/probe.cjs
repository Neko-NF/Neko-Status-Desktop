// Read-only companion to the legacy visual suite. It never writes a baseline,
// chooses a font from a comparison result or changes a screenshot threshold.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const electron = require('electron');

if (!process.versions.electron) {
  for (const locale of ['system', 'zh-CN']) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-visual-'));
    try {
      const args = [__filename, '--user-data-dir=' + profile, '--probe=' + locale];
      if (locale !== 'system') args.push('--lang=' + locale);
      const child = spawnSync(electron, args, { stdio: 'inherit', timeout: 30000 });
      if (child.error) throw child.error;
      if (child.status !== 0) throw new Error('Could not read ' + locale + ' rendering context');
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
} else {
  const { app, BrowserWindow } = electron;
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  app.whenReady().then(inspect).then(() => app.exit(0), (error) => {
    console.error(error);
    app.exit(1);
  });

  async function inspect() {
    const win = new BrowserWindow({ width: 840, height: 560, show: false, useContentSize: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    const web = win.webContents;
    await win.loadFile(path.join(__dirname, 'controls.html'));
    const rows = await web.executeJavaScript(`(async () => {
      const original = document.querySelector('section');
      const families = ['', 'Arial', 'Segoe UI', 'Microsoft YaHei', 'Microsoft YaHei UI',
        'Arial, Microsoft YaHei', 'Arial, Microsoft YaHei UI', 'DengXian', 'SimSun'];
      const rows = families.map((font, index) => {
        const row = index ? original.cloneNode(true) : original;
        row.querySelector('code').textContent = font || 'Unmodified';
        if (index) {
          // Compare the app's line box to the platform's natural metrics.
          row.querySelectorAll('button').forEach(control => {
            control.style.fontFamily = font;
            control.style.lineHeight = 'normal';
          });
          original.parentElement.appendChild(row);
        }
        return row;
      });
      await document.fonts.ready;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return rows.map((row, i) => Array.from(row.children).slice(1).map((el, j) => {
        el.id = 'probe-' + i + '-' + j;
        const css = getComputedStyle(el);
        return { id: el.id, declared: css.fontFamily, size: css.fontSize, height: el.getBoundingClientRect().height };
      }));
    })()`);
    const debug = web.debugger;
    debug.attach('1.3');
    await debug.sendCommand('DOM.enable');
    await debug.sendCommand('CSS.enable');
    const { root } = await debug.sendCommand('DOM.getDocument');
    console.log('[visual fonts]', process.versions.electron, app.getLocale(), 'title, label, action, filter');
    for (const [i, row] of rows.entries()) {
      const metrics = [];
      for (const el of i ? row.slice(2) : row) {
        const { nodeId } = await debug.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#' + el.id });
        const { fonts } = await debug.sendCommand('CSS.getPlatformFontsForNode', { nodeId });
        metrics.push(el.declared + ' → ' + fonts.map(f => f.familyName).join('+') + ' @ ' + el.size + ' / ' + el.height);
      }
      console.log('[visual fonts]', i, metrics.join(' | '));
    }
    const artifact = path.resolve(__dirname, process.platform === 'win32' ? '../../tests/visual/artifacts/controls' : '../../dist/legacy-fonts');
    fs.mkdirSync(artifact, { recursive: true });
    const context = app.commandLine.getSwitchValue('probe') === 'zh-CN' ? 'zh-CN' : 'system';
    fs.writeFileSync(path.join(artifact, 'controls-' + context + '.png'), (await web.capturePage()).toPNG());
    // Exercise the real stylesheet at common text scales without mutating
    // production state or relying on whichever CJK font the host offers.
    const { samples, compound } = await web.executeJavaScript(`(() => {
      const probe = document.querySelector('section').cloneNode(true);
      probe.style.position = 'fixed';
      probe.style.left = '-2000px';
      document.body.append(probe);
      const buttons = Array.from(probe.querySelectorAll('button'));
      const result = [0.8, 1, 1.25, 1.5, 2].map(scale => buttons.map((el, i) => {
        el.style.fontSize = ((i ? 12 : 14) * scale) + 'px';
        const css = getComputedStyle(el);
        return [parseFloat(css.fontSize), parseFloat(css.lineHeight), el.getBoundingClientRect().height];
      }));
      const quick = buttons[0];
      quick.classList.add('quick-action-row');
      quick.style.removeProperty('font-size');
      quick.innerHTML = '<div class="quick-action-copy"><div class="quick-action-title">服务器配置</div>' +
        '<div class="quick-action-meta">修改 API Key</div></div>';
      const natural = quick.getBoundingClientRect().height;
      quick.style.lineHeight = 'normal';
      const compound = [natural, quick.getBoundingClientRect().height];
      probe.remove();
      return { samples: result, compound };
    })()`);
    assert.ok(compound[0] > 0 && compound[0] === compound[1], 'mixed-size quick action retains its two natural lines');
    assert.equal(rows[0][2].height, 50, '14px action button at 100%');
    assert.equal(rows[0][3].height, 27, '12px filter button at 100%');
    for (const pair of samples) {
      for (const [size, line, height] of pair) {
        assert.equal(line, Math.round(1.4 * size), 'line height tracks text size');
        assert.ok(height >= line, 'button retains the full line box');
      }
    }
    console.log('[visual fonts] 13 control sizing and scaling cases passed');
    debug.detach();
    win.destroy();
  }
}
