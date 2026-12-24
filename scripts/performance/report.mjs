// Offline, dependency-free report. Only allowlisted metadata and numerical aggregates are returned.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const durations = JSON.parse(readFileSync(new URL('./scenarios.json', import.meta.url)));
const roles = new Set([
  'host', 'agent', 'agent-helper', 'renderer', 'gpu', 'utility', 'crashpad', 'shell', 'helper',
  'webview-host', 'webview-renderer', 'webview-gpu', 'webview-utility', 'webview-crashpad', 'external', 'unknown',
]);
const flags = ['reporting', 'screenshots', 'activity', 'diagnostics', 'updates'];
const MiB = 1024 * 1024;
function check(condition, text = 'Invalid benchmark data') {
  if (!condition) throw new Error(text);
}
function integer(value) {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}
function numeric(value) {
  check(Number.isFinite(value) && value >= 0);
  return value;
}
function rate(num, denom) {
  return denom > 0 && num != null ? 100 * num / denom : null;
}
function pickSettings(input) {
  const s = {};
  for (const [key, choices] of Object.entries({
    variant: ['baseline', 'web', 'electron', 'tauri', 'native'],
    network: ['loopback', 'offline', 'flaky'],
    package: ['installed', 'portable'],
    workload: ['common', 'default', 'increment'],
    feature: ['off', 'activity', 'snapshot', 'preview', 'lease', 'diagnostics', 'other'],
    scenario: Object.keys(durations),
  })) {
    check(choices.includes(input[key]));
    s[key] = input[key];
  }
  for (const [key, pattern] of Object.entries({
    revision: /^[0-9a-f]{7,40}$/, runtime: /^\d{1,6}(\.\d{1,6}){1,3}$/, collector: /^[a-fA-F0-9]{64}$/,
  })) {
    check(typeof input[key] === 'string' && pattern.test(input[key]));
    s[key] = input[key];
  }
  for (const key of ['rig', 'fixture', 'width', 'height', 'scale', 'sampleMs', 'reportMs', 'round',
    'warmupSeconds', 'durationSeconds', 'periodMs', 'installBytes']) {
    s[key] = integer(input[key]);
    check(key === 'warmupSeconds' || s[key] > 0);
  }
  for (const key of flags) {
    check(typeof input[key] === 'boolean');
    s[key] = input[key];
  }
  s.system = {};
  for (const key of ['build', 'powerShell']) {
    check(typeof input.system[key] === 'string' && /^\d{1,6}(\.\d{1,6}){1,3}$/.test(input.system[key]));
    s.system[key] = input.system[key];
  }
  for (const key of ['cores', 'logical', 'family', 'architecture', 'maxMHz', 'ramMiB']) {
    s.system[key] = integer(input.system[key]);
  }
  return s;
}

// Median uses the midpoint for even n. P95 uses nearest rank, no interpolation of peaks.
export function stats(values) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  const n = a.length;
  if (!n) return { n: 0, min: null, median: null, p95: null, peak: null };
  const median = (a[Math.floor((n - 1) / 2)] + a[Math.floor(n / 2)]) / 2;
  return { n, min: a[0], median, p95: a[Math.ceil(.95 * n) - 1], peak: a[n - 1] };
}

function sumTick(time, members) {
  const sum = key => members.reduce((n, row) => n + integer(row[key]), 0);
  return {
    time, processes: members.length,
    privateWorkingSetMiB: sum('privateWorkingSetBytes') / MiB,
    privateBytesMiB: sum('privateBytes') / MiB,
    threads: sum('threads'), handles: sum('handles'),
    cpuPct: members.every(p => p.cpuPct != null) ? members.reduce((n, p) => n + numeric(p.cpuPct), 0) : null,
  };
}

const metrics = ['processes', 'privateWorkingSetMiB', 'privateBytesMiB', 'threads', 'handles', 'cpuPct'];
function summarize(points) {
  const result = {};
  for (const key of metrics) {
    const valid = points.filter(p => Number.isFinite(p[key]));
    const summary = stats(valid.map(p => p[key]));
    const span = valid.length ? valid.at(-1).time - valid[0].time : 0;
    // A trend points to a role for further inspection. It does not prove a leak.
    if (span >= 60000 && valid.length >= 10) {
      const elapsed = p => (p.time - valid[0].time) / span;
      const first = valid.filter(p => elapsed(p) < .2).map(p => p[key]);
      const last = valid.filter(p => elapsed(p) >= .8).map(p => p[key]);
      summary.lastMinusFirstFifth = stats(last).median - stats(first).median;
    }
    result[key] = summary;
  }
  return result;
}

