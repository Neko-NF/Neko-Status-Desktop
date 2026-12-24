// Offline only. Keep incomplete lifecycles for diagnosis, but never use
// them to establish a performance target. No paths or raw ticks in output.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { metrics, validateTick } from './metrics.mjs';

const variants = ['Baseline', 'Web', 'Electron', 'Tauri', 'Native'];
const actions = ['launch', 'pair', 'hide', 'reopen', 'recover', 'exit'];
const phases = ['idle', 'active', 'tray', 'resident'];
const transitions = [...actions, 'settle', 'grace', 'drain', 'outage', 'cycle'];
const counters = ['reports', 'confirmed', 'images', 'exits', 'metricProbes', 'authorizations', 'metadata', 'unexpected'];
const uint = value => Number.isSafeInteger(value) && value >= 0;
const check = ok => { if (!ok) throw new Error('SERIES_INVALID'); };
const table = (keys, value) => Object.fromEntries(keys.map(key => [key, value(key)]));
const rate = counts => counts?.reports && counts.confirmed <= counts.reports ? counts.confirmed / counts.reports : null;
const id = row => [row.variant, row.group, row.round].join('/');

function fields(row, names) {
  const keys = typeof names === 'string' ? names.split(' ') : names;
  check(row && typeof row === 'object' && !Array.isArray(row)
    && Object.keys(row).length === keys.length && keys.every(k => Object.hasOwn(row, k)));
}

function headerOf(head) {
  fields(head, 'kind schema mode revision logical ramMiB build pwsh periodMs');
  check(head.kind === 'host' && [1,2,3].includes(head.schema) && ['Probe', 'Full', 'Soak'].includes(head.mode));
  check(typeof head.revision === 'string' && /^[0-9a-f]{40}$/.test(head.revision));
  check([head.logical, head.ramMiB].every(n => uint(n) && n > 0) && head.periodMs === 1000);
  check([head.build, head.pwsh].every(s => typeof s === 'string' && /^\d{1,6}(?:\.\d{1,6}){1,3}$/.test(s)));
  return { ...head };
}

function countsOf(counts) {
  fields(counts, counters);
  check(counters.every(key => uint(counts[key]) && counts[key] <= 10_000_000));
  return { ...counts };
}

function total(items) {
  return table(counters, key => {
    const n = items.reduce((sum, item) => sum + item[key], 0);
    check(uint(n));
    return n;
  });
}

function schedule(mode, { variant, group, round }) {
  const common = group === 'common';
  const durations = {};
  if (mode === 'Soak') durations.resident = 3_600_000;
  else if (mode === 'Probe') {
    durations[common ? 'active' : 'idle'] = 6000;
    durations.tray = 6000;
  } else if (round === 1) {
    durations.idle = 300_000;
    if (common) durations.active = 600_000;
    durations.tray = 900_000;
  }
  const order = ['launch'];
  if (common && variant !== 'Baseline') order.push('pair');
  for (const name of ['idle', 'active']) if (durations[name]) order.push(name);
  order.push('hide');
  for (const name of ['tray', 'resident']) if (durations[name]) order.push(name);
  order.push('reopen');
  if (mode === 'Full' && common && round === 1) {
    for (let i = 1; i < 30; ++i) order.push('hide', 'reopen');
    order.push('recover', 'recover', 'recover');
  }
  order.push('exit');
  return { durations, order };
}

function expected(mode) {
  const rows = [];
  for (let round = 1; round <= (mode === 'Full' ? 3 : 1); ++round) {
    for (const variant of variants) {
      for (const group of mode === 'Soak' ? ['common'] : ['default', 'common']) {
        rows.push({ variant, group, round });
      }
    }
  }
  return rows;
}

