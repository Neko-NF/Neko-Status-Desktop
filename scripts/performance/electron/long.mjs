// The five-way reducer remains authoritative for every individual session.
// Its plan and comparison verdicts include two clients absent from this job.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarize } from '../series/summary.mjs';

const variants = ['Baseline','Web','Electron'];
const groups = mode => mode === 'Soak' ? ['common'] : ['default','common'];
const id = r => [r.round,r.variant,r.group].join('/');
function schedule(mode) {
  const expected = [];
  for (let round = 1; round <= (mode === 'Full' ? 3 : 1); ++round) {
    for (let i = 0; i < variants.length; ++i) {
      const variant = variants[(round - 1 + i) % variants.length];
      for (const group of groups(mode)) expected.push(id({ round, variant, group }));
    }
  }
  return expected;
}

// Record a window-policy observation, independent of the memory statistics.
// Only use ticks where the job and the projected process set agree.
function hidden(records) {
  const result = {};
  let sample;
  for (const row of records) {
    if (row.kind === 'start') sample = result[id(row)] = { observed: 0, withRenderer: 0 };
    const p = row.point;
    if (row.kind !== 'tick' || !['tray','resident'].includes(row.phase)
        || !row.job?.matched || !p?.owner || p.ambiguous || p.staleRows || p.missingRows || p.unknownWeb) continue;
    ++sample.observed;
    if (p.renderers) ++sample.withRenderer;
  }
  return result;
}

export function reduceLong(records, mode) {
  const series = summarize(records);
  if (series.header.schema !== 3 || !['Full','Soak'].includes(mode) || series.header.mode !== mode) {
    throw new Error('Expected a job-accounted long session');
  }
  const plan = schedule(mode);
  const runs = series.runs.map(({ legacy, ...run }) => run);
  const actual = runs.map(id);
  if (actual.some(key => !plan.includes(key))) throw new Error('Unexpected session');
  const missing = plan.filter(key => !actual.includes(key));
  const ordered = actual.every((key, index) => key === plan[index]);
  const complete = ordered && !missing.length && runs.every(r => r.complete);
  const qualified = complete && runs.every(r => r.qualified);
  const candidates = series.candidates.filter(c => variants.includes(c.variant))
    .map(({ legacyQualified, ...c }) => c);
  const background = hidden(records);
  const pairs = [];
  for (const group of groups(mode)) {
    for (const [from,to] of [['Baseline','Web'], ['Baseline','Electron'], ['Web','Electron']]) {
      const concerns = new Set();
      if (missing.length || !ordered) concerns.add('incomplete-plan');
      const [a,b] = [from,to].map(variant => {
        const c = candidates.find(c => c.group === group && c.variant === variant);
        if (!c.qualified) concerns.add('incomplete-' + variant);
        if (c.warnings.includes('release-grace-unverified')) concerns.add('release-grace-unverified');
        if (c.warnings.includes('unreadable-webview-metadata')) concerns.add('uncertain-process-tree');
        const first = runs.find(r => r.variant === variant && r.group === group && r.round === 1);
        const h = first && background[id(first)];
        if (variant !== 'Baseline' && (!h?.observed || h.withRenderer !== (variant === 'Web' ? h.observed : 0))) {
          concerns.add('renderer-unverified-' + variant);
        }
        return first?.phases;
      });
      if (group === 'common') {
        const fields = from === 'Web' ? ['reports','confirmed','authorizations'] : ['reports','confirmed'];
        for (const name of mode === 'Soak' ? ['resident'] : ['idle','active','tray']) {
          const x = a?.[name]?.counts, y = b?.[name]?.counts;
          if (!x || !y || fields.some(k => Math.abs(x[k] - y[k]) > 1)) concerns.add('cadence-' + name);
        }
      }
      pairs.push({ group, from, to, eligible: !concerns.size, concerns: [...concerns] });
    }
  }
  return { schema: 1, header: series.header, planned: plan.length, observed: actual.length,
    ordered, missing, complete, qualified, runs, candidates, background, pairs };
}