function counterDelta(before, after) {
  if (!before || !after) return null;
  const delta = {};
  for (const key of ['reports', 'confirmed', 'images', 'exits']) {
    delta[key] = integer(after[key]) - integer(before[key]);
    if (delta[key] < 0) return null;
  }
  if (delta.confirmed > delta.reports || delta.images > delta.reports) return null;
  return { ...delta, successPct: rate(delta.confirmed, delta.reports) };
}

function readObservations(data) {
  if (!data) return null;
  const attempted = integer(data.attempted);
  const succeeded = integer(data.succeeded);
  check(succeeded <= attempted);
  return {
    attempted, succeeded, successPct: rate(succeeded, attempted),
    duplicates: data.duplicates == null ? null : integer(data.duplicates),
    recoveryMs: data.recoveryMs == null ? null : numeric(data.recoveryMs),
  };
}

function readLatency(data, scenario) {
  if (!data) return null;
  check(['uia', 'probe', 'manual'].includes(data.method) && Array.isArray(data.milliseconds));
  const required = scenario === 'cold' ? 1 : 30;
  check(['cold', 'reopen'].includes(scenario) && data.milliseconds.length <= required);
  const values = data.milliseconds.map(value => { check(numeric(value) > 0); return value; });
  return {
    method: data.method, pollMs: data.pollMs == null ? null : integer(data.pollMs),
    cycleMs: data.cycleMs == null ? null : integer(data.cycleMs), ...stats(values),
  };
}

export function summarizeRun(records, observations = null, latency = null) {
  const header = records[0];
  check(header.kind === 'run' && header.schema === 1);
  const settings = pickSettings(header.settings);
  const { scenario, warmupSeconds, durationSeconds, periodMs } = settings;
  const end = records.at(-1).kind === 'end' ? records.at(-1) : null;
  const ticks = records.slice(1, end ? -1 : undefined);
  const start = integer(end?.startMs ?? warmupSeconds * 1000);
  const elapsedMs = integer(end?.elapsedMs ?? ticks.at(-1)?.atMs ?? 0);
  const tree = [], shared = [], byRole = new Map(), reads = [];
  const warnings = new Set();
  const warn = message => warnings.add(message);
  let missing = 0, empty = 0, lastMs = -1, observed = 0, lastProcessCount = null;
  for (const tick of ticks) {
    const at = integer(tick.atMs);
    check(at > lastMs && ['tick', 'missing'].includes(tick.kind));
    lastMs = at;
    if (at < start) continue;
    if (tick.kind === 'missing') { missing++; continue; }
    reads.push(integer(tick.readMs));
    observed++;
    const seen = new Set();
    for (const p of tick.processes) {
      check(roles.has(p.role) && typeof p.shared === 'boolean' && !seen.has(integer(p.instance)));
      seen.add(p.instance);
    }
    const owned = tick.processes.filter(p => !p.shared);
    const ambiguous = tick.processes.filter(p => p.shared);
    if (ambiguous.length) shared.push(sumTick(at, ambiguous));
    lastProcessCount = owned.length;
    if (!owned.length) { empty++; continue; }
    tree.push(sumTick(at, owned));
    for (const role of new Set(owned.map(p => p.role))) {
      if (!byRole.has(role)) byRole.set(role, []);
      byRole.get(role).push(sumTick(at, owned.filter(p => p.role === role)));
    }
  }
  const samples = readObservations(observations);
  const reports = counterDelta(end?.before, end?.after);
  const interactionMs = readLatency(latency, scenario);
  const expected = Math.ceil(durationSeconds * 1000 / periodMs);
  const actualMs = Math.max(0, elapsedMs - start);
  if (!end || end.startMs == null || actualMs < durationSeconds * 1000) warn('interrupted');
  if (actualMs < durations[scenario] * 1000) warn('short-duration');
  if (shared.length) warn('unattributed-process');
  if (missing || observed < expected) warn('missed-ticks');
  if (!tree.length || (empty && !['cold','exit'].includes(scenario))) warn('target-missing');
  if (scenario === 'exit' && lastProcessCount !== 0) warn('process-survived');
  if (['cold','reopen'].includes(scenario)) {
    if (interactionMs?.n !== (scenario === 'cold' ? 1 : 30)) warn('latency-incomplete');
    if (interactionMs?.method === 'manual') warn('manual-timing');
  }
  if (!['cold','exit'].includes(scenario)) {
    if (!samples?.attempted) warn('sample-rate-unknown');
    else if (samples.succeeded < samples.attempted) warn('sample-failures');
    if (settings.reporting && !reports?.reports) warn('report-rate-unknown');
    else if (settings.reporting && reports.successPct < 100) warn('report-failures');
    if (!settings.reporting && reports?.reports) warn('unexpected-report');
    if (!settings.screenshots && reports?.images) warn('unexpected-images');
  }
  if (scenario === 'tray' && !settings.reporting) warn('tray-reporting-off');
  if (scenario === 'weak' && (samples?.recoveryMs == null || samples?.duplicates !== 0)) warn('recovery-unverified');
  return {
    settings, elapsedMs, stableMs: actualMs, expected, observed, active: tree.length, empty, missing,
    lastProcessCount, readMs: stats(reads), tree: summarize(tree),
    shared: summarize(shared), byRole: Object.fromEntries([...byRole].map(([r, rows]) => [r, summarize(rows)])),
    samples, reports, interactionMs, warnings: [...warnings],
  };
}