function transition(dest, t) {
  const p = t.point;
  const bin = dest[t.phase] ??= {
    observed: 0, missing: 0, uncertain: 0, unreadable: 0, ambiguous: 0,
    missingRows: 0, staleRows: 0, unknownWeb: 0, observedPeakPrivateWsMiB: null,
  };
  ++bin.observed;
  if (!p) { ++bin.missing; return; }
  if (p.unreadableWeb) ++bin.unreadable;
  for (const name of ['ambiguous', 'missingRows', 'staleRows', 'unknownWeb']) {
    bin[name] += p[name];
    check(uint(bin[name]));
  }
  if (p.ambiguous || p.missingRows || p.staleRows || p.unknownWeb) ++bin.uncertain;
  else if (p.owner || (['exit', 'drain'].includes(t.phase) && p.processes)) {
    bin.observedPeakPrivateWsMiB = Math.max(bin.observedPeakPrivateWsMiB ?? 0, p.privateWs / 1048576);
  }
}

function drained(ticks, exit, periodMs) {
  const tail = ticks.slice(-2);
  return exit && tail.length === 2 && tail[0].atMs >= exit.atMs && tail[1].atMs - tail[0].atMs >= periodMs - 1
    && tail.every(({ phase, point: p, job }) => phase === 'drain' && p && !p.processes && !p.ambiguous
      && (job === undefined || (job?.matched && job.active === 0))
      && !p.missingRows && !p.staleRows && !p.unreadableWeb);
}

