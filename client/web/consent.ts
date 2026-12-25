import { LIMITS, active, type Example, type Limit, type Scope, type Selection, type Snapshot } from '../shared/model';
import { button, callout, disabled, el, escape, options, setButton, text } from './dom';
import { icon } from './icons';
import { endpoint } from '../shared/validate';
import { subject } from '../shared/trial';
import { deskImage } from './trial';
import { imageResult, period, time, titleResult } from './status';

export interface Draft {
  context: number;
  basic: boolean;
  scope: Scope;
  minutes: Limit;
  example: Example;
  ruleReview?: 'required' | 'accepted';
}
export function draft(s: Snapshot, demo = false, unconfirmed = false): Draft {
  return {
    context: s.context, basic: false, minutes: 0, example: 'regular',
    ...(unconfirmed || s.ruleSaveFailed ? {ruleReview:'required'} : {}),
    scope: { screen: demo, title: demo, excluded: [...s.scope.excluded] },
  };
}

export function endpointLabel(s: Snapshot) {
  return `<div class="target">${icon('link',17)}<bdi dir="ltr">${escape(s.endpoint || '服务地址待确认')}</bdi></div>`;
}

// Keep two extra UTF-16 units in the editor so the first overflowing
// character (including a surrogate pair) survives until explicit validation.
export const inputLimit = {endpoint:255, user:128, secret:2048, rule:128} as const;

export function pairing(s: Snapshot, login: boolean) {
  let initial = '';
  if (!s.storageWarning && s.endpoint) {
    try { initial = endpoint(s.endpoint,s.isolated); } catch { /* never prefill an ineligible origin */ }
  }
  return `<p class="lead">${login
    ? (s.isolated ? '隔离试用，请使用测试账号。' : '') + '登录会发送账号、密码、会话标识和客户端版本，再用电脑名称、系统和设备指纹换取密钥。不会保存密码。'
    : s.isolated ? '隔离试用。只向本机发送测试密钥和合成指纹，验证后仍需确认。'
    : '将向下方服务发送设备密钥和指纹。验证后，仍需你确认才会开始分享。'}</p>
    <form id="pair-form" autocomplete="off" novalidate>
      ${s.storageWarning ? '<p class="fine">设置有异常，请重新填写信任的服务地址，分享前核对排除名单。</p>'
        : !s.endpoint ? '<p class="fine">请重新填写你信任的服务地址。排除名单可在分享前核对。</p>' : ''}
      <label class="field" for="endpoint">服务地址
        <input id="endpoint" dir="ltr" type="text" inputmode="url" required maxlength="${inputLimit.endpoint+2}" autocomplete="off" autocapitalize="none" spellcheck="false" value="${escape(initial)}" ${s.isolated ? 'placeholder="http://127.0.0.1:端口"' : ''}>
      </label>
      <div class="segments" role="group" aria-label="配对方式">
        <button type="button" data-action="by-key" id="by-key" aria-pressed="${!login}">设备密钥</button>
        <button type="button" data-action="by-login" id="by-login" aria-pressed="${login}">账号登录</button>
      </div>
      <label class="field" id="user-label" for="user" ${!login ? 'hidden' : ''}>用户名
        <input type="text" id="user" maxlength="${inputLimit.user+2}" spellcheck="false" autocomplete="off" autocapitalize="none">
      </label>
      <label class="field" for="secret"><span id="secret-label">${login ? '密码' : '设备密钥'}</span>
        <input id="secret" dir="ltr" type="password" required maxlength="${inputLimit.secret+2}" autocomplete="new-password" spellcheck="false">
      </label>
      <p id="disclosure" class="fine"></p>
      ${s.canSave ? callout('remember','在本机记住设备密钥','仅当前 Windows 账户可用，重启后分享仍关闭。')
        : '<p class="fine">此环境不保存密钥，退出后需重新配对。</p>'}
    </form>
    <p class="trust">${icon('lock',16)}<span>${s.isolated ? '隔离试用只允许本机地址，请使用测试账号和密钥。' : '只连接你信任的服务。验证时，设备指纹可能留在访问日志中。'}</span></p>`;
}

