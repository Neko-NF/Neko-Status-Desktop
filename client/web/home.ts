import type { Receipt, Snapshot } from '../shared/model';
import { button, el, escape, setButton, show, text, tool } from './dom';
import { icon, type Icon } from './icons';
import { age, delivery, heading, imageResult, stamp, time, titleResult, trend, type Series } from './status';
import { windowScene } from './window';

function reading(key: Series, caption: string) {
  return `<div class="metric" id="metric-${key}">
    <div class="metric-name">${caption}</div>
    <div class="figure"><b id="${key}-num">—</b><span id="${key}-unit"></span></div>
    <svg id="plot-${key}" class="plot" role="img" aria-label="正在读取" viewBox="-3 0 206 38" preserveAspectRatio="none">
      <defs><linearGradient id="fill-${key}" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".24"/><stop offset="1" stop-color="currentColor" stop-opacity=".02"/></linearGradient></defs>
      <path d="M0 34H200" fill="none" stroke="currentColor" stroke-dasharray="2 3" opacity=".32"/>
      <path class="area" d="" fill="url(#fill-${key})"/>
      <path class="line" d="" vector-effect="non-scaling-stroke" fill="none" stroke-width="1.8" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round"/>
      <circle r="2.8" fill="currentColor" opacity="0"/>
    </svg>
  </div>`;
}
function scopeRow(name: string, symbol: Icon, label: string) {
  return `<div class="scope-line" id="line-${name}">${icon(symbol,18)}<span>${label}</span><b id="scope-${name}"></b></div>`;
}

export function home() {
  return `<div id="primary">
    <header id="top">
      <div class="device"><span class="device-name" id="device"></span><span id="power"></span></div>
      <div class="tools">${tool('history','分享记录','history')}${tool('preferences','设置','tune')}${tool('hide','收回托盘 (Esc)','hide')}</div>
    </header>
    <div class="scroller" id="content" tabindex="-1">
      <section class="scene" id="scene" aria-labelledby="title">
        ${windowScene()}
        <div class="scene-text">
          <h1 id="title" tabindex="-1"></h1>
          <p id="line"></p>
          ${button('retry', '现在重试', 'inline retry','retry',15)}
        </div>
      </section>
      <div class="inside">
        <div id="attention" class="notice" hidden>
          ${icon('warning',18)}<span id="attention-text"></span>${button('resolve','查看','inline')}
        </div>
        <section class="metrics" aria-label="仅本机可见的读数">
          <div class="overline"><h2>本机读数</h2><span id="local-at"></span></div>
          <div class="metric-grid">${reading('cpu', 'CPU 使用率')}${reading('used','已用内存')}</div>
        </section>
        <section class="scope" id="scope-summary" aria-label="当前允许范围">
          <div class="overline"><h2>分享范围</h2>
            <span id="manage-text"></span></div>
          <div id="destination"></div>
          <button type="button" class="inline origin" id="origin" data-action="origin" aria-expanded="false" aria-controls="destination" hidden>
            <bdi id="short-origin" dir="ltr"></bdi>${icon('hide',15)}
          </button>
          ${scopeRow('screen','screen','屏幕截图') + scopeRow('base','pc','设备状态') + scopeRow('title','title','应用与窗口标题')}
        </section>
      </div>
    </div>
    <div class="dock">
      <div class="inside">
        <button id="last" type="button" class="last" data-action="history">
          <span id="stamp-icon">${icon('clock',17)}</span><span class="stamp"><span id="ack"></span><span id="signal"></span></span>${icon('right',15)}
        </button>
      </div>
      <footer class="actions">
      ${button('secondary','','secondary')}${button('primary-action','','primary')}
      </footer>
    </div>
  </div>
  <aside id="rail" aria-label="最近的分享记录">
    <header><h2>分享记录</h2>${button('all-history','查看全部','inline')}</header>
    ${journal('side')}
  </aside>`;
}

export function journal(prefix: string) {
  return `<div class="journal" id="${prefix}-journal">
    <div class="empty" id="${prefix}-empty">
      <div class="paper-mark">${icon('note',40)}</div><h3>还没有分享记录</h3>
      <p>开始分享后，你可以在这里核对发送时间、内容类型和服务器确认。</p>
    </div>
    <ol class="receipts" id="${prefix}-rows"></ol>
    <p class="fine">时间以本机为准。仅保留本次运行最近 12 次发送的类型和结果，不保存标题和图片。退出或移除配对后清空。</p>
  </div>`;
}