function session(header, identity, rows, end) {
  const { durations, order } = schedule(header.mode, identity);
  const common = identity.group === 'common';
  const times = table(actions, () => []);
  const samples = table(phases, () => []);
  const markers = {}, timeline = [], tail = [], transitionsByName = {};
  const errors = new Set(), warnings = new Set();
  let clock = 0, lastCompleted = 0, pending = null;
  for (const item of rows) {
    check(uint(item.atMs) && item.atMs >= clock);
    if (item.kind === 'tick') {
      const steady = phases.includes(item.phase);
      check(steady ? uint(item.phaseStartMs) && item.phaseStartMs <= item.atMs
        : transitions.includes(item.phase) && item.phaseStartMs === null);
      validateTick(item, item.phase, item.phaseStartMs, -1, header.schema === 3);
      if (steady) {
        check(!markers[item.phase] && (!pending || pending === item.phase));
        if (!pending) check(item.phaseStartMs >= clock);
        pending = item.phase;
        samples[item.phase].push(item);
      } else {
        if (pending) errors.add('unfinished-phase');
        transition(transitionsByName, item);
      }
      tail.push(item);
      if (tail.length > 2) tail.shift();
    } else if (item.kind === 'phase') {
      fields(item, 'kind name startMs durationMs atMs counts' + (header.schema >= 2 ? ' confirmedMs' : ''));
      check(phases.includes(item.name) && !markers[item.name] && (!pending || pending === item.name));
      check(uint(item.startMs) && item.startMs <= item.atMs && uint(item.durationMs)
        && item.durationMs >= 1000 && item.durationMs <= 3_600_000);
      if (item.durationMs !== durations[item.name] || item.atMs - item.startMs < item.durationMs) {
        errors.add('duration-mismatch');
      }
      const counts = countsOf(item.counts);
      let confirmationGapMs = null;
      if (header.schema >= 2) {
        const offsets = item.confirmedMs, span = item.atMs - item.startMs;
        check(Array.isArray(offsets) && offsets.length <= 1000 && offsets.length === counts.confirmed);
        let last = 0, gap = 0;
        for (const at of offsets) {
          check(uint(at) && at >= last && at <= span);
          gap = Math.max(gap, at - last);
          last = at;
        }
        if (common) confirmationGapMs = Math.max(gap, span - last);
      }
      markers[item.name] = { counts, startMs:item.startMs, durationMs:item.durationMs, confirmationGapMs };
      timeline.push(item.name);
      lastCompleted = item.atMs;
      pending = null;
    } else {
      fields(item, 'kind phase ms visibleMs atMs');
      check(item.kind === 'action' && actions.includes(item.phase) && uint(item.ms)
        && (item.visibleMs === -1 || uint(item.visibleMs)));
      if (pending) errors.add('unfinished-phase');
      // The action timer may overlap polling ticks, but it cannot predate
      // completion of the preceding action or steady measurement.
      if (item.ms > item.atMs - lastCompleted) errors.add('impossible-action-span');
      if (item.visibleMs > item.ms || (['launch', 'reopen'].includes(item.phase) && item.visibleMs < 0)) {
        errors.add('visibility-unverified');
      }
      times[item.phase].push({ ms: item.ms, visibleMs: item.visibleMs, atMs: item.atMs });
      timeline.push(item.phase);
      lastCompleted = item.atMs;
    }
    clock = item.atMs;
  }
  if (end) {
    fields(end, 'kind success failure atMs ownerExit forwards counts');
    check(typeof end.success === 'boolean' && uint(end.atMs) && end.atMs >= clock);
    check(end.failure === null || (typeof end.failure === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(end.failure)));
    check(end.ownerExit === null || Number.isSafeInteger(end.ownerExit));
    check(uint(end.forwards));
  }
  if (!end?.success || end.failure || end.ownerExit !== 0) errors.add('lifecycle-failed');
  if (!end) errors.add('missing-end');
  if (end && end.forwards !== times.reopen.length) errors.add('forward-count-mismatch');
  if (pending) errors.add('unfinished-phase');
  if (timeline.join(',') !== order.join(',')) errors.add('incomplete-timeline');
  if (!drained(tail, times.exit[0], header.periodMs)) errors.add('exit-unverified');
  const first = times.reopen[0];
  if (header.mode === 'Full' && first && times.hide.length && first.atMs - first.ms - times.hide[0].atMs < 20_000) {
    warnings.add('release-grace-unverified');
  }
  const counts = end ? countsOf(end.counts) : null;
  if (counts) {
    const subtotal = total(Object.values(markers).map(m => m.counts));
    if (counters.some(k => subtotal[k] > counts[k]) || counts.confirmed > counts.reports) {
      errors.add('inconsistent-counts');
    }
    if (counts.images || counts.unexpected) errors.add('unexpected-requests');
    if (!common && ['reports', 'confirmed', 'exits', 'authorizations', 'metadata'].some(k => counts[k])) {
      errors.add('unexpected-sharing');
    }
    if (common && !counts.confirmed) errors.add('no-confirmations');
    if (common && identity.variant === 'Baseline' && counts.exits !== 1) errors.add('baseline-exit-unverified');
    if (common && identity.variant !== 'Baseline' && !counts.authorizations) errors.add('validation-unverified');
    if (identity.variant !== 'Baseline' && counts.exits) errors.add('unexpected-session-exit');
  }
  const windows = {};
  for (const name of phases) {
    const ticks = samples[name], marker = markers[name];
    if (!ticks.length && !marker) continue;
    const durationMs = marker?.durationMs ?? durations[name];
    const startMs = marker?.startMs ?? ticks[0].phaseStartMs;
    const shown = name === 'idle' || name === 'active';
    const data = metrics(ticks, { variant: identity.variant, shown, startMs, durationMs, periodMs: header.periodMs,
      jobLogical: header.schema === 3 ? header.logical : 0 });
    const actual = marker?.counts ?? null;
    const confirmationGapMs = marker?.confirmationGapMs ?? null;
    const expectedConfirmations = common && durationMs >= 10_000 ? Math.floor(durationMs / 10_000) : null;
    if (actual) {
      if (actual.confirmed > actual.reports) errors.add('inconsistent-counts');
      if (expectedConfirmations) {
        if (actual.confirmed < expectedConfirmations * 0.90) errors.add('insufficient-confirmations');
        if (actual.reports > expectedConfirmations + 1) errors.add('excess-reports');
        if (confirmationGapMs == null || confirmationGapMs > 25000) errors.add('background-gap');
      }
      if (expectedConfirmations && actual.confirmed < expectedConfirmations) {
        data.warnings.push('below-expected-confirmations');
        if (!actual.confirmed) errors.add('silent-steady-phase');
      }
    }
    windows[name] = { startMs, durationMs, counts: actual, expectedConfirmations, confirmationGapMs,
      confirmationRate: rate(actual), ...data };
    for (const reason of data.warnings) warnings.add(reason);
    if (!data.qualified) warnings.add('insufficient-steady-coverage');
  }
  for (const t of Object.values(transitionsByName)) {
    if (t.missing) warnings.add('missing-transition-ticks');
    if (t.uncertain) warnings.add('transition-attribution-gaps');
    if (t.unreadable) warnings.add('unreadable-transition-metadata');
  }
  const complete = !errors.size;
  return {
    ...identity, complete, qualified: complete && !warnings.has('insufficient-steady-coverage'),
    elapsedMs: end?.atMs ?? clock, failure: end?.failure ?? null, ownerExit: end?.ownerExit ?? null,
    forwards: end?.forwards ?? null, counts, confirmationRate: rate(counts), actions: times,
    phases: windows, transitions: transitionsByName, warnings: [...errors, ...warnings],
  };
}

