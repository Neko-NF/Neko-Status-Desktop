// Offline, read-only. The series reducer owns all measurement gates.
import { createHash } from 'node:crypto';
import { summarize, markdown } from '../series/summary.mjs';

export const sha = data => createHash('sha256').update(data).digest('hex');
export const requireValid = ok => { if (!ok) throw new Error('INVALID_EVIDENCE'); };
const range = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const exact = (o, names) => requireValid(Object.keys(o).join(' ') === names);
const dig = x => typeof x === 'string' && /^[A-F0-9]{64}$/.test(x);
const version = x => typeof x === 'string' && /^\d{1,5}(?:\.\d{1,5}){2,3}$/.test(x);
const variants = ['Baseline', 'Web', 'Electron', 'Tauri', 'Native'];
const probe = '40059ac0a3d6e6b2f070131855a04a83f20e97da';
const compare = '39cc6ea793fa51df533e0b441f90ee176f2128bf';

function metadata(text, report) {
  const m = JSON.parse(text), h = report.header;
  requireValid(JSON.stringify(m, null, 2).replaceAll('\n', '\r\n') === text);
  exact(m, 'schema mode revision reference tools scripts artifacts windows elapsedMs');
  requireValid(m.schema === 1 && h.schema === 3 && h.mode === m.mode && h.revision === m.revision
    && m.revision === (m.mode === 'Probe' ? probe : compare)
    && m.reference === '83349259253ccdaaab290e7cbca887b918c30f71'
    && range(h.logical, 1, 256) && range(h.ramMiB, 1024, 2**21)
    && range(m.elapsedMs, report.runs.reduce((sum, r) => sum + r.elapsedMs, 0), 86_400_000));
  const t = m.tools;
  exact(t, 'cpu architecture node rustc webViewInstallations dotnet');
  requireValid(t.architecture === 'x64' && [t.node, t.rustc, t.dotnet].every(version)
    && Array.isArray(t.webViewInstallations) && t.webViewInstallations.length <= 12
    && t.webViewInstallations.every(version)
    && ['AMD EPYC 7763 64-Core Processor', 'AMD EPYC 9V74 80-Core Processor',
        'Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz', 'other'].includes(t.cpu));
  // Includes only the recorder's fixed relative source labels and SHA-256 values.
  requireValid(sha(JSON.stringify(m.scripts)) === 'e9e27c5427c38fe097e131b939442cb99aecc8ef59cec359754df881f0e209e2');
  requireValid(Array.isArray(m.artifacts) && m.artifacts.length === variants.length);
  m.artifacts.forEach((a, i) => {
    exact(a, 'variant binary asar applicationBytes electron');
    requireValid(a.variant === variants[i] && dig(a.binary) && range(a.applicationBytes, 1, 2**33)
      && (i < 3 ? dig(a.asar) && version(a.electron) : a.asar === null && a.electron === null));
  });
  requireValid(m.artifacts[1].asar !== m.artifacts[2].asar && Array.isArray(m.windows)
    && m.windows.length === report.runs.length);
  m.windows.forEach((w, i) => {
    exact(w, 'variant group round frames');
    const run = report.runs[i];
    const events = ['launch', 'pair', 'reopen'].flatMap(k => run.actions[k].map(a => [k, a.ms]));
    requireValid(w.variant === run.variant && w.group === run.group && w.round === run.round
      && Array.isArray(w.frames) && w.frames.length === events.length);
    w.frames.forEach((f, j) => {
      exact(f, 'phase width height dpi screenWidth screenHeight verifiedMs');
      requireValid(f.phase === events[j][0] && range(f.verifiedMs, events[j][1], 600_000)
        && [f.width, f.height, f.screenWidth, f.screenHeight].every(n => range(n, 200, 16384))
        && range(f.dpi, 48, 960) && (w.group !== 'common' || (f.width === 1200 && f.height === 720)));
    });
  });
}

const steps = 'isolation fixture accounting launch settle idle active hide grace tray resident background cycle reopen forward outage recover exit drain server counts fixture-exit cleanup'.split(' ');
const signals = 'Identity Exited Window Provider ForeignProvider HomeState HomeButton AddressField PasswordField Remember Readback VerifyButton ConsentOrigin Cadence DeviceScope TitleScope ImageScope StartButton Mutation Timeout'.split(' ');
function failure(code) {
  if (code === null || steps.includes(code)) return true;
  const [action, step, signal, ...extra] = code.split('-');
  return !extra.length && ['launch', 'pair', 'reopen'].includes(action)
    && (signal ? 'Window Home Form Address Secret Verify Consent Selection Active'.split(' ').includes(step)
      && signals.includes(signal) : signal === undefined && ['provider', 'geometry', ...signals].includes(step));
}