export function paintDestination(s: Snapshot) {
  const raw = el<HTMLInputElement>('endpoint').value;
  const target = el('pair-target');
  const label = el('pair-label');
  let origin = '';
  if (raw.length <= inputLimit.endpoint) {
    try { origin = endpoint(raw.trim(), s.isolated); } catch { /* never echo paths, embedded secrets or malformed input */ }
  }
  label.hidden = !origin;
  target.classList.toggle('warning', !origin);
  text('pair-target',origin || (raw ? '请核对服务地址' : '请填写服务地址'));
}
export function paintPair(s: Snapshot, login: boolean, waiting = false, accepting = false) {
  const busy = waiting || s.connecting;
  paintDestination(s);
  text('disclosure', login ? '配对后仍需确认分享范围。服务可能会在你的账号下创建或绑定设备。'
    : '可在该服务的设备管理中找到密钥。已绑定其他设备的密钥不会被接管。');
  for (const key of ['user','secret','by-key','by-login','endpoint',...(s.canSave ? ['remember'] : [])]) disabled(key, busy);
  text('connect',accepting ? '正在完成配对…' : busy ? '正在验证…' : '验证并配对');
  disabled('connect',busy);
  text('cancel-pair',busy && !accepting ? '取消验证' : '取消');
  disabled('cancel-pair',accepting);
  disabled('back',accepting);
}

export function scopePage(s: Snapshot, d: Draft) {
  return `${endpointLabel(s)}
    <p class="lead">发送间隔 ${period(s.prefs.interval)}，可能延后。CPU 和内存读数始终留在本机。</p>
    ${s.prefs.interval === 300 ? '<p class="fine warning">间隔 5 分钟时，网页可能短暂显示离线。</p>' : ''}
    <div class="choices">
      ${callout('basic','设备状态','在线或离开、电源、版本和会话标识。验证时会发送设备指纹。','check',d.basic)}
      ${callout('allow-title','应用与窗口标题','包括程序名、文档名等私密文字。服务可能记录使用时段。','check',d.scope.title,!s.windows || s.isolated || !d.basic)}
      ${callout('allow-screen','屏幕截图','仅主屏 16 × 10 色块，仍可能透露配色和布局。排除名单只检查前台，后台或并排窗口仍可能入图。','check',d.scope.screen,!s.windows || s.isolated || !d.basic)}
    </div>
    ${s.isolated ? '<p class="fine">隔离试用不读取应用标题和屏幕，可使用合成桌面试算。</p>'
      : !s.windows ? '<p class="fine">仅 Windows 版能分享应用与保护图。可先使用合成桌面试算。</p>' : ''}
    ${s.legacy !== 'none' && s.legacy !== 'imported'
      ? '<p class="fine warning">尚未导入旧版排除名单。分享标题或截图前，请核对本机名单。</p>' : ''}
    <button type="button" id="try-scope" data-action="try-scope" class="row-link">
      ${icon('shield')}<span class="grow"><b>排除应用与试算</b><small id="excluded-count">${JSON.stringify(d.scope.excluded) === JSON.stringify(s.scope.excluded)
        ? exclusionLine(d.scope) : d.scope.excluded.length ? `待保存 · 排除 ${d.scope.excluded.length} 个应用` : '待保存 · 清空排除名单'}</small></span>${icon('right',16)}</button>
    <label class="select-line" for="until"><b>自动停止</b><select id="until">${options(LIMITS,d.minutes,n => n === 0 ? '暂停或退出时' : period(n * 60) + '后')}</select></label>
    <p class="fine">${s.trayUnavailable ? '最小化后继续分享，点 × 退出。' : '收回托盘后继续分享。'}重连时先只发设备状态。停发后网页可能仍显示在线，已有内容不会自动删除。</p>`;
}

export function needsRuleReview(d: Draft) {
  return d.ruleReview === 'required' && (d.scope.screen || d.scope.title);
}

function grantSummary(s: Snapshot, d: Draft) {
  if (!d.basic) return s.windows && !s.isolated
    ? '先勾选设备状态，再按需选择标题和截图。' : '请先勾选设备状态。';
  const { title, screen, excluded } = d.scope;
  if (needsRuleReview(d)) return '上次保存未确认，请先在试算中核对排除名单。';
  const fields = title || screen ? ['状态',...(title ? ['标题'] : []),...(screen ? ['截图'] : [])].join('、') : '仅设备状态';
  const changed = JSON.stringify(excluded) !== JSON.stringify(s.scope.excluded);
  const names = changed && !excluded.length ? '清空排除名单'
    : title || screen ? (excluded.length ? `排除 ${excluded.length} 个应用` : '未排除应用')
    : changed ? `保存 ${excluded.length} 条排除规则` : '';
  return [fields,names,d.minutes ? `${d.minutes} 分钟后停` : '至暂停或退出'].filter(Boolean).join(' · ');
}