function stats(values) {
  const sorted = values.filter(uint).sort((a, b) => a - b);
  const n = sorted.length;
  return {
    n, min: sorted[0] ?? null,
    median: n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null,
    p95: n ? sorted[Math.ceil(0.95 * n) - 1] : null, peak: sorted.at(-1) ?? null,
  };
}

function timings(measured) {
  return { visibleMs: stats(measured.map(t => t.visibleMs)), ms: stats(measured.map(t => t.ms)) };
}

function candidate(mode, group, variant, sessions) {
  const runs = sessions.filter(s => s.variant === variant && s.group === group);
  const planned = mode === 'Full' ? 3 : 1;
  const first = runs.find(s => s.round === 1);
  const firstActions = key => timings(runs.flatMap(s => s.actions[key].slice(0, 1)));
  const ended = runs.filter(s => s.counts);
  const counts = ended.length ? total(ended.map(s => s.counts)) : null;
  return {
    group, variant, observed: runs.length, planned, ended: ended.length,
    qualified: runs.length === planned && runs.every(s => s.qualified),
    launch: firstActions('launch'), firstReopen: firstActions('reopen'),
    cycles: mode === 'Full' && group === 'common' ? timings(first?.actions.reopen ?? []) : null,
    recoverMs: stats(first?.actions.recover.map(a => a.ms) ?? []),
    hideMs: stats(runs.flatMap(s => s.actions.hide.slice(0, 1).map(a => a.ms))),
    exitMs: stats(runs.flatMap(s => s.actions.exit.map(a => a.ms))),
    counts, confirmationRate: rate(counts),
    warnings: [...new Set(runs.flatMap(s => s.warnings))],
  };
}

function comparison(source, dest, runs, full) {
  const group = source.group;
  const windows = c => runs.find(s => s.round === 1 && s.variant === c.variant && s.group === group)?.phases;
  const left = windows(source), right = windows(dest);
  const checks = {};
  function compare(name, base, value, targetPct, warnings) {
    const valid = source.qualified && dest.qualified && base > 0 && value != null;
    const changePct = valid ? 100 * (value - base) / base : null;
    if (!full) warnings.push('incomplete-series');
    if (!valid) warnings.push('missing-comparison');
    const verdict = warnings.length ? 'unverified' : changePct <= targetPct ? 'met' : 'missed';
    checks[name] = { base: base ?? null, value: value ?? null, changePct, targetPct, verdict, warnings };
  }
  for (const name of group === 'common' ? ['idle', 'active', 'tray'] : ['idle', 'tray']) {
    const a = left?.[name], b = right?.[name];
    const warnings = [];
    if ([a, b].some(w => w?.warnings.includes('unreadable-webview-metadata'))) warnings.push('uncertain-process-tree');
    if (group === 'common' && a?.counts && b?.counts
      && ['reports', 'confirmed'].some(k => b.counts[k] + 1 < a.counts[k])) warnings.push('lower-actual-cadence');
    compare(name, a?.privateWsMiB.median, b?.privateWsMiB.median, name === 'tray' ? -40 : -20, warnings);
  }
  const grace = [source, dest].some(row => row.warnings.includes('release-grace-unverified'));
  compare('launch', source.launch.ms.median, dest.launch.ms.median, 10, []);
  compare('firstReopen', source.firstReopen.ms.median, dest.firstReopen.ms.median, 10,
    grace ? ['release-grace-unverified'] : []);
  return { group, reference: source.variant, variant: dest.variant, checks };
}

