import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { metrics, validateTick } from '../series/metrics.mjs';

const scenes = ['home', 'static', 'switch'];
const requireValid = ok => { if (!ok) throw new Error('Invalid trial evidence'); };
const integer = (n, min = 0, max = 3_600_000) => Number.isSafeInteger(n) && n >= min && n <= max;
function keys(row, expected) {
  const names = expected.split(' ');
  requireValid(row && Object.keys(row).length === names.length && names.every(k => Object.hasOwn(row, k)));
}

function series(values) {
  const a = [...values].sort((a, b) => a - b);
  const n = a.length;
  return { count: n, median: (a[(n - 1) >> 1] + a[n >> 1]) / 2, p95: a[Math.ceil(n * .95) - 1], peak: a[n - 1] };
}

function responses(trace, count) {
  requireValid(Array.isArray(trace) && trace.length === count);
  for (const [i, row] of trace.entries()) {
    requireValid(Array.isArray(row) && row.length === 5);
    const [target, at, returnedUs, observedUs, polls] = row;
    const due = 500 + i * 2000;
    requireValid(target === (i + 1) % 4 && integer(at, due, due + 500)
      && integer(returnedUs, 0, 1_000_000) && integer(observedUs, returnedUs, 1_000_000)
      && integer(polls, 1, 100));
  }
  return count ? { returnedMs: series(trace.map(x => x[2] / 1000)),
    observedMs: series(trace.map(x => x[3] / 1000)) } : null;
}

function paired(rows, baseline, scene) {
  return [1, 2, 3].map(round => {
    const get = name => rows.find(r => r.round === round && r.scene === name).steady;
    const a = get(baseline), b = get(scene);
    return { round, baseline, scene, cpuPoints: b.cpuPct.mean - a.cpuPct.mean,
      privateWsMiB: b.privateWsMiB.median - a.privateWsMiB.median,
      privateBytesMiB: b.privateBytesMiB.median - a.privateBytesMiB.median };
  });
}

export function summarize(records) {
  let cursor = 0;
  const read = (kind, fields) => {
    const row = records[cursor++];
    keys(row, 'kind ' + fields);
    requireValid(row.kind === kind);
    return row;
  };
  const host = read('host', 'schema revision attempt binary build logical periodMs');
  requireValid(host.schema === 1 && host.periodMs === 1000 && integer(host.logical, 1, 4096)
    && integer(host.attempt, 1, 999) && typeof host.revision === 'string' && /^[a-f0-9]{40}$/.test(host.revision)
    && typeof host.build === 'string' && /^\d{1,6}(\.\d{1,6}){2,3}$/.test(host.build)
    && typeof host.binary === 'string' && /^[A-F0-9]{64}$/.test(host.binary));
  let geometry;
  function segment(round, scene) {
    const start = read('start', 'round scene');
    requireValid(start.round === round && start.scene === scene);
    let prior = -1;
    const ticks = phase => {
      const list = [];
      while (records[cursor]?.kind === 'tick' && records[cursor].phase === phase) {
        const t = records[cursor++];
        validateTick(t, phase, phase === 'visible' ? t.phaseStartMs : null, prior, true);
        prior = t.atMs;
        list.push(t);
      }
      requireValid(list.length > 0);
      return list;
    };
    const action = (phase, ready = false) => {
      ticks(phase);
      const a = read('action', 'phase ms visibleMs atMs');
      requireValid(a.phase === phase && integer(a.atMs, prior) && integer(a.ms, 0, Math.min(45_000, a.atMs))
        && (ready ? integer(a.visibleMs, 0, a.ms) : a.visibleMs === -1));
      // A marker and the next read can share the same truncated millisecond.
      prior = Math.max(prior, a.atMs - 1);
      return a;
    };
    const launch = action('launch', true);
    const open = scene === 'home' ? null : action('open');
    ticks('settle');
    const layout = scene === 'probe' ? read('layout', 'radios atMs') : null;
    if (layout) {
      requireValid(layout.radios === 4 && integer(layout.atMs, Math.max(prior, open.atMs + 5000)));
      prior = Math.max(prior, layout.atMs - 1);
    }
    const samples = ticks('visible');
    const phase = read('phase', 'startMs durationMs atMs trace');
    const durationMs = scene === 'probe' ? 8000 : 180_000;
    requireValid(phase.durationMs === durationMs && integer(phase.startMs, layout?.atMs ?? (open ?? launch).atMs + 5000)
      && integer(phase.atMs, prior) && prior >= phase.startMs + durationMs);
    prior = Math.max(prior, phase.atMs - 1);
    const selection = responses(phase.trace, scene === 'probe' ? 4 : scene === 'switch' ? 90 : 0);
    const steady = metrics(samples, { startMs: phase.startMs, durationMs, jobLogical: host.logical,
      variant: 'Native', shown: true, periodMs: host.periodMs });
    let reopen = null;
    if (scene === 'home') {
      const hide = action('hide');
      ticks('grace');
      requireValid(records[cursor]?.atMs >= hide.atMs + 24_000);
      reopen = action('reopen', true);
    }
    action('exit');
    const drain = ticks('drain');
    requireValid(drain.length >= 2 && drain.slice(-2).every(({ point: p, job: j }) =>
      p && !p.processes && !p.ambiguous && !p.missingRows && !p.staleRows && !p.unreadableWeb && j?.matched && !j.active));
    const end = read('end', 'success atMs frames failure');
    requireValid(end.success === true && end.failure === null && integer(end.atMs, prior)
      && Array.isArray(end.frames) && end.frames.length === (reopen ? 2 : 1));
    for (const [i, frame] of end.frames.entries()) {
      keys(frame, 'phase width height dpi screenWidth screenHeight verifiedMs');
      const a = i ? reopen : launch;
      const size = [frame.width, frame.height, frame.dpi, frame.screenWidth, frame.screenHeight];
      requireValid(size.every(n => integer(n, 1, 65535)) && frame.phase === a.phase && integer(frame.verifiedMs, a.ms));
      geometry ??= size;
      requireValid(size.every((n, k) => n === geometry[k]));
    }
    const qualified = steady.qualified && !steady.warnings.includes('late-boundary')
      && !steady.warnings.includes('early-boundary');
    return { round, scene, launch, openMs: open?.ms ?? null, layout, reopen, selection, steady, qualified };
  }
  const probe = segment(0, 'probe');
  const rows = [];
  for (let round = 1; round <= 3; round++) {
    for (let i = 0; i < 3; i++) rows.push(segment(round, scenes[(round - 1 + i) % 3]));
  }
  requireValid(cursor === records.length);
  const qualified = probe.qualified && rows.every(r => r.qualified);
  const differences = qualified ? [...paired(rows, 'home', 'static'), ...paired(rows, 'static', 'switch')] : null;
  return { host, geometry, qualified, probe, rows, differences };
}

