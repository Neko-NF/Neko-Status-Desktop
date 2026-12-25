'use strict';

// An in-memory, deliberately disconnected interaction study. "Receipts" below are fixture events.
const $ = (id) => document.getElementById(id);
const panel = $('flyout');
const screenArea = $('screen');
const fields = {
  device: ['设备状态与前台活动', '设备凭据、指纹、版本、会话、电源及应用信息。CPU、内存仅本机可见。'],
  full: ['整屏截图', '桌面与其他可见窗口，遮挡「私人笔记」'],
  thumb: ['活动窗口缩略图', '仅当前窗口，「私人笔记」不发送']
};
const symbols = {
  back: '<path d="M19 12H5m6-6-6 6 6 6"/>',
  close: '<path d="m6 9 6 6 6-6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  plug: '<path d="M8.5 3v5m7-5v5M5 8h14M7 8v4a5 5 0 0 0 10 0V8m-5 9v4"/>',
  pause: '<path d="M8 5v14m8-14v14" stroke-width="3"/>',
  shield: '<path d="M12 2.5 4 6v5q0 6 8 10 8-4 8-10V6Z"/><path d="m9 11 2 2 4-4"/>',
  radio: '<path d="M3 8q9-8 18 0M6 12q6-6 12 0m-9 4q3-3 6 0"/><circle cx="12" cy="19" r="1" fill="currentColor"/>',
  blocked: '<path d="m4 4 16 16M3 8l2-1m4-2q6-2 12 3M6 12q2-2 4-2m4 0q2 0 4 2m-9 4q3-3 6 0"/><circle cx="12" cy="19" r="1"/>',
  sync: '<path d="M20 12a8 8 0 1 0-2 5M20 5v7h-7"/>',
  cat: '<path d="M4 9 4 4l5 3a12 12 0 0 1 6 0l5-3v5q2 7-1 9-7 4-14 0-3-2-1-9Z"/><path d="M9 12v2m6-2v2"/>',
  quiet: '<path d="M4 9 4 4l5 3a12 12 0 0 1 6 0l5-3v5q2 7-1 9-7 4-14 0-3-2-1-9Z"/><path d="M7 13q1 2 3 0m4 0q1 2 3 0"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/>',
  warning: '<path d="M12 3 2 20h20Z"/><path d="M12 9v4m0 3v.3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>'
};
function icon(name) {
  return '<svg class="icon" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true">'+symbols[name]+'</svg>';
}
const none = () => ({ device:false, full:false, thumb:false });
const chosen = (map) => Object.keys(fields).filter(key => map[key]);
let state;
let nextTimer;
let lastControl;
let lastScroll;
function reset(scene) {
  clearTimeout(nextTimer);
  const first = scene === 'first';
  state = {
    scene,
    name: scene === 'wide' ? '书房靠窗的工作电脑 · 一台用于绘图和远程协作的 Windows 设备' : '书房电脑',
    page: 'home',
    status: first ? 'local' : scene === 'offline' ? 'offline' : scene === 'stale' ? 'stale' : 'active',
    grant: first ? none() : {device:true,full:true,thumb:false},
    draft: none(),
    protected: true,
    confirmed: first ? null : scene === 'offline' || scene === 'stale' ? '14:32:08' : '14:35:12',
    snapshot: scene === 'stale' ? '14:29:18' : '14:35:20',
    now: '14:35:20',
    online: scene !== 'offline',
    lastResult: '',
    pending: scene === 'offline' ? ['device'] : [],
    trace: [],
  };
  lastControl = null;
  lastScroll = 0;
  panel.hidden = false;
  render('heading', true);
  if (!state.online) nextTimer = setTimeout(reconnect, 30000);
}
const running = () => ['active','offline','connecting','awaiting','stale'].includes(state.status);
const blocked = () => state.scene === 'unsafe' && (state.grant.full || state.grant.thumb);
const localOnly = () => state.status === 'local' || state.status === 'revoked';
const frozen = () => ['pausing', 'revoking'].includes(state.status);
const stale = () => state.scene === 'stale';
const time = (value) => '<time>'+value+'</time>';
const closeControl = '<button class="square" id="hide" title="收起到托盘 (Esc)" aria-label="收起到托盘">'+icon('close')+'</button>';
const titles = {
  active: '正在分享', local: '仅本机可见', paused: '分享已暂停', pausing: '正在暂停…',
  revoked: '授权已撤回', revoking: '正在撤回…', offline: '连接中断', connecting: '正在重连…',
  awaiting: '等待服务器确认', stale: '本机读数已过期'
};
function title() {
  if (state.status === 'active' && blocked()) return state.grant.device ? '仅分享设备状态' : '已拦截图像';
  return titles[state.status];
}
function subtitle() {
  if (state.status === 'local') return '尚未配置分享';
  if (state.status === 'revoked') return '采集画面和发送均已停止';
  if (state.status === 'paused') return '不会自动恢复';
  if (frozen()) return '正在停止采集并清空队列';
  if (state.status === 'offline') return 'demo.example · 30 秒后重试';
  if (state.status === 'connecting') return '正在连接 demo.example';
  if (state.status === 'awaiting') return '已连接 · 最新状态已发出';
  if (stale()) return '上次采样 '+state.snapshot+' · 暂停发送';
  return 'demo.example · 每 30 秒';
}
function labelFor(key) {
  if (!state.grant[key]) return '关闭';
  if (frozen()) return '停止中';
  if (state.status === 'paused') return '已暂停';
  if (stale()) return '暂停发送';
  if (key === 'device') return ['offline','connecting'].includes(state.status) ? '待发送' : '开启';
  if (blocked()) return '已拦截';
  if (state.status === 'offline' || state.status === 'connecting') return '开启，暂不采集';
  return '开启';
}
function receipt() {
  if (!state.confirmed) return '<div class="line receipt">'+icon('clock')+'服务器尚未确认过任何数据</div>';
  return '<div class="line receipt">'+icon('clock')+'上次服务器确认 '+time(state.confirmed)+'</div>';
}
function notice() {
  if (frozen()) return '尚未确认停止，请稍候。';
  if (state.status === 'revoked') return '待发送内容已清空。撤回不会删除已送达的记录。';
  if (state.status === 'paused') return '画面采集已停止，待发送内容已清空。';
  if (state.status === 'local') return '所有分享都已关闭，仍可在这里查看电脑状态。';
  if (state.status === 'offline') return '只保留最新设备状态，恢复后不补发旧截图。';
  if (state.status === 'connecting') return '尚未连接，旧截图不会补发。';
  if (state.status === 'awaiting') return '服务器还没回复，暂时保留上次确认时间。';
  if (stale()) return '没有新的本机数据，将停止外发，直到重新采样。';
  if (blocked()) return '无法遮挡敏感窗口，已停止发送所有图像。';
  if (state.lastResult) return state.lastResult;
  if (state.grant.full || state.grant.thumb) return '「私人笔记」隐藏标题，画面受保护';
  return '已关闭屏幕采集。';
}
function picture() {
  return '<section class="shutter" aria-label="分享状态">'+$('shutter').innerHTML+
    '<div><h2>'+title()+'</h2><p>'+subtitle()+'</p></div></section>';
}
function quickActions() {
  if (localOnly()) return '<button class="primary" id="inspect">选择分享内容</button>';
  if (state.status === 'paused') return '<button class="secondary" id="revokeAll">撤回全部授权</button><button class="primary" id="inspect">检查并恢复…</button>';
  return '<button class="secondary" id="inspect" '+(frozen()?'disabled':'')+'>查看与撤回</button><button class="primary" id="pause" '+(frozen()?'disabled':'')+'>'+icon('pause')+(frozen()?'正在停止…':'暂停分享')+'</button>';
}
function actionStrip() {
  const retry = state.status === 'offline' || (state.status === 'stale' && stale());
  return '<div class="connection">'+receipt()+
    (retry?'<button class="text-button" id="retry">'+icon('sync')+(stale()?'重新采样':'立即重试')+'</button>':'')+'</div>';
}
function home() {
  const warning = ['offline','stale'].includes(state.status) || (blocked() && running());
  return '<header><h1 id="heading" tabindex="-1">'+state.name+'</h1>'+
    '<span class="timestamp">本机 '+time(state.snapshot)+'</span>'+closeControl+'</header>'+
    '<dl class="metrics"><div><dt>CPU</dt><dd>26<small>%</small></dd></div>'+
    '<div><dt>内存</dt><dd>'+(stale()?'<span class="unknown">不可用</span>':'9.4 <small>/ 16.0 GB</small>')+'</dd></div>'+
    '<div><dt>电源</dt><dd class="power">'+icon('plug')+'已连接</dd></div></dl>'+
    picture()+'<div class="body">'+
    '<dl class="scopes">'+Object.keys(fields).map((key) =>
      '<div class="scope"><dt>'+fields[key][0]+'</dt><dd class="'+(state.grant[key] && running()?'allowed':'')+'">'+labelFor(key)+'</dd></div>').join('')+'</dl>'+
    '<p class="line notice '+(warning?'warning':'')+'">'+icon(warning?'warning':state.status==='paused'?'lock':'shield')+'<span>'+notice()+'</span></p>'+
    actionStrip()+'</div>';
}
function preview() {
  const map = running() ? state.grant : state.draft;
  const hires = map.full;
  const thumbnail = map.thumb;
  const image = hires || thumbnail;
  const concealed = state.protected;
  const cover = image && state.scene === 'unsafe' && concealed;
  let caption;
  if (!image) caption = '未选图像，不采集画面。';
  else if (!concealed) caption = '模拟保护前的桌面，未读取真实屏幕。';
  else if (cover) caption = '遮挡规则失效，整张图都不发送。';
  else if (hires && thumbnail) caption = '整屏已遮挡，活动窗口缩略图不发送。';
  else if (hires) caption = '「私人笔记」的标题和画面都已遮挡。';
  else caption = '前台是「私人笔记」，不发送缩略图。';
  const empty = !image || cover || (!hires && concealed);
  const content = empty ?
    '<div class="no-capture">'+icon('lock')+(!image?'不分享图像':'图像已拦截')+'</div>' :
    '<div class="sample '+(!hires?'single':'')+'" aria-hidden="true">'+
    '<div class="notes '+(concealed?'masked':'')+'">'+(concealed?icon('lock')+'已遮挡':'<b>私人笔记</b><span>周末的旅行计划</span><i></i><i></i>')+'</div></div>';
  return '<section class="demo" aria-label="合成桌面演练"><div class="demo-top"><b>合成桌面</b>'+
    '<div role="group" aria-label="保护效果对比">'+
    '<button id="raw" aria-pressed="'+(!concealed)+'" '+(!image?'disabled':'')+'>保护前</button>'+
    '<button id="safe" aria-pressed="'+concealed+'" '+(!image?'disabled':'')+'>保护后</button></div></div>'+
    content+'<p id="caption">'+caption+'</p></section>';
}
function inspect() {
  const active = running() || frozen();
  const setting = localOnly();
  const list = Object.entries(fields).map(([key,[name,hint]]) => {
    const description = '<span><b>'+name+'</b><small>'+hint+'</small></span>';
    if (active) return '<div class="field">'+description+(state.grant[key]?
      '<button id="revoke-'+key+'" class="text-button" aria-label="撤回'+name+'" '+(frozen()?'disabled':'')+'>'+(key==='device'?'撤回全部':'撤回')+'</button>':'<span class="muted">未授权</span>')+'</div>';
    return '<label class="field">'+description+'<input id="field-'+key+'" type="checkbox" '+(state.draft[key]?'checked':'')+(key!=='device'&&!state.draft.device?' disabled':'')+' aria-label="'+name+'"></label>';
  }).join('');
  return '<header><button id="back" aria-label="返回设备状态" class="square">'+icon('back')+'</button>'+
    '<h1 id="heading" tabindex="-1">'+(active?'查看与撤回':setting?'选择分享内容':'检查分享范围')+'</h1>'+closeControl+'</header>'+
    '<div class="inspection"><p class="destination"><b>demo.example</b> · 每 30 秒</p>'+
    '<p class="explain">'+(active?title()+'。可随时撤回，新增内容请先暂停。':
      (setting?'尚未分享。':'已暂停。')+'图像需随设备状态发送。')+'</p>'+
    preview()+'<div class="fields">'+list+'</div>'+
    '<p class="muted footnote">'+(active?'撤回会停止后续发送，已发出的内容仍可能送达。':
      (setting?'演练不会连接真实服务器。':'确认恢复时会撤回已取消勾选的授权。'))+'</p></div>';
}
function privacyActions() {
  const active = running() || frozen();
  const setting = localOnly();
  const confirmText = setting ? '同意并开始分享' : '确认恢复分享';
  const bottom = active ?
    '<button id="revokeAll" class="secondary" '+(frozen()?'disabled':'')+'>撤回全部授权</button><button class="primary" id="pause" '+(frozen()?'disabled':'')+'>'+icon('pause')+(frozen()?'正在停止…':'暂停分享')+'</button>' :
    (setting ? '<button id="cancel" class="secondary">仅在本机查看</button>' : '<button id="revokeAll" class="secondary">撤回全部授权</button>')+
    '<button id="agree" class="primary" '+(!state.draft.device?'disabled':'')+'>'+confirmText+'</button>';
  return bottom;
}
function render(focus, top=false) {
  const saved = document.activeElement?.id;
  const scroll = $('content')?.scrollTop ?? 0;
  panel.dataset.state = state.status;
  panel.dataset.closed = String(!running() || stale());
  panel.dataset.attention = String(['offline','connecting','stale'].includes(state.status) || (blocked() && running()));
  const isHome = state.page === 'home';
  screenArea.innerHTML = '<div id="content">'+(isHome ? home() : inspect())+'</div><footer>'+(isHome ? quickActions() : privacyActions())+'</footer>';
  $('clock').textContent = state.now.slice(0,5);
  $('network').innerHTML = icon(state.online?'radio':'blocked');
  displayTray();
  $('content').scrollTop = top ? 0 : scroll;
  const destination = focus || saved;
  if (!panel.hidden && destination) {
    const next = $(destination);
    if (next && !next.disabled) next.focus({preventScroll:true});
    else $('heading').focus({preventScroll:true});
  }
}
function displayTray() {
  const action = (panel.hidden?'打开':'收起')+' Neko，'+title()+'，整屏截图'+labelFor('full');
  $('tray').setAttribute('aria-expanded', String(!panel.hidden));
  $('tray').setAttribute('aria-label', action);
  $('tray').setAttribute('title',action);
  $('tray').innerHTML = icon(running() && !stale()?'cat':'quiet')+'<span>Neko</span>'+
    (panel.hidden?'<small>'+title()+'</small>':'');
}
function tell(text) { $('live').textContent = text; }
function hide() {
  if (panel.hidden) return;
  lastScroll = $('content').scrollTop;
  panel.hidden = true;
  displayTray();
  $('tray').focus();
}
function reopen() {
  panel.hidden = false;
  displayTray();
  $('content').scrollTop = lastScroll;
  const previous = lastControl && $(lastControl);
  (previous && !previous.disabled ? previous : $('heading')).focus({preventScroll:true});
}
function viewPrivacy() {
  state.page = 'privacy';
  state.draft = {...state.grant};
  state.protected = true;
  render('heading',true);
}
function returnHome() {
  state.page = 'home';
  state.draft = none();
  state.protected = true;
  render('inspect',true);
}
function stop(revoke) {
  clearTimeout(nextTimer);
  state.status = revoke ? 'revoking' : 'pausing';
  state.pending = [];
  state.trace.push('cancel-pending');
  tell(subtitle());
  state.page = 'home';
  state.draft = none();
  render('heading',true);
  nextTimer = setTimeout(() => {
    state.status = revoke ? 'revoked' : 'paused';
    if (revoke) state.grant = none();
    state.trace.push(revoke ? 'revoked' : 'paused');
    state.lastResult = '';
    tell(title()+'。'+notice());
    render();
  },420);
}
function revokeField(key) {
  if (!state.grant[key]) return;
  if (key === 'device') return stop(true);
  state.grant[key] = false;
  state.pending = state.pending.filter((item)=>item!==key);
  if (state.status === 'awaiting') {
    clearTimeout(nextTimer);
    state.trace.push('ignore-old-receipt');
    state.status = 'active';
  }
  state.trace.push('revoked-'+key);
  state.protected = true;
  state.lastResult = '';
  if (!chosen(state.grant).length) return stop(true);
  tell(fields[key][0]+'授权已撤回，不再发送。');
  render('heading',true);
}
function retryStatus() {
  if (stale()) {
    state.scene = 'daily';
    state.snapshot = '14:35:20';
    sendLatest('resampled');
    return;
  }
  reconnect(false);
}
function reconnect(automatic = true) {
  if (state.status !== 'offline') return;
  clearTimeout(nextTimer);
  if (automatic) advance(30);
  state.status = 'connecting';
  state.trace.push('connecting');
  render();
  tell('正在重连');
  nextTimer = setTimeout(() => {
    state.online = true;
    sendLatest('reconnected');
  },650);
}
function advance(seconds) {
  const [h,m,s] = state.now.split(':').map(Number);
  const tick = (h*3600+m*60+s+seconds)%86400;
  state.now = [Math.floor(tick/3600),Math.floor(tick/60)%60,tick%60]
    .map(part => String(part).padStart(2,'0')).join(':');
}
function sendLatest(origin) {
  clearTimeout(nextTimer);
  const approved = chosen(state.grant).filter(key => !blocked() || key === 'device');
  if (origin === 'reconnected') state.snapshot = state.now;
  // Only the most recent status can wait. Pictures must be freshly sampled after link restoration.
  state.pending = [];
  const sent = origin === 'reconnected' ? ['device'] : approved;
  if (!sent.length) {
    state.status = 'active';
    render();
    return;
  }
  state.trace.push('send-'+sent.join('+'));
  state.status = 'awaiting';
  render();
  tell('连接已建立，等待服务器确认。');
  nextTimer = setTimeout(() => {
    state.status = 'active';
    state.trace.push('confirmed');
    advance(1);
    state.confirmed = state.now;
    state.lastResult = origin === 'reconnected' ? '已恢复，仅发送 1 条最新状态。旧截图未补发。' :
      origin === 'resampled' ? '本机已重新采样，服务器已确认新状态。' : '服务器已确认新范围内的首次发送。';
    render();
    tell(notice());
  },1150);
}
function agree() {
  if (!state.draft.device || running() || frozen()) return;
  state.grant = {...state.draft};
  state.page = 'home';
  state.protected = true;
  state.draft = none();
  state.lastResult = '';
  if (!state.online) {
    state.status = 'offline';
    state.pending = ['device'];
    nextTimer = setTimeout(reconnect,30000);
  } else if (stale()) state.status = 'stale';
  else sendLatest('consent');
  render('heading',true);
}
const actions = {
  hide, inspect:viewPrivacy, cancel:returnHome, back:returnHome, agree,
  retry:retryStatus, pause:()=>stop(false), revokeAll:()=>stop(true),
  raw:()=> { state.protected=false; render('raw'); tell($('caption').textContent); },
  safe:()=> { state.protected=true; render('safe'); tell($('caption').textContent); }
};
panel.addEventListener('focusin', event=>{
  if (event.target.id !== 'hide') lastControl = event.target.id;
});
panel.addEventListener('click',(event)=>{
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  if (button.id.startsWith('revoke-')) revokeField(button.id.slice(7));
  else if (actions[button.id]) actions[button.id]();
});
panel.addEventListener('change',(event)=>{
  const input = event.target;
  if (input.type !== 'checkbox') return;
  state.draft[input.id.slice(6)] = input.checked;
  if (!state.draft.device) state.draft = none();
  state.protected = true;
  render(input.id);
  tell($('caption').textContent);
});
$('scene').addEventListener('change',()=>reset($('scene').value));
$('reset').addEventListener('click',()=>reset($('scene').value));
$('mode').addEventListener('change',()=> document.documentElement.dataset.theme = $('mode').value);
$('tray').addEventListener('click',()=>panel.hidden ? reopen() : hide());
document.addEventListener('click',(event)=>{
  if (event.target === $('workspace') || event.target === document.body) hide();
});
document.addEventListener('keydown',(event)=>{
  if (panel.hidden || event.target.closest('.tools')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (state.page === 'privacy') returnHome(); else hide();
  }
  if (event.key === 'Tab' && panel.contains(event.target)) {
    const focusables = [...panel.querySelectorAll('button:enabled,input:enabled')];
    const first = focusables[0], last = focusables[focusables.length-1];
    if ((event.shiftKey && [first,$('heading')].includes(event.target)) || (!event.shiftKey && event.target===last)) {
      event.preventDefault();
      (event.shiftKey?last:first).focus();
    }
  }
});
const query = new URLSearchParams(location.search);
if ([...$('scene').options].some(o=>o.value===query.get('scene'))) $('scene').value = query.get('scene');
if (['dark','light'].includes(query.get('mode'))) $('mode').value = query.get('mode');
document.documentElement.dataset.theme = $('mode').value;
reset($('scene').value);
