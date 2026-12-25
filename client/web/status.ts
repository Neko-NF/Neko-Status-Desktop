import { active, HISTORY, SAMPLE_MS, type Issue, type Receipt, type Sample, type Selection, type Snapshot } from '../shared/model';

export function time(ms: number, seconds = true) {
  const t = new Date(ms);
  return [t.getHours(), t.getMinutes(), ...(seconds ? [t.getSeconds()] : [])].map(v => String(v).padStart(2, '0')).join(':');
}
export function stamp(ms: number, now: number) {
  const day = new Date(ms);
  return (day.toDateString() === new Date(now).toDateString() ? '' : `${day.getFullYear()}/${day.getMonth()+1}/${day.getDate()} `) + time(ms);
}
function scheduled(ms: number, now: number) {
  // A 24-hour Retry-After need not end on the next local day at a DST boundary.
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return new Date(ms).toDateString() === tomorrow.toDateString() ? '明天 ' + time(ms) : stamp(ms, now);
}
export function age(now: number, at: number, limit: number): boolean {
  return now < at || now - at > limit;
}

export function period(interval: number): string {
  return interval < 60 ? `${interval} 秒` : `${interval / 60} 分钟`;
}

export const issueText: Record<Issue, string> = {
  offline: '暂时联系不上服务。请检查地址和网络。',
  timeout: '等待服务回应超时。请稍后再试。',
  unconfirmed: '没有收到有效确认。请检查服务版本和地址。',
  denied: '验证未通过。请核对凭据和设备绑定。',
  limited: '服务要求稍后再试。',
  invalid: '内容不符合要求，请检查后重试。',
  storage: '无法保存。请检查目录权限、可用空间和配置版本，再退出并重开 Neko。',
  secret: '无法读写加密凭据。请使用原 Windows 账户，或先移除本机凭据。',
  legacy: '本版本已停止分享。请检查旧版进程、活动代理和启动项。',
  unavailable: '当前系统或运行方式不支持此操作。',
  busy: '上一个操作尚未完成，请稍后再试。',
  stale: '连接或授权已改变。请重新核对。',
  integrity: '未通过完整性或发布者验证，已阻止安装。',
  cancelled: '已取消。',
  sessionMonitor: '无法确认 Windows 锁屏状态，已阻止配对和分享。请退出 Neko 后重新打开。',
  internal: '操作未完成，请重新打开 Neko 后再试。',
};
const outcome = { pending: '等候确认', confirmed: '已确认', rejected: '服务拒绝', unknown: '结果未知' };
export function delivery(row: Receipt) {
  if (row.outcome === 'confirmed' && row.imageResult === 'failed') return '图像报错';
  if (row.outcome === 'confirmed' && row.imageResult === 'unknown') return '图像结果未知';
  return outcome[row.outcome];
}
const reasons = { off: '关闭', excluded: '已排除', unavailable: '保护性跳过', retry: '重连跳过', locked: '锁定跳过' };
export function titleResult(row: Selection) {
  return row.title === 'shared' ? '应用和标题' : '标题' + reasons[row.title];
}
export function imageResult(row: Selection, stored?: Receipt['imageResult']) {
  return row.screen !== 'mosaic' ? '截图' + reasons[row.screen]
    : stored === 'stored' ? '保护图已保存'
    : stored === 'failed' ? '保护图处理异常'
    : stored === 'unknown' ? '保护图结果未知'
    : '仅保护图';
}

// The device endpoint uses < 300s. This is a local age warning, not a
// claim about the state currently visible on any remote surface.
export function confirmationLimit(interval: number) {
  return Math.min(299999,Math.max(30000,interval * 2000 + 8000));
}

export const catalogIssue = '发布记录不完整或无法核实，请勿使用该文件。';

