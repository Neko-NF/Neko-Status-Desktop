// Pure reduction of a steady phase. V3 adds independent job accounting.
// The collector includes BOTH boundary ticks. Its first CPU delta belongs
// to the preceding phase and must never count towards the new phase.
const MINUTE = 60_000;
const EDGE = 5 * MINUTE;
const MIB = 1024 * 1024;
const tickFields = ['kind', 'phase', 'phaseStartMs', 'atMs', 'readMs', 'failure', 'point'];
const counters = [
  'processes', 'ambiguous', 'missingRows', 'missingAppRows', 'missingWebRows',
  'staleRows', 'conflicts', 'unreadableWeb', 'web', 'webHosts', 'profileMatches',
  'profileHosts', 'treeWeb', 'cachedWeb', 'unknownWeb', 'renderers',
  'privateWs', 'privateBytes', 'threads', 'handles',
];
const pointFields = [...counters, 'owner', 'cpuPct', 'cpuSpan100ns'];
const uint = n => Number.isSafeInteger(n) && n >= 0;
const round = n => n === null ? null : Number(n.toFixed(5));
const requireValid = ok => {
  if (!ok) throw new Error('Invalid steady-state recording');
};

function fields(record, allowed) {
  requireValid(record && typeof record === 'object' && !Array.isArray(record)
    && Object.keys(record).length === allowed.length && allowed.every(k => Object.hasOwn(record, k)));
}

// Transitions share this closed schema but carry a null phaseStartMs.
export function validateTick(t, phase, startMs, priorMs = -1, jobs = false) {
  fields(t, jobs ? [...tickFields, 'job'] : tickFields);
  requireValid(t.kind === 'tick' && t.phase === phase && t.phaseStartMs === startMs);
  requireValid(uint(t.atMs) && t.atMs >= (startMs ?? 0) && t.atMs > priorMs
    && uint(t.readMs) && uint(t.atMs + t.readMs));
  const p = t.point;
  if (jobs && t.job !== null) {
    fields(t.job, ['at100ns', 'total100ns', 'created', 'active', 'matched']);
    const { at100ns, total100ns, created, active, matched } = t.job;
    requireValid(uint(at100ns) && at100ns >= t.atMs * 10_000
      && at100ns < (t.atMs + t.readMs + 1) * 10_000
      && uint(total100ns) && uint(created) && created > 0 && uint(active) && active <= created
      && typeof matched === 'boolean' && (!matched || p?.processes === active));
  }
  if (t.failure !== null) {
    requireValid(['counters', 'metadata', 'projection'].includes(t.failure) && p === null);
    return;
  }
  fields(p, pointFields);
  requireValid(typeof p.owner === 'boolean' && counters.every(k => uint(p[k])));
  requireValid(p.missingRows === p.missingAppRows + p.missingWebRows && p.conflicts <= p.ambiguous);
  // The executable launched by the runner is neither a WebView2 child
  // nor a renderer. A quiet tree sums counters over an empty set.
  const children = p.processes - Number(p.owner);
  requireValid(p.web <= children && p.renderers <= children);
  if (!p.processes) requireValid(!p.privateWs && !p.privateBytes && !p.threads && !p.handles);
  requireValid(p.profileMatches + p.treeWeb + p.cachedWeb === p.web
    && p.profileHosts <= Math.min(p.profileMatches, p.webHosts)
    && p.webHosts + p.unknownWeb <= p.web);
  if (p.cpuPct === null) requireValid(p.cpuSpan100ns === null);
  else requireValid(Number.isFinite(p.cpuPct) && p.cpuPct >= 0 && p.cpuPct <= 100
    && uint(p.cpuSpan100ns) && p.cpuSpan100ns > 0 && p.processes > 0);
}

function attributed(p, variant, shown, warnings) {
  // An unreadable, unrelated WebView cannot by itself invalidate the owner.
  // Preserve that limitation even when this point can otherwise be used.
  if (p.unreadableWeb) warnings.add('unreadable-webview-metadata');
  let usable = true;
  const reject = reason => { usable = false; warnings.add(reason); };
  if (!p.owner) reject('owner-unobserved');
  if (p.ambiguous) reject('ambiguous-process');
  if (p.conflicts) reject('conflicting-process-metadata');
  if (p.missingRows) reject('missing-counter-row');
  if (p.staleRows) reject('process-identity-mismatch');
  if (p.unknownWeb) reject('unknown-webview-role');
  if (shown && variant !== 'Native' && !p.renderers) reject('renderer-missing');
  if (variant === 'Tauri' && (shown || p.web > 0 || p.renderers > 0)) {
    // A renderer from the right profile does not identify its host. Never
    // transfer proof of ownership between samples or browser hosts.
    if (!p.webHosts || (shown && p.web < 2)) reject('webview-host-missing');
    if (!p.profileHosts || p.profileHosts !== p.webHosts) reject('isolated-webview-profile-unconfirmed');
    if (p.renderers > p.web - p.webHosts) reject('webview-renderer-unconfirmed');
  }
  return usable;
}