export function records(text) {
  requireValid(text.endsWith('\r\n'));
  const lines = text.slice(0, -2).split('\r\n');
  requireValid(range(lines.length, 2, 50_000));
  return lines.map(line => {
    requireValid(line.length <= 16_384);
    const r = JSON.parse(line);
    // PowerShell preserves the .0 of whole-valued CPU doubles. Check all
    // original bytes, including duplicate keys and hidden string escapes.
    requireValid(JSON.stringify(r) === line.replace(/"cpuPct":(\d+)\.0,/g, '"cpuPct":$1,'));
    if (r.kind === 'end') requireValid(failure(r.failure) && range(r.forwards, 0, 30)
      && (r.ownerExit === null || range(r.ownerExit, -(2**31), 2**31 - 1)));
    if (r.kind !== 'host' && r.kind !== 'start') requireValid(range(r.atMs, 0, 10_800_000));
    if (r.kind === 'tick' && r.point) {
      const p = r.point;
      requireValid(p.processes <= 4096 && p.threads <= 1e6 && p.handles <= 1e8
        && p.privateBytes <= 2**44 && p.privateWs <= 2**44 && r.readMs <= 600_000);
    }
    return r;
  });
}

// Render only the old schema differences. All original target decisions
// and the original unfiltered transition peaks come from the live reducer.
function original(report, rows) {
  const old = structuredClone(report);
  Object.assign(old, old.legacy);
  delete old.legacy;
  let run, index = 0;
  for (const row of rows) {
    if (row.kind === 'start') {
      run = old.runs[index++];
      Object.assign(run, run.legacy);
      delete run.legacy;
      delete run.idleActiveGapMs;
      for (const phase of Object.values(run.phases)) delete phase.privateWsMedianPairBytes;
      for (const bin of Object.values(run.transitions)) {
        bin.uncertain = 0;
        bin.observedPeakPrivateWsMiB = bin.legacyPeakPrivateWsMiB;
        for (const key of ['legacyPeakPrivateWsMiB', 'jobMismatch', 'jobUnavailable']) delete bin[key];
      }
    }
    if (row.kind === 'tick' && row.point && run.transitions[row.phase]) {
      const p = row.point;
      if (p.ambiguous || p.missingRows || p.staleRows || p.unknownWeb) ++run.transitions[row.phase].uncertain;
    }
  }
  for (const item of old.runs) {
    const warnings = new Set(item.warnings.filter(w => !w.includes('transition-') && w !== 'idle-active-confirmation-gap'));
    for (const bin of Object.values(item.transitions)) {
      if (bin.missing) warnings.add('missing-transition-ticks');
      if (bin.uncertain) warnings.add('transition-attribution-gaps');
      if (bin.unreadable) warnings.add('unreadable-transition-metadata');
    }
    item.warnings = [...warnings];
  }
  for (const c of old.candidates) {
    c.qualified = c.legacyQualified;
    delete c.legacyQualified;
    c.warnings = [...new Set(old.runs.filter(r => r.variant === c.variant && r.group === c.group).flatMap(r => r.warnings))];
  }
  old.warnings = [...new Set(old.runs.flatMap(r => r.warnings))];
  if (old.missing.length) old.warnings.push('missing-sessions');
  if (old.header.mode === 'Full' && !old.comparable) old.warnings.push('comparison-limited');
  return old;
}

function originalMarkdown(old) {
  const lines = markdown(old).split('\n');
  let section;
  return lines.map(line => {
    if (line.startsWith('## ')) section = line;
    if (line.startsWith('每轮以新配置启动进程')) return '每轮只取第一次，单位为毫秒。展示中位数和括号内的最小至最大值。首显按窗口可见计时，可交互按操作条件成立计时。进程首次启动不等于重启整台计算机。';
    if (section !== '## 共同任务分段确认') return line;
    if (line.startsWith('长段按')) return '长段按每 10 秒一次列出预期。确认间隔按秒级外部轮询估计，计入首尾。确认少于 90%、间隔超过 25 秒或请求多出一条以上均需复核。这是服务端观测，不能据此推算本机读数成功率或回执到达率。';
    return line.replace(/ [^|]+ \|$/, '').replace('段内最大间隔 ms', '最大确认间隔 ms');
  }).join('\n');
}

export function audit(files) {
  const rows = records(files['series.jsonl']);
  const report = summarize(rows);
  metadata(files['metadata.json'], report);
  const old = original(report, rows);
  requireValid(JSON.stringify(old, null, 2) + '\n' === files['summary.json']);
  requireValid(originalMarkdown(old) === files['summary.md']);
  if (report.header.mode === 'Probe') requireValid(sha(JSON.stringify(files)) ===
    '0a7cddeeeab98ceb099302134f80c052842a460615e7d28f303c4d542d7ea574');
  return report;
}