function groupRuns(runs) {
  const groups = new Map();
  for (const run of runs) {
    const { round, ...settings } = run.settings;
    const key = JSON.stringify(settings);
    if (!groups.has(key)) groups.set(key, { settings, rounds: new Map() });
    const group = groups.get(key);
    check(!group.rounds.has(round), 'Duplicate round in the same benchmark group');
    group.rounds.set(round, run);
  }
  return [...groups.values()].map(({ settings, rounds }, index) => {
    const members = [...rounds.values()];
    const warnings = new Set(members.flatMap(r => r.warnings));
    if (rounds.size < (settings.scenario === 'soak' ? 1 : 3)) warnings.add('too-few-rounds');
    const methods = [...new Set(members.filter(r => r.interactionMs).map(r => {
      const { method, pollMs, cycleMs } = r.interactionMs;
      return [method, pollMs, cycleMs].join('/');
    }))];
    if (methods.length > 1) warnings.add('different-timing-methods');
    const medians = Object.fromEntries(metrics.map(key => [key, stats(members.map(r => r.tree[key].median))]));
    medians.interactionMs = stats(members.map(r => r.interactionMs?.median));
    medians.sampleSuccessPct = stats(members.map(r => r.samples?.successPct));
    medians.reportSuccessPct = stats(members.map(r => r.reports?.successPct));
    medians.sampleAttemptsPerMinute = stats(members.map(r =>
      r.samples && r.stableMs ? 60000 * r.samples.attempted / r.stableMs : null));
    medians.reportsPerMinute = stats(members.map(r =>
      r.reports && r.stableMs ? 60000 * r.reports.reports / r.stableMs : null));
    return {
      id: index + 1, settings, rounds: [...rounds.keys()].sort((a, b) => a - b),
      method: methods[0] ?? null, medians, warnings: [...warnings],
    };
  });
}