export function summarize(records) {
  check(Array.isArray(records) && records.length);
  const header = headerOf(records[0]);
  const { mode } = header;
  const plan = expected(mode);
  const remaining = new Map(plan.map(row => [id(row), row]));
  const runs = [];
  let identity, rows;
  function finish(end) {
    runs.push(session(header, identity, rows, end));
    identity = rows = undefined;
  }
  for (let i = 1; i < records.length; ++i) {
    const row = records[i];
    check(row && typeof row === 'object');
    if (row.kind === 'start') {
      if (identity) finish(null);
      fields(row, 'kind variant group round');
      check(variants.includes(row.variant) && ['default', 'common'].includes(row.group) && uint(row.round));
      identity = remaining.get(id(row));
      check(identity);
      remaining.delete(id(row));
      rows = [];
    } else {
      check(identity);
      if (row.kind === 'end') finish(row);
      else rows.push(row);
    }
  }
  if (identity) finish(null);
  const missing = [...remaining.values()];
  const complete = !missing.length && runs.every(r => r.complete);
  const qualified = complete && runs.every(r => r.qualified);
  const candidates = [], comparisons = [];
  for (const group of mode === 'Soak' ? ['common'] : ['default', 'common']) {
    const set = variants.map(v => candidate(mode, group, v, runs));
    candidates.push(...set);
    if (mode !== 'Full') continue;
    for (const source of set.filter(c => ['Baseline', 'Electron'].includes(c.variant))) {
      for (const dest of set.filter(c => c !== source && c.variant !== 'Baseline')) {
        comparisons.push(comparison(source, dest, runs, qualified));
      }
    }
  }
  const comparable = qualified && mode === 'Full'
    && comparisons.every(pair => Object.values(pair.checks).every(check => check.verdict !== 'unverified'));
  const warnings = new Set(runs.flatMap(r => r.warnings));
  if (missing.length) warnings.add('missing-sessions');
  if (mode === 'Full' && !comparable) warnings.add('comparison-limited');
  return {
    header, complete, qualified, comparable, planned: plan.length, observed: runs.length,
    missing, runs, candidates, comparisons, warnings: [...warnings],
  };
}

const groups = { common: '共同任务', default: '各自默认' };
const phaseLabel = { idle: '空闲', active: '实时', tray: '收起后', resident: '驻留' };
const verdict = { met: '达标', missed: '未达到', unverified: '待核验' };
const fmt = n => n == null ? '—' : String(Number(n.toFixed(3)));
const percent = fraction => fraction == null ? '—' : fmt(fraction * 100) + '%';
const trio = d => [d.median, d.p95, d.peak].map(fmt).join(' / ');
const range = d => d.n ? fmt(d.median) + ' (' + fmt(d.min) + '–' + fmt(d.peak) + ')' : '—';
const trend = d => d.first5m == null && d.last5m == null && d.slopePerHour == null ? '—'
  : [d.first5m, d.last5m, d.delta5m, d.slopePerHour].map(fmt).join(' / ');
const change = row => !row ? '—' : (row.changePct == null ? '—' : fmt(row.changePct) + '%') + ' · ' + verdict[row.verdict];
const label = run => [groups[run.group], run.variant, run.round].join(' · ');