const label = { Baseline: '旧版', Web: '留窗', Electron: '释放', default: '默认', common: '分享',
  idle: '空闲', active: '实时', tray: '托盘', resident: '驻留' };
const number = x => x == null ? '—' : Number(x.toFixed(3));
export function markdown(result) {
  const lines = ['# Windows Electron · ' + result.header.mode, '',
    '计划 ' + result.planned + ' 轮，采集 ' + result.observed + ' 轮，符合逐轮条件 ' +
      result.runs.filter(r => r.qualified).length + ' 轮。' + (result.qualified ? '逐轮检查通过。' : '全组未通过。'), '',
    '两次长测使用不同主机。只在本次记录内核对，失败轮次的读数仅用于排查。', '',
    '| 版本 | 组别 | 合格轮次 | 启动 ms | 首次唤回 ms | 故障恢复次数 | 恢复 ms |',
    '|---|---|---:|---:|---:|---:|---:|'];
  const row = cells => lines.push('| ' + cells.join(' | ') + ' |');
  for (const c of result.candidates) {
    const n = result.runs.filter(r => r.group === c.group && r.variant === c.variant && r.qualified).length;
    row([label[c.variant], label[c.group], n + '/' + c.planned, number(c.launch.ms.median),
      number(c.firstReopen.ms.median), c.recoverMs.n, number(c.recoverMs.median)]);
  }
  lines.push('', '时间为已观测动作的中位数。旧版分享组启动包含首报，新版配对另计。首轮分段统计包含主进程及子进程。', '',
    '| 版本 | 组别 | 阶段 | 确认 / 计划 | 采样 / 计划 | 最大间隙 ms | 私有工作集中位数 MiB | CPU 均值 % | CPU 覆盖 % |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|');
  for (const r of result.runs.filter(r => r.round === 1)) {
    for (const [phase,p] of Object.entries(r.phases)) {
      row([label[r.variant], label[r.group], label[phase], p.expectedConfirmations ?
        (p.counts?.confirmed ?? '—') + '/' + p.expectedConfirmations : '—',
        p.used + '/' + p.planned, p.maxGapMs, number(p.privateWsMiB.median), number(p.cpuPct.mean), number(100 * p.cpuCoverage)]);
    }
  }
  lines.push('', '旧版与新版在电源查询、探测和授权上仍有差异。下表核对各自的逐轮条件、任务节奏及窗口策略，不推算节省比例。', '',
    '| 组别 | 对照 | 结果 |', '|---|---|---|');
  for (const pair of result.pairs) row([label[pair.group], label[pair.from] + ' / ' + label[pair.to],
    pair.eligible ? '可核对' : pair.concerns.join('、')]);
  lines.push('');
  if (!result.ordered) lines.push('- 测量顺序与计划不符。');
  for (const key of result.missing) lines.push('- 缺少 ' + key);
  for (const r of result.runs.filter(r => !r.qualified)) {
    lines.push('- ' + id(r) + ' ' + [r.failure,...r.warnings].filter(Boolean).join('、'));
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [, ,dir,mode] = process.argv;
    const bytes = readFileSync(join(dir, 'series.jsonl'));
    const rows = new TextDecoder('utf8', { fatal: true }).decode(bytes).trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
    const result = reduceLong(rows, mode);
    if (process.env.GITHUB_SHA && result.header.revision !== process.env.GITHUB_SHA) throw new Error();
    const text = markdown(result);
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    writeFileSync(join(dir, 'summary.md'), text, { flag: 'wx' });
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    if (!result.qualified) {
      console.error('Electron long measurement incomplete. Inspect failed sessions in summary.json.');
      process.exitCode = 1;
    }
  } catch {
    console.error('Electron long measurement evidence unavailable, invalid or output already exists.');
    process.exitCode = 2;
  }
}