export function heading(s: Snapshot, now: number) {
  const live = active(s.stage);
  const recent = s.receipts[0];
  const renewing = s.stage === 'sending' && !s.priorAck && recent?.outcome === 'confirmed';
  const sent = s.beforeReport && !renewing ? undefined : recent;
  const expiredAck = live && !s.priorAck && s.lastAck != null && age(now, s.lastAck, confirmationLimit(s.prefs.interval));
  const next = s.until != null && s.nextAt != null && s.until <= s.nextAt
    ? `${scheduled(s.until, now)} 到时停止` : `${scheduled(s.nextAt ?? s.now, now)} 再试`;
  const rule = s.until ? `至 ${time(s.until, false)}` : '直到暂停或退出';
  const idle = !live || s.stage === 'queued' || s.stage === 'sending';
  // A valid receipt remains the most recent confirmation across routine renewals.
  const offline = s.stage === 'waiting' || s.stage === 'limited';
  let title = '只在本机', line = '当前没有分享任何数据';
  switch (s.stage) {
    case 'local': break;
    case 'ready': line = '已配对，等你选择分享内容'; break;
    case 'paused': title = '已暂停'; line = '不会自动恢复分享'; break;
    case 'expired': title = '时间到了'; line = '分享已按时停止'; break;
    case 'denied': title = '设备验证异常'; line = '已停发，请核对绑定后重新配对'; break;
    case 'limited': title = '服务要求等待'; line = next; break;
    case 'waiting':
      title = s.issue === 'timeout' ? '回应超时' : s.issue === 'unconfirmed' ? '未获确认' : '连接中断';
      line = next;
      break;
    case 'queued':
    case 'sending':
    case 'confirmed':
      title = expiredAck ? '确认已过期'
        : s.priorAck || (s.stage !== 'confirmed' && s.lastAck == null)
          ? (s.stage === 'queued' || s.beforeReport ? '准备发送' : '等待确认') : '正在分享';
      line = `每 ${period(s.prefs.interval)} · ${rule}`;
      break;
  }
  const overdue = live && s.until != null && now >= s.until;
  if (overdue) {
    title = '已到停止时间';
    line = '停发尚未确认，请手动暂停';
  }
  // Local permission has no authority over the old agent. A fresh install
  // cannot promise system-wide privacy before the handoff check succeeds.
  if (!live && s.previous !== 'clear') {
    if (s.stage === 'ready' || s.stage === 'local') title = '本版本未分享';
    line = s.previous === 'running' ? '旧版或活动代理仍在运行'
      : s.previous === 'configured' ? '检测到旧版启动项' : '无法确定旧版运行状态';
  }
  if (s.storageBlocked && !live) {
    title = '设置读取受阻';
    line = s.previous !== 'clear' ? '本版本未分享，请检查旧版' : '本版本已停用配对与分享';
  }
  if (s.sessionMonitorUnavailable && !live) {
    title = '无法检测锁屏';
    line = '已阻止分享，请退出后重开 Neko';
  }
  const ack = s.lastAck == null ? '尚无服务器确认' : `${s.priorAck ? '上轮确认' : '上次确认'} ${stamp(s.lastAck, now)}${expiredAck ? ' · 已过期' : ''}`;
  const signal = s.beforeReport && (offline || s.stage === 'denied') ? '本次未发状态' :
    idle && !!sent && sent.outcome === 'pending' ? '本次待确认' :
    sent?.outcome === 'unknown' ? (s.stage === 'denied' ? '内容可能已送达' : live ? '本次结果未知' : '上次发送结果未知') :
    sent?.outcome === 'rejected' ? (live ? '本次被拒绝' : '上次发送被拒绝') :
    sent?.screen === 'mosaic' ? imageResult(sent, sent.imageResult) :
    sent && sent.screen !== 'off' ? imageResult(sent) :
    sent?.outcome === 'confirmed' && sent.title !== 'off'
      ? sent.title === 'shared' ? '已发送应用和标题' : titleResult(sent) : '';
  return { live, offline, title, line, ack, signal, expiredAck, overdue, attention: !!s.storageBlocked || !!s.sessionMonitorUnavailable || overdue || offline || expiredAck || s.stage === 'denied',
    uncertain: !!sent && (sent.outcome === 'unknown' || sent.outcome === 'rejected' || sent.imageResult === 'failed' ||
      (sent.imageResult === 'unknown' && sent.outcome !== 'pending')) };
}

export type Series = 'cpu' | 'used';
export function percent(point: Sample, key: Series) {
  if (key === 'cpu') return point.cpu;
  return point.used == null || !point.total ? null : 100 * point.used / point.total;
}

const TREND_MS = 5 * 60_000;

// Stop at a clock rewind, even after the older timestamps become plausible again.
// Retire a stalled chart at the same deadline as the latest numbers.
export function readings(samples: Sample[], now: number, snapshotAt = now) {
  const last = samples.at(-1);
  const stale = !!last && (last.at > snapshotAt || age(now,last.at,15_000));
  let start = samples.length;
  while (!stale && start) {
    const at = samples[start-1]!.at;
    if (at >= (samples[start]?.at ?? Infinity) || now - at >= TREND_MS) break;
    start--;
  }
  const points = samples.slice(start);
  const state = !last ? '等待读数' : stale ? '读数过期' : points.length < 2 ? '首次采样'
    : points.length < HISTORY ? '记录中' : '近 5 分钟';
  return { points, now, stale, state };
}
export type Readings = ReturnType<typeof readings>;

// Fixed 0–100% / 5 minute axes. Use the timestamps as the x coordinates,
// break lines at unavailable or missed observations, never insert zeroes.
export function trend({ points, now, stale }: Readings, key: Series) {
  const paths: string[] = [], fill: string[] = [], values: number[] = [];
  let last: number | null = null, endpoint: [number, number] | undefined;
  let path = '', start = 0, end = 0;
  const finish = () => {
    if (path) {
      paths.push(path);
      fill.push(path + `L${end} 36H${start}Z`);
    }
    path = '';
    last = null;
  };
  for (const sample of points) {
    const n = percent(sample, key);
    if (n == null || n < 0 || n > 100 || !Number.isFinite(n)) {
      finish();
      continue;
    }
    if (last != null && sample.at - last >= SAMPLE_MS * 1.5) finish();
    const x = Math.round(2000 * (1 - (now - sample.at) / TREND_MS)) / 10;
    const y = Math.round((33 - n * 0.3) * 10) / 10;
    if (!path) start = x;
    path += `${path ? 'L' : 'M'}${x} ${y}`;
    last = sample.at;
    end = x;
    values.push(n);
    if (sample === points.at(-1)) endpoint = [x, y];
  }
  finish();
  return {
    path: paths.join(''), area: fill.join(''), endpoint,
    summary: stale ? '读数过期，等待重新采样' : !values.length ? '没有读数' :
      (endpoint ? '' : '本次暂无读数，') +
      `近 5 分钟内 ${values.length} 个读数，最低 ${Math.round(Math.min(...values))}%，最高 ${Math.round(Math.max(...values))}%`,
  };
}