function receiptMarkup(r: Receipt, now: number) {
  const kind = r.outcome !== 'confirmed' ? r.outcome : ['unknown','failed'].includes(r.imageResult) ? 'partial' : 'confirmed';
  const symbol: Icon = kind === 'confirmed' ? 'confirm' : kind === 'pending' ? 'clock' : 'warning';
  const start = stamp(r.at,now), sent = start + ' 发送';
  const received = r.acknowledgedAt == null ? '' : stamp(r.acknowledgedAt,now);
  const ack = kind === 'confirmed' && !!received;
  const paired = ack && start.length === 8 && received.length === 8;
  const side = paired ? `<time>${received} 收到确认</time>` : ack ? '' : `<time>${sent}</time>`;
  return `<div class="receipt-icon ${kind}">${icon(symbol,18)}</div><div class="receipt-info">
    <div class="receipt-main"><b>${ack ? sent : delivery(r)}</b>${side}</div>
    <div>设备状态 · ${titleResult(r)} · ${r.imageResult === 'failed' ? '保护图可能已保留' : imageResult(r,r.imageResult)}</div>
    ${!paired && received ? `<div class="receipt-at">${received} 收到状态确认</div>` : ''}
  </div>`;
}

export function paintJournal(prefix: string, s: Snapshot) {
  const target = el(prefix + '-rows');
  const keyset = s.receipts.map(r => [r.id,r.outcome,r.acknowledgedAt,r.imageResult,r.title,r.screen].join(',')).join('|') + ':' + new Date(s.now).toDateString();
  if (target.dataset.items === keyset) return;
  target.dataset.items = keyset;
  const idSet = new Set(s.receipts.map(row => String(row.id)));
  const body = prefix === 'side' ? el(prefix + '-journal') : el('content');
  const before = target.firstElementChild;
  const y = before?.getBoundingClientRect().top;
  const offset = body.scrollTop;
  const map = new Map<string, HTMLElement>();
  for (const node of [...target.children] as HTMLElement[]) {
    const id = node.dataset.id ?? '';
    if (!idSet.has(id)) node.remove();
    else map.set(id, node);
  }
  for (const row of s.receipts.slice().reverse()) {
    const key = String(row.id);
    const node = map.get(key) ?? document.createElement('li');
    const content = receiptMarkup(row, s.now);
    const revision = [row.outcome,row.imageResult,row.title,row.screen,row.acknowledgedAt,new Date(s.now).toDateString()].join();
    if (node.dataset.revision !== revision) {
      node.innerHTML = content;
      node.dataset.revision = revision;
    }
    if (!node.isConnected) {
      node.dataset.id = key;
      target.prepend(node);
    }
  }
  show(prefix + '-empty', s.receipts.length === 0);
  if (offset && before?.isConnected && y != null && before !== target.firstElementChild) {
    body.scrollTop += before.getBoundingClientRect().top - y;
  }
}

function plot(s: Snapshot, key: Series) {
  const svg = el('plot-' + key);
  const data = trend(s.samples, key);
  svg.setAttribute('aria-label', (key === 'cpu' ? 'CPU 使用率' : '内存使用率') + '，' + data.summary);
  svg.querySelector('.line')!.setAttribute('d', data.path);
  svg.querySelector('.area')!.setAttribute('d', data.area);
  const dot = svg.querySelector('circle')!;
  dot.setAttribute('opacity', data.endpoint ? '1' : '0');
  if (data.endpoint) {
    dot.setAttribute('cx', String(data.endpoint[0]));
    dot.setAttribute('cy', String(data.endpoint[1]));
  }
}

function metrics(s: Snapshot, now: number) {
  const point = s.samples.at(-1);
  const late = point && age(now, point.at, 15000);
  const key = String(point?.at) + String(late);
  if (el('local-at').dataset.sample === key) return;
  el('local-at').dataset.sample = key;
  el('local-at').classList.toggle('warning', !!late);
  text('local-at', point ? (late ? '读数过期 · ' : s.samples.length < 2 ? '首次采样 · ' : s.samples.length < 60 ? '记录中 · ' : '近 5 分钟 · ') + time(point.at) : '等待读数');
  const cpu = late ? null : point?.cpu;
  const used = late ? null : point?.used;
  text('cpu-num', cpu == null ? '—' : cpu.toFixed(1));
  text('cpu-unit', cpu == null ? (late ? '已过期' : s.samples.length <= 1 ? '采样中' : '暂无读数') : '%');
  text('used-num', used == null ? '—' : (used / 2**30).toFixed(1));
  text('used-unit', used == null ? (late ? '已过期' : '暂无读数') : `/ ${((point?.total ?? used) / 2**30).toFixed(1)} GiB`);
  const battery = point?.battery;
  const power = late || !point || (point.ac == null && battery == null) ? '电源未知'
    : [point.ac == null ? '' : point.ac ? '已接电' : '电池供电', battery == null ? '' : battery + '%'].filter(Boolean).join(' · ');
  if (el('power').textContent !== power) el('power').innerHTML = icon(point?.ac ? 'power' : 'battery',14) + escape(power);
  plot(s,'cpu'); plot(s,'used');
}