export function paintScope(s: Snapshot, d: Draft, starting = false) {
  text('grant-summary',grantSummary(s,d));
  el('grant-summary').classList.toggle('warning',needsRuleReview(d));
  disabled('start', starting || !d.basic || needsRuleReview(d) || d.context !== s.context || !s.paired || active(s.stage));
  for (const key of ['basic','until','try-scope']) disabled(key,starting);
  setButton('start',starting ? '正在开启…' : '确认并开始',d.basic ? 'play' : 'lock');
  text('cancel',starting ? '立即停发' : '取消');
  for (const key of ['allow-title','allow-screen']) {
    disabled(key,starting || !s.windows || s.isolated || !d.basic);
    el<HTMLInputElement>(key).checked = key === 'allow-title' ? d.scope.title : d.scope.screen;
  }
}
function exclusionLine(scope: Scope) {
  return scope.excluded.length === 0 ? '尚未排除应用' : `已排除 ${scope.excluded.length} 个应用`;
}
export function accessPage(s: Snapshot) {
  const on = active(s.stage);
  const permission = (key: 'title'|'screen', title: string, detail: string) =>
    `<div class="access-line"><span class="grow"><b>${title}</b><small>${s.scope[key] ? (on ? detail : '已停发，可清除本次选择') : '关闭'}</small></span>
      ${s.scope[key] ? `<button type="button" id="revoke-${key}" data-action="revoke-${key}" class="inline danger" aria-label="撤回${title}">撤回</button>` : icon('lock',17)}</div>`;
  return `${endpointLabel(s)}
    <p class="lead">${on ? '撤回单项后，其余内容继续按当前范围分享。' : '当前没有发送。再次开始前需重新勾选。'}</p>
    <div class="access-line"><span class="grow"><b>设备状态</b>
      <small>${on ? '在线或离开、电源、版本与会话，验证时发送指纹' : '已停发'}</small></span>
      ${on ? '<span id="basic-share" class="fine">基础项</span>' : icon('lock',17)}</div>
    ${permission('title','应用与窗口标题','可能包括文档名称和使用时段')}
    ${permission('screen','屏幕截图','只允许主屏 16 × 10 保护图')}
    <button class="row-link" data-action="simulate" id="simulate">${icon('shield')}<span class="grow"><b>隐私试算</b><small>${exclusionLine(s.scope)}</small></span>${icon('right',17)}</button>
    <p class="fine">${s.until != null && on ? `<span id="stopping-at">分享将在 ${time(s.until)} 停止。</span><strong id="overdue" role="status" hidden>已到停止时间，停发尚未确认。请手动暂停。</strong>` : ''}暂停会停止后续发送，已发内容仍可能送达。撤回不会删除旧图，网页可能仍显示在线或沿用旧版开关。</p>`;
}

export function trialStatus(state: Snapshot, stopping = false) {
  if (stopping) return '分享可能仍在继续，试算不改变授权。';
  return active(state.stage) ? '分享任务照常继续，试算不改变授权。' : '本版本当前未分享，试算不会开启分享。';
}