export function markdown({ host, geometry, qualified, rows, differences }) {
  const fmt = n => n == null ? '—' : n.toFixed(4);
  const pair = n => [n.median, n.peak].map(fmt).join(' / ');
  const lines = ['## Windows Native · 合成隐私试算', '',
    '版本 ' + host.revision + '，逻辑处理器 ' + host.logical + '，窗口 ' + geometry.slice(0, 2).join(' × ') +
      '，DPI ' + geometry[2] + '。' + (qualified ? '九段采样合格。' : '采样不完整，暂停比较。'), '',
    '每段整定 5 秒后采样 180 秒。CPU 按全部逻辑处理器归一化。内存单位 MiB。', '',
    '|轮次与场景|有效点/计划点|CPU 覆盖率|CPU 均值/峰值 %|Private WS 中位/峰值|Private Bytes 中位/峰值|启动可见/就绪 ms|试算打开 ms|唤回可见/就绪 ms|选择次数 · 中位/P95/峰值 ms|警告|',
    '|---|---|---|---|---|---|---|---|---|---|---|'];
  const time = a => a ? [a.visibleMs, a.ms].join(' / ') : '—';
  for (const row of rows) {
    const s = row.steady, a = row.selection?.observedMs;
    lines.push('| ' + [row.round + ' ' + row.scene, s.used + '/' + s.planned, fmt(100 * s.cpuCoverage) + '%',
      [s.cpuPct.mean, s.cpuPct.peak].map(fmt).join(' / '), pair(s.privateWsMiB), pair(s.privateBytesMiB),
      time(row.launch), row.openMs ?? '—', time(row.reopen),
      a ? a.count + ' · ' + [a.median, a.p95, a.peak].map(fmt).join(' / ') : '—',
      s.warnings.join(', ') || '—'].join(' | ') + ' |');
  }
  if (differences) {
    lines.push('', '|同轮差值|CPU 均值变化（百分点）|Private WS 中位变化 MiB|Private Bytes 中位变化 MiB|',
      '|---|---|---|---|');
    for (const d of differences) lines.push('| ' + [d.round + ' ' + d.scene + ' − ' + d.baseline,
      fmt(d.cpuPoints), fmt(d.privateWsMiB), fmt(d.privateBytesMiB)].join(' | ') + ' |');
  }
  lines.push('', 'home 为首页，static 为试算静置，switch 每两秒轮换一次。预检单列在 JSON。' +
    '选择延迟指 UIA 发出选择至首次核实四项状态的观察上界，含查询负担。' +
    '启动使用空白配置且可能命中系统缓存。唤回通过隐藏 24 秒后再启动实例触发。' +
    '以上数据无法证明实际绘制、真人点击延时、系统冷启动或真实分享开销。', '');
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const folder = process.argv[2];
    const file = readFileSync(join(folder, 'trial.jsonl'), 'utf8');
    const result = summarize(file.trimEnd().split(/\r?\n/).map(line => JSON.parse(line)));
    writeFileSync(join(folder, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    writeFileSync(join(folder, 'summary.md'), markdown(result), { flag: 'wx' });
    if (!result.qualified) process.exitCode = 1;
  } catch {
    console.error('Incomplete or invalid trial evidence.');
    process.exitCode = 1;
  }
}