export function paintHome(s: Snapshot, now: number) {
  const h = heading(s, now);
  const scene = el('scene');
  text('device', s.device || '本机');
  el('device').title = s.device;
  scene.dataset.stage = s.stage;
  scene.classList.toggle('private', !h.live);
  scene.classList.toggle('caution', h.attention);
  text('title', h.title); text('line', h.line);
  show('retry', s.stage === 'waiting' && !h.overdue);
  metrics(s,now);
  const prior = s.previous !== 'clear';
  const notice = s.storageBlocked ? '查看本机设置的恢复步骤'
    : s.lockedCredential ? '已保存的凭据被锁定'
    : prior ? '需先检查旧版和活动代理'
    : s.storageWarning ? '本机设置未能正常读取或保存'
    : s.legacy === 'available' ? '检测到旧版偏好，可选择导入'
    : s.legacy === 'damaged' ? '旧版设置不完整，已保留原文件'
    : '';
  show('attention', !!notice); text('attention-text', notice);
  const has = s.paired && s.stage !== 'denied';
  const control = has && (h.live || s.scope.title || s.scope.screen);
  const enabled = h.live ? 1 + Number(s.scope.title) + Number(s.scope.screen) : 0;
  text('manage-text',enabled ? `允许 ${enabled} 项` : '全部关闭');
  text('destination', s.paired ? s.endpoint : '尚未连接服务');
  el('destination').classList.toggle('unpaired',!s.paired);
  const long = s.paired && s.endpoint.length > 36;
  el('scope-summary').classList.toggle('long-host',long);
  show('origin',long);
  const expanded = el('origin').getAttribute('aria-expanded') === 'true';
  if (long) {
    const label = expanded ? '收起完整服务地址' : '查看完整服务地址';
    const shown = expanded ? '收起完整服务地址' : s.endpoint.split('//')[0] + '//…' + s.endpoint.slice(-20);
    el('origin').setAttribute('aria-label',expanded ? label : shown + '，' + label);
    el('origin').title = label;
    text('short-origin',shown);
  }
  show('destination',!long || expanded);
  el('primary').classList.toggle('advised',!!notice);

  for (const [name, enabled, value] of [
    ['base', h.live, '在线与电源'],
    ['title', h.live && s.scope.title, '允许'],
    ['screen', h.live && s.scope.screen, '仅限 16 × 10 色块'],
  ] as const) {
    text('scope-' + name, enabled ? value : '关闭');
    el('line-' + name).classList.toggle('granted', enabled);
  }
  text('ack', h.ack);
  text('signal', h.signal);
  el('last').classList.toggle('concern', h.uncertain || h.expiredAck);
  if (h.live) {
    setButton('secondary','查看与撤回','shield');
    setButton('primary-action','暂停分享','pause');
  } else if (s.sessionMonitorUnavailable || s.storageBlocked) {
    setButton('secondary',control ? '查看与撤回' : '隐私试算',control ? 'shield' : 'privacy');
    setButton('primary-action','查看原因','shield');
  } else if (s.lockedCredential || s.stage === 'denied') {
    setButton('secondary','隐私试算','privacy');
    setButton('primary-action','处理配对','link');
  } else {
    setButton('secondary',control ? '查看与撤回' : '隐私试算',control ? 'shield' : 'privacy');
    if (prior) setButton('primary-action','检查旧版','archive');
    else setButton('primary-action',has ? '核对分享范围' : '连接服务',has ? 'play' : 'link');
  }
  el('primary-action').setAttribute('aria-keyshortcuts',h.live ? 'Control+.' : 'Control+Enter');
  if (window.matchMedia('(min-width: 860px)').matches) paintJournal('side',s);
}