export function simulator(d: Draft, editable: boolean, fromScope: boolean, state: Snapshot, stopping = false) {
  const unavailable = state.storageBlocked ? '设置读取受阻，排除名单暂时只读。'
    : state.sessionMonitorUnavailable ? '锁屏检测不可用，排除名单暂时只读。'
    : state.lockedCredential ? '请先处理受锁凭据。' : '请先暂停分享，再调整排除名单。';
  return `<p class="lead"><strong id="trial-status">${trialStatus(state,stopping)}</strong><br>只用合成画面试算，示例不会上传。</p>
    <div class="test-options">
      ${callout('test-title','模拟允许标题','','check',d.scope.title)}
      ${callout('test-screen','模拟允许截图','','check',d.scope.screen)}
    </div>
    <div class="segments" role="group" aria-label="模拟前台应用">
      ${(['regular','notes','untitled','unavailable'] as const).map((item,i) =>
        `<button type="button" data-action="example" data-value="${item}" aria-pressed="${item === d.example}">${['编辑器','便笺','无标题','未识别'][i]}</button>`).join('')}
    </div>
    <div id="simulation" role="status" aria-live="polite" aria-atomic="true" aria-busy="true">
      <div class="sim-pair" aria-hidden="true">
        <figure><div class="mockdesk" id="example-source">${deskImage(d.example)}</div><figcaption>点选合成窗口</figcaption></figure>
        <span>${icon('arrow',18)}</span>
        <figure id="output-example" class="indeterminate"><div class="mockdesk" id="example-image" aria-hidden="true"></div><figcaption>试算结果</figcaption></figure>
      </div>
      <span id="verdict">正在试算…</span>
      <p id="example-note" class="fine"></p>
    </div>
    <h2 class="section-name">排除应用 <span id="rule-count" class="fine"></span></h2>
    <p class="fine">按前台程序文件名排除，同名程序一起生效。命中时跳过标题和整张保护图，设备状态仍可发送。前台在副屏时也只取主屏，后台或并排窗口仍可能入图。</p>
    ${editable ? `<form id="rule-form" class="rule-edit" novalidate>
      <input type="text" id="app-rule" dir="ltr" aria-label="程序文件名" autocomplete="off" spellcheck="false" placeholder="例如 Notes.exe" maxlength="${inputLimit.rule+2}">
      ${button('append-rule','添加','secondary','plus',16)}</form>` : `<p class="fine">${unavailable}</p>`}
    <p class="fine" id="rule-change" hidden>${fromScope ? '采用后，确认开始时才会保存。' : ''}返回箭头或 Esc 会放弃本页名单改动。</p>
    ${editable && d.ruleReview === 'required' ? `<p id="rule-review" tabindex="-1" class="fine warning">上次保存未确认。请核对这份名单，补上遗漏的应用。${fromScope ? '确认开始时才会保存。' : ''}</p>` : ''}
    <ul id="rules" class="rules"></ul>`;
}

export function paintRules(scope: Scope, editable: boolean) {
  el('rules').innerHTML = scope.excluded.map((name,i) =>
    `<li><bdi dir="ltr">${escape(name)}</bdi>${editable ? `<button type="button" class="tool" data-action="remove-rule" data-index="${i}" aria-label="移除 ${escape(name)}">${icon('close',16)}</button>` : ''}</li>`).join('');
}

export function resetExample(failed = false) {
  el('simulation').setAttribute('aria-busy','true');
  const output = el('output-example');
  output.classList.remove('included');
  output.classList.add('indeterminate');
  el('example-image').replaceChildren();
  text('verdict',failed ? '未能试算，请重新选择示例。' : '正在试算…');
  text('example-note','');
  if (failed) el('simulation').setAttribute('aria-busy','false');
}

export function trialResult(d: Draft, result: Selection) {
  const app = subject(d.scope, d.example);
  const included = result.screen === 'mosaic';
  const picture = included
    ? deskImage(d.example, true)
    : `<div class="omitted">${icon('shield',22)}<b>不附图</b></div>`;
  const detail = !app ? '无法识别前台，跳过标题和整张图。'
    : result.title === 'excluded' || result.screen === 'excluded' ? `${app.name} 命中排除名单。`
    : d.example === 'private' && !d.scope.excluded.length ? 'Notes.exe 未被排除，按上方勾选项试算。'
    : result.title === 'shared' ? `${app.name} · ${app.title}。`
    : !app.title ? 'Reader.exe 没有窗口标题。'
    : `模拟前台为 ${app.name}。`;
  const note = detail + (included ? '16 × 10 色块仍可能透露配色和布局。' : '');
  return { included, picture, note, verdict: `${titleResult(result)} · ${imageResult(result)}` };
}

export function paintExample(d: Draft, result: Selection) {
  const view = trialResult(d,result);
  el('example-image').innerHTML = view.picture;
  el('output-example').classList.remove('indeterminate');
  el('output-example').classList.toggle('included',view.included);
  text('verdict',view.verdict);
  text('example-note',view.note);
  el('simulation').setAttribute('aria-busy','false');
}