function cpuInterval(previous, tick, periodMs, durationMs, jobLogical) {
  const dt = tick.atMs - previous.atMs;
  const span = jobLogical ? tick.job.at100ns - previous.job.at100ns : tick.point.cpuSpan100ns;
  // The sampling clock must fit inside the two reads. Allow 2 ms
  // for stopwatch truncation and scheduling quantization, as in hosted.
  if (span === null || span <= 0 || (!jobLogical && tick.point.processes !== previous.point.processes)
    || dt > 2 * periodMs || span > 2 * periodMs * 10_000
    || span < (dt - previous.readMs - 2) * 10_000
    || span > (dt + tick.readMs + 2) * 10_000) return null;
  const from = previous.atMs - tick.phaseStartMs;
  const to = Math.min(durationMs, from + dt);
  if (to <= from) return null;
  // Never let a late final sample compensate for missing observation time.
  // Preserve the provider-clock weight over the fraction inside the phase.
  let point = tick.point;
  if (jobLogical) {
    // A cumulative per-session total includes exited workers. A fresh pair
    // of equal member counts from PerfProc alone cannot establish this.
    const cpuPct = (tick.job.total100ns - previous.job.total100ns) * 100 / span / jobLogical;
    if (cpuPct < 0 || cpuPct > 100 || tick.job.created < previous.job.created
      || tick.job.created - previous.job.created < tick.job.active - previous.job.active) return null;
    point = { cpuPct };
  }
  return { at: (from + to) / 2, point, weight: span * ((to - from) / dt) };
}

function gap(rows, start, end) {
  let last = start, max = 0;
  for (const { at } of rows) {
    max = Math.max(max, at - last);
    last = at;
  }
  return Math.max(max, end - last);
}

const byValue = (a, b) => a - b;
function middle(sorted) {
  if (!sorted.length) return null;
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}
const median = values => middle(values.sort(byValue));
const weight = rows => rows.reduce((sum, row) => sum + row.weight, 0);

// Use elapsed time, not the first/last N rows. Bin CPU intervals by their
// midpoint. Half-open windows keep the 10-minute case disjoint and give
// every full minute the same support. The terminal gauge still contributes
// to the whole-phase median, P95 and peak.
function trendWindows(rows, durationMs, periodMs, cpu, warnings) {
  const count = Math.floor(durationMs / MINUTE);
  const bins = Array.from({ length: count }, () => []);
  const first = [], last = [];
  for (const row of rows) {
    if (row.at < EDGE) first.push(row);
    if (row.at >= durationMs - EDGE && row.at < durationMs) last.push(row);
    bins[Math.floor(row.at / MINUTE)]?.push(row);
  }
  const enough = (group, start, duration) => cpu
    ? weight(group) >= duration * 10_000 * 0.75
    : group.length >= duration / periodMs * 0.85 && gap(group, start, start + duration) <= 3 * periodMs;
  const minutes = bins.map((group, i) => ({ group, i }))
    .filter(({ group, i }) => enough(group, i * MINUTE, MINUTE));
  const a = enough(first, 0, EDGE);
  const b = enough(last, durationMs - EDGE, EDGE);
  const fit = minutes.length >= count * 0.85;
  if (!a || !b || !fit) warnings.add(cpu ? 'incomplete-cpu-trend' : 'incomplete-sample-trend');
  return { first: a ? first : [], last: b ? last : [], minutes: fit ? minutes : [] };
}

function distribution(rows, windows, key, scale = 1, sortedValues) {
  const value = row => row.point[key] / scale;
  const sorted = sortedValues ?? rows.map(value).sort(byValue);
  const center = group => median(group.map(value));
  const first = windows ? center(windows.first) : null;
  const last = windows ? center(windows.last) : null;
  // Theil–Sen on at most 60 minute medians. Retain the original minute
  // indices across gaps so missing minutes cannot steepen the estimate.
  const minutes = windows?.minutes.map(({ group, i }) => ({ i, value: center(group) })) ?? [];
  const slopes = [];
  for (let i = 0; i < minutes.length; ++i) {
    for (let j = i + 1; j < minutes.length; ++j) {
      const a = minutes[i], b = minutes[j];
      slopes.push(60 * (b.value - a.value) / (b.i - a.i));
    }
  }
  return {
    median: round(middle(sorted)),
    p95: sorted.length ? round(sorted[Math.ceil(0.95 * sorted.length) - 1]) : null,
    peak: sorted.length ? round(sorted.at(-1)) : null,
    first5m: round(first), last5m: round(last),
    delta5m: first === null || last === null ? null : round(last - first),
    slopePerHour: round(median(slopes)),
  };
}