// Default experience may change switches and intervals, so preserve them in each group's
// metadata but do not use them as common-workload controls. Never mix hosts, data or clocks.
function context(settings) {
  const { variant, revision, runtime, installBytes, feature, ...common } = settings;
  if (settings.workload === 'default') {
    for (const field of [...flags, 'sampleMs', 'reportMs']) delete common[field];
  } else if (settings.workload === 'increment') {
    Object.assign(common, { variant, revision, runtime, installBytes });
  } else {
    common.feature = feature;
  }
  return common;
}
function comparable(source, target) {
  if (source === target || source.settings.workload !== target.settings.workload) return false;
  const left = context(source.settings);
  const right = context(target.settings);
  if (source.settings.workload === 'increment') {
    if (source.settings.feature !== 'off' || target.settings.feature === 'off') return false;
    const changed = { activity: 'activity', snapshot: 'screenshots', diagnostics: 'diagnostics' }[target.settings.feature];
    if (changed) {
      if (left[changed] || !right[changed]) return false;
      delete left[changed];
      delete right[changed];
    }
  } else if (!['baseline','electron'].includes(source.settings.variant)
    || source.settings.variant === target.settings.variant || target.settings.variant === 'baseline') return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function compareGroups(reference, candidate) {
  const warnings = new Set([...reference.warnings, ...candidate.warnings]);
  if (reference.method !== candidate.method) warnings.add('different-timing-methods');
  const changePct = {};
  for (const key of Object.keys(candidate.medians)) {
    const base = reference.medians[key].median;
    const value = candidate.medians[key].median;
    changePct[key] = value != null && base > 0 ? 100 * (value - base) / base : null;
  }
  changePct.installBytes = 100 * (candidate.settings.installBytes - reference.settings.installBytes)
    / reference.settings.installBytes;
  const { scenario, workload } = candidate.settings;
  // Allow one task across the interval boundaries. A lower actual cadence otherwise
  // needs investigation, even when the two recipes declare equal timer periods.
  if (workload === 'common' && !['cold', 'exit', 'weak'].includes(scenario)) {
    const margin = 60 / candidate.settings.durationSeconds;
    for (const key of ['sampleAttemptsPerMinute', 'reportsPerMinute']) {
      const base = reference.medians[key].median;
      const observed = candidate.medians[key].median;
      if (base != null && observed != null && observed + margin < base) warnings.add('lower-actual-cadence');
    }
  }
  const memory = ['idle','tray'].includes(scenario);
  const metric = memory ? 'privateWorkingSetMiB' : 'interactionMs';
  const thresholdPct = workload === 'increment' ? null : ({ tray: -40, idle: -20, cold: 10, reopen: 10 })[scenario] ?? null;
  const value = changePct[metric];
  // A missing round, missing an active capability or uncertain attribution forbids a passing result.
  const verdict = thresholdPct == null ? 'informational'
    : warnings.size || value == null ? 'unverified' : value <= thresholdPct ? 'met' : 'missed';
  return {
    reference: reference.id, candidate: candidate.id, changePct, thresholdPct,
    metric: thresholdPct != null ? metric : null, verdict, warnings: [...warnings],
  };
}

export function buildReport(runs) {
  const groups = groupRuns(runs);
  const comparisons = groups.flatMap(a => groups.filter(b => comparable(a, b)).map(b => compareGroups(a, b)));
  return { schema: 1, runs, groups, comparisons };
}

export function loadReport(directory) {
  const names = readdirSync(directory).filter(n => n.endsWith('.jsonl')).sort();
  check(names.length, 'No JSONL benchmark runs found');
  function optional(file) {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : null;
  }
  const runs = names.map((name, index) => {
    const stem = join(directory, name.slice(0, -6));
    try {
      const lines = readFileSync(join(directory, name), 'utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
      const records = lines.map(line => JSON.parse(line));
      return summarizeRun(records, optional(stem + '.observations.json'), optional(stem + '.latency.json'));
    } catch {
      throw new Error('Invalid input at run #' + (index + 1) + '. Check header, process counters and sidecars.');
    }
  });
  return buildReport(runs);
}

export function markdown(report) {
  const f = n => Number.isFinite(n) ? n.toFixed(2) : '未测';
  const band = a => a.n ? f(a.median) + ' (' + f(a.min) + '–' + f(a.peak) + ')' : '未测';
  const label = s => [s.variant, s.revision, s.workload, s.feature, s.scenario].join(' / ');
  const lines = [
    '# Windows 同机实测', '',
    '各轮中位数的中位数，括号内为轮间最小值和最大值。单轮 P95、峰值、实际时长、角色与缺测见 JSON。',
    '', '|组|版本 / 提交 / 工作负载 / 增量 / 场景|轮数|专用工作集 MiB|Private Bytes MiB|CPU %|交互 ms|采样成功 %|确认 %|标记|',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const g of report.groups) {
    const m = g.medians;
    const values = [g.id, label(g.settings), g.rounds.length, band(m.privateWorkingSetMiB),
      band(m.privateBytesMiB), band(m.cpuPct), band(m.interactionMs), band(m.sampleSuccessPct),
      band(m.reportSuccessPct), g.warnings.join(', ')];
    lines.push('|' + values.join('|') + '|');
  }
  lines.push('', '变化率按候选减对照后除以对照计算，负数表示下降。', '',
    '|对照 → 候选|专用工作集 %|Private Bytes %|交互 %|目标上限 %|判定|标记|',
    '|---|---|---|---|---|---|---|');
  const names = { informational: '仅记录', unverified: '证据不足', met: '达成', missed: '未达' };
  for (const c of report.comparisons) {
    const values = [c.reference + ' → ' + c.candidate, f(c.changePct.privateWorkingSetMiB),
      f(c.changePct.privateBytesMiB), f(c.changePct.interactionMs), c.thresholdPct ?? '无',
      names[c.verdict], c.warnings.join(', ')];
    lines.push('|' + values.join('|') + '|');
  }
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    check(process.argv[2], 'Usage: node scripts/performance/report.mjs RESULTS [--markdown]');
    const report = loadReport(process.argv[2]);
    console.log(process.argv.includes('--markdown') ? markdown(report) : JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.code ? 'Unable to read results directory.' : error.message);
    process.exitCode = 1;
  }
}