export function markdown(report) {
  const { header, candidates, comparisons, runs } = report;
  const { mode } = header;
  const title = { Probe: '流程验证', Full: '同机性能比较', Soak: '一小时驻留观察' };
  const content = [
    '# Windows ' + title[mode], '',
    '记录 ' + report.observed + ' / ' + report.planned + ' 个会话，' + runs.filter(r => r.qualified).length
      + ' 个通过流程和覆盖检查。' + (report.qualified ? '' : '**存在未完成或不合格的记录，已保留观测结果。**'),
    '', '提交 ' + header.revision.slice(0, 12) + '，Windows ' + header.build + '，PowerShell ' + header.pwsh
      + '，' + header.logical + ' 个逻辑处理器，' + header.ramMiB + ' MiB 内存，每秒采样一次。', '',
    {
      Probe: '每段计划 6 秒，仅检查采集、操作和退出链路，不能用来判断性能目标。',
      Full: '各自默认组反映整套产品取舍。共同任务组使用同一回环服务。不跨组比较，也不把全部变化归因于实现语言。',
      Soak: '每个版本在共同任务下计划收起 60 分钟。请结合句柄、线程和进程变化核查资源增长。独立主机上的其他实验不可直接相减。',
    }[mode],
  ];
  const row = cells => content.push('| ' + cells.map(value => value ?? '—').join(' | ') + ' |');
  const section = (name, note, labels) => {
    content.push('', '## ' + name, '', note, '');
    row(labels);
    row(labels.map(() => '---'));
  };
  if (mode === 'Full') {
    section('相对两种对照的变化',
      '变化率等于候选减对照，再除以对照。负数表示更低。空闲和实时界面的专用工作集中位数目标为降低 20%，收起后为降低 40%。三轮启动、首次唤回的可交互时延中位数回退不超过 10%。',
      ['组别', '对照', '候选', '空闲', '实时', '收起后', '启动', '首次唤回', '待核验原因']);
    for (const pair of comparisons) {
      const { checks } = pair;
      const warnings = [...new Set(Object.values(checks).flatMap(c => c.warnings))];
      row([groups[pair.group], pair.reference, pair.variant,
        ...['idle', 'active', 'tray', 'launch', 'firstReopen'].map(k => change(checks[k])), warnings.join(' · ') || '—']);
    }
    content.push('', 'Baseline 为原版，Web 为新界面，Electron 为进一步优化后的对照。未证明释放等待、进程归属或实际频率相当的项目保留核验提示。目标按原始比值计算，百分比展示至多三位小数。');
  }
  section('启动与首次唤回',
    '每轮只取第一次，单位为毫秒。展示中位数和括号内的最小至最大值。首显按窗口可见计时，可交互按操作条件成立计时。进程首次启动不等于重启整台计算机。',
    ['组别', '候选', '启动 / 唤回次数', '启动首显', '启动可交互', '唤回首显', '唤回可交互', '收起', '退出']);
  for (const c of candidates) row([groups[c.group], c.variant, c.launch.ms.n + ' / ' + c.firstReopen.ms.n,
    range(c.launch.visibleMs), range(c.launch.ms), range(c.firstReopen.visibleMs), range(c.firstReopen.ms),
    range(c.hideMs), range(c.exitMs)]);
  if (mode === 'Full') {
    section('反复打开与断线恢复',
      '取共同任务首轮，包括首次唤回。展示中位数 / P95 / 峰值，单位为毫秒。重连以回环服务恢复后出现新确认为准。',
      ['候选', '唤回次数', '唤回首显', '唤回可交互', '重连次数', '重连耗时']);
    for (const c of candidates.filter(c => c.cycles)) {
      row([c.variant, c.cycles.ms.n, trio(c.cycles.visibleMs), trio(c.cycles.ms), c.recoverMs.n, trio(c.recoverMs)]);
    }
  }
  const windows = runs.flatMap(run => Object.entries(run.phases).map(([name, data]) =>
    ({ run, name, data, title: label(run) + ' · ' + phaseLabel[name] })));
  section('稳态资源',
    '每格按中位数 / 最近秩 P95 / 采样峰值排列。两列内存均为 MiB，不能相加。CPU 为全机百分比，均值按有效时长加权。'
      + (header.schema === 3 ? '按 Windows 作业对象累计时间差计入已退出子进程，两端都核对进程归属。' : '仅含相邻 PerfProc 进程集合一致的区间。'),
    ['组别 · 候选 · 轮次 · 阶段', '专用工作集', 'Private Bytes', 'CPU %', 'CPU 均值 %', '线程', '句柄', '进程']);
  for (const { title, data: d } of windows) {
    row([title, trio(d.privateWsMiB), trio(d.privateBytesMiB), trio(d.cpuPct), fmt(d.cpuPct.mean),
      trio(d.threads), trio(d.handles), trio(d.processes)]);
  }
  section('测量覆盖',
    '实测时长从计划起点至最后一次观测。有效点至少 85%，最大缺口不超过三个周期，CPU 差分覆盖至少 75%。缺失和归属不明会中断积分。CPU 均值不含进入本段之前的时间。',
    ['组别 · 候选 · 轮次 · 阶段', '实测 / 计划秒', '有效 / 观测 / 计划点', '最大缺口 ms', 'CPU 覆盖', '质量', '警告']);
  for (const { title, data: d } of windows) row([title, fmt(d.elapsedMs / 1000) + ' / ' + fmt(d.durationMs / 1000),
    [d.used, d.observed, d.planned].join(' / '), d.maxGapMs, percent(d.cpuCoverage), d.qualified ? '通过' : '不足',
    d.warnings.join(' · ') || '无']);
  const long = windows.filter(w => w.data.durationMs >= 600_000);
  if (long.length) {
    section('长时变化',
      '每格为首五分钟中位数 / 末五分钟中位数 / 末减首 / 每小时斜率。按经过时间分段，斜率用完整分钟中位数的 Theil–Sen 估计。覆盖不足时留空，短期上升本身不能证明泄漏。',
      ['组别 · 候选 · 轮次 · 阶段', '专用工作集 MiB', 'Private Bytes MiB', 'CPU %', '线程', '句柄', '进程']);
    for (const { title, data: d } of long) row([title, trend(d.privateWsMiB), trend(d.privateBytesMiB),
      trend(d.cpuPct), trend(d.threads), trend(d.handles), trend(d.processes)]);
  }
  section('共同任务上报',
    '汇总已有会话结束计数。成功率为回环服务确认数除以收到的状态请求数，未到达服务的尝试无法计入。授权检查、指标探测与状态请求分别计数。断线实验会有未确认请求。',
    ['候选', '有结束记录 / 计划', '状态请求', '已确认', '成功率', '授权检查', '指标探测', '图片', '退出通知', '意外请求']);
  for (const c of candidates.filter(c => c.group === 'common')) {
    const n = c.counts;
    row([c.variant, c.ended + ' / ' + c.planned, n?.reports, n?.confirmed, percent(c.confirmationRate),
      n?.authorizations, n?.metricProbes, n?.images, n?.exits, n?.unexpected]);
  }
  section('共同任务分段确认',
    '长段按每 10 秒一次列出预期。确认间隔按秒级外部轮询估计，计入首尾。确认少于 90%、间隔超过 25 秒或请求多出一条以上均需复核。这是服务端观测，不能据此推算本机读数成功率或回执到达率。',
    ['候选 · 轮次 · 阶段', '状态请求', '已确认', '预期', '成功率', '授权检查', '最大确认间隔 ms']);
  for (const { run, name, data: d } of windows.filter(w => w.run.group === 'common')) {
    row([[run.variant, run.round, phaseLabel[name]].join(' · '), d.counts?.reports, d.counts?.confirmed,
      d.expectedConfirmations, percent(d.confirmationRate), d.counts?.authorizations, d.confirmationGapMs]);
  }
  section('会话与清理',
    '退出需要主进程正常结束，并在最后连续两次观测中都没有已归属进程或待核查的残留。过渡期缺行、归属异常和采样峰值详见同目录 JSON。采样间隙内的短命进程可能无法观察。',
    ['组别 · 候选 · 轮次', '实测秒', '退出码', '转发次数', '状态请求', '已确认', '结果', '失败与警告']);
  for (const run of runs) row([label(run), fmt(run.elapsedMs / 1000), run.ownerExit, run.forwards,
    run.counts?.reports, run.counts?.confirmed, run.qualified ? '通过' : '待核验',
    [run.failure, ...run.warnings].filter(Boolean).join(' · ') || '无']);
  for (const run of report.missing) row([label(run), null, null, null, null, null, '缺测', 'missing-session']);
  return content.join('\n') + '\n';
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    check(process.argv.length === 3 && process.argv[2]);
    const dir = resolve(process.argv[2]);
    const json = join(dir, 'summary.json'), md = join(dir, 'summary.md');
    check(!existsSync(json) && !existsSync(md));
    const bytes = readFileSync(join(dir, 'series.jsonl'));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const summary = summarize(text.trimEnd().split(/\r?\n/).map(line => JSON.parse(line)));
    const rendered = markdown(summary);
    writeFileSync(json, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
    writeFileSync(md, rendered, { flag: 'wx' });
    if (!summary.qualified) {
      process.stderr.write('SERIES_INCOMPLETE\n');
      process.exitCode = 1;
    }
  } catch {
    process.stderr.write('SERIES_INVALID\n');
    process.exitCode = 2;
  }
}