export function metrics(ticks, options) {
  requireValid(Array.isArray(ticks) && options && typeof options === 'object');
  const { variant, shown, durationMs, periodMs = 1000, startMs = ticks[0]?.phaseStartMs } = options;
  const { jobLogical = 0 } = options;
  requireValid(uint(jobLogical) && jobLogical <= 4096);
  requireValid(['Baseline', 'Web', 'Electron', 'Native', 'Tauri'].includes(variant)
    && typeof shown === 'boolean' && uint(startMs) && uint(periodMs) && periodMs > 0
    && uint(durationMs) && durationMs >= 1000 && durationMs <= 60 * MINUTE
    && periodMs <= durationMs && uint(startMs + durationMs + periodMs));
  const phase = ticks[0]?.phase;
  if (ticks.length) requireValid(typeof phase === 'string' && phase.length > 0);
  const planned = Math.ceil(durationMs / periodMs) + 1;
  const warnings = new Set(), points = [], cpu = [];
  let priorMs = -1, previous = null;
  for (const tick of ticks) {
    validateTick(tick, phase, startMs, priorMs, !!jobLogical);
    priorMs = tick.atMs;
    const at = tick.atMs - startMs;
    if (tick.readMs >= periodMs) warnings.add('slow-collector');
    if (at > durationMs + periodMs) warnings.add('late-boundary');
    if (!tick.point) {
      warnings.add('missing-tick');
      warnings.add(tick.failure + '-failure');
      previous = null;
      continue;
    }
    const mismatch = jobLogical && !tick.job?.matched;
    if (mismatch) warnings.add(tick.job ? 'job-membership-mismatch' : 'job-unavailable');
    if (!attributed(tick.point, variant, shown, warnings) || mismatch || at > durationMs + periodMs) {
      previous = null;
      continue;
    }
    if (points.length && points.at(-1).point.processes !== tick.point.processes) {
      warnings.add('process-count-changed');
    }
    if (previous) {
      const interval = cpuInterval(previous, tick, periodMs, durationMs, jobLogical);
      if (interval) cpu.push(interval);
      else warnings.add('cpu-interval-skipped');
    }
    points.push({ at, point: tick.point });
    previous = tick;
  }
  const elapsedMs = ticks.length ? priorMs - startMs : 0;
  const maxGapMs = gap(points, 0, durationMs);
  const cpuWeight = weight(cpu);
  const cpuCoverage = Math.min(1, cpuWeight / (durationMs * 10_000));
  if (ticks.length < planned) warnings.add('missing-tick');
  if (elapsedMs < durationMs) warnings.add('early-boundary');
  if (maxGapMs > 3 * periodMs) warnings.add('excessive-gap');
  if (ticks.length > planned) warnings.add('excess-samples');
  if (points.length < planned * 0.85 || maxGapMs > 3 * periodMs) warnings.add('low-sample-coverage');
  if (cpuCoverage < 0.75) warnings.add('low-cpu-coverage');
  const qualified = !warnings.has('low-sample-coverage') && !warnings.has('low-cpu-coverage')
    && !warnings.has('excess-samples');
  const long = qualified && durationMs >= 2 * EDGE;
  const windows = long ? trendWindows(points, durationMs, periodMs, false, warnings) : null;
  const cpuWindows = long ? trendWindows(cpu, durationMs, periodMs, true, warnings) : null;
  const cpuPct = distribution(cpu, cpuWindows, 'cpuPct');
  cpuPct.mean = cpuWeight ? round(cpu.reduce((sum, row) => sum + row.point.cpuPct * row.weight, 0) / cpuWeight) : null;
  // Preserve the two central integer readings from the same accepted points.
  // Their sum is twice the exact median even for odd counts or half bytes.
  const ws = points.map(row => row.point.privateWs).sort(byValue);
  const privateWsMedianPairBytes = ws.length
    ? [ws[Math.floor((ws.length - 1) / 2)], ws[Math.floor(ws.length / 2)]] : null;
  return {
    qualified, used: points.length, planned, observed: ticks.length, elapsedMs, maxGapMs,
    cpuCoverage, cpuMs: round(cpuWeight / 10_000), cpuIntervals: cpu.length, warnings: [...warnings],
    privateWsMedianPairBytes,
    privateWsMiB: distribution(points, windows, 'privateWs', MIB, ws.map(n => n / MIB)),
    privateBytesMiB: distribution(points, windows, 'privateBytes', MIB),
    threads: distribution(points, windows, 'threads'),
    handles: distribution(points, windows, 'handles'),
    processes: distribution(points, windows, 'processes'),
    cpuPct,
  };
}
