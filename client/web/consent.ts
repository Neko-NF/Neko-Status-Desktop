import { LIMITS, active, type Example, type Limit, type Scope, type Selection, type Snapshot } from '../shared/model';
import { button, callout, disabled, el, escape, options, text } from './dom';
import { icon } from './icons';
import { imageResult, period, time, titleResult } from './status';

export interface Draft {
  context: number;
  basic: boolean;
  scope: Scope;
  minutes: Limit;
  example: Example;
}
export function draft(s: Snapshot, demo = false): Draft {
  return {
    context: s.context, basic: false, minutes: 0, example: 'regular',
    scope: { screen: demo, title: demo, excluded: [...s.scope.excluded] },
  };
}

export function endpointLabel(s: Snapshot) {
  return `<div class="target">${icon('link',17)}<bdi dir="ltr">${escape(s.endpoint)}</bdi></div>`;
}

// Keep two extra UTF-16 units in the editor so the first overflowing
// character (including a surrogate pair) survives until explicit validation.
export const inputLimit = {endpoint:255, user:128, secret:2048, rule:128} as const;

export function pairing(s: Snapshot, login: boolean) {
  return `<p class="lead">${login
    ? '登录会发送账号、密码、会话标识和客户端版本，再用电脑名称、系统和设备指纹换取密钥。不会保存密码。'
    : '将向下方服务发送设备密钥和指纹。验证后，仍需你确认才会开始分享。'}</p>
    <form id="pair-form" autocomplete="off" novalidate>
      <label class="field" for="endpoint">服务地址
        <input id="endpoint" dir="ltr" type="text" inputmode="url" required maxlength="${inputLimit.endpoint+2}" autocomplete="off" autocapitalize="none" spellcheck="false" value="${escape(s.endpoint)}">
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
    <p class="trust">${icon('lock',16)}<span>只连接你信任的服务。服务可能记录访问地址。</span></p>`;
}
export function paintPair(s: Snapshot, login: boolean, waiting = false, accepting = false) {
  const busy = waiting || s.connecting;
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
    <p class="lead">每 ${period(s.prefs.interval)} 发送一次。CPU 和内存读数始终留在本机。</p>
    <div class="choices">
      ${callout('basic','设备状态','在线或离开、电源、版本和会话标识。验证时会发送设备指纹。','check',d.basic)}
      ${callout('allow-title','应用与窗口标题','包括程序名、文档名等私密文字。服务可能记录使用时段。','check',d.scope.title,!s.windows || !d.basic)}
      ${callout('allow-screen','屏幕截图','仅主屏 16 × 10 色块保护图，仍可能透露配色和布局。','check',d.scope.screen,!s.windows || !d.basic)}
    </div>
    ${!s.windows ? '<p class="fine">仅 Windows 版能分享应用与保护图。可先使用合成桌面试算。</p>' : ''}
    <button type="button" id="try-scope" data-action="try-scope" class="row-link">
      ${icon('shield')}<span class="grow"><b>排除应用与试算</b><small id="excluded-count">${exclusionLine(d.scope)}</small></span>${icon('right',16)}</button>
    <label class="select-line" for="until"><b>自动停止</b><select id="until">${options(LIMITS,d.minutes,n => n === 0 ? '暂停或退出时' : period(n * 60) + '后')}</select></label>
    <p class="fine">停发、撤回或退出不会删除服务端已有内容。再次分享需重新核对。</p>`;
}

export function paintScope(s: Snapshot, d: Draft, starting = false) {
  disabled('start', starting || !d.basic || d.context !== s.context || !s.paired || active(s.stage));
  for (const key of ['basic','until','try-scope']) disabled(key,starting);
  const label = el('start').querySelector('span')!;
  const caption = starting ? '正在开启…' : '确认并开始';
  if (label.textContent !== caption) label.textContent = caption;
  text('cancel',starting ? '立即停发' : '取消');
  for (const key of ['allow-title','allow-screen']) {
    disabled(key,starting || !s.windows || !d.basic);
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
      ${on ? button('pause-now','暂停','inline') : icon('lock',17)}</div>
    ${permission('title','应用与窗口标题','可能包括文档名称和使用时段')}
    ${permission('screen','屏幕截图','只允许主屏 16 × 10 保护图')}
    <button class="row-link" data-action="simulate" id="simulate">${icon('shield')}<span class="grow"><b>隐私试算</b><small>${exclusionLine(s.scope)}</small></span>${icon('right',17)}</button>
    <p class="fine">${s.until != null && on ? `<span id="stopping-at">分享将在 ${time(s.until)} 停止。</span><strong id="overdue" role="status" hidden>已到停止时间，停发尚未确认。请手动暂停。</strong>` : ''}暂停会立即取消在途操作。已经发出的内容可能仍被服务接收，撤回不能清除对方保存的旧图或记录。</p>`;
}

// The sample contains only a desk, notes and a blank mail window drawn here.
// The result uses the same selection function as a real host request.
function picture() {
  const grid = [
    '0000000000000000','0111111112222000','0133333312442000','0133333312222000',
    '0111115555555500','0133335666666500','0111115666666500','0000005555555500',
    '0000000000000000','7777777777777777',
  ];
  return `<div class="mockdesk" aria-hidden="true">
    <div class="fake-screen"><div class="note-sheet">示例笔记<i></i><i></i><i></i></div><div class="memo"></div><div class="mail">草稿<i></i><i></i></div></div>
    <div class="mosaic">${grid.join('').split('').map(c => `<i class="c${c}"></i>`).join('')}</div>
    <div class="omitted">${icon('shield',28)}<b>不附图</b></div>
  </div>`;
}

export function simulator(d: Draft, editable: boolean, fromScope: boolean, state: Snapshot) {
  const unavailable = state.sessionMonitorUnavailable ? '锁屏检测不可用，排除名单暂时只读。'
    : state.lockedCredential ? '请先处理受锁凭据。' : '请先暂停分享，再调整排除名单。';
  return `<p class="lead">只使用合成画面。不会查看电脑内容或发送数据。</p>
    <div class="test-options">
      ${callout('test-title','模拟允许标题','','check',d.scope.title)}
      ${callout('test-screen','模拟允许截图','','check',d.scope.screen)}
    </div>
    <div class="segments" role="group" aria-label="模拟前台应用">
      ${(['regular','private','unavailable'] as const).map((item,i) =>
        `<button type="button" data-action="example" data-value="${item}" aria-pressed="${item === d.example}">${['编辑器','排除示例','无法识别'][i]}</button>`).join('')}
    </div>
    <div id="simulation">
      <div class="sim-pair"><figure>${picture()}<figcaption>合成桌面</figcaption></figure>
        <span>${icon('arrow',18)}</span><figure id="output-example">${picture()}<figcaption>可发送内容</figcaption></figure></div>
      <output id="verdict" aria-live="polite">正在试算…</output>
      <p id="example-note" class="fine"></p>
    </div>
    <h2 class="section-name">排除应用</h2>
    <p class="fine">只检查当前前台程序。命中后跳过标题和整张保护图，设备状态仍可发送。不能遮挡后台或并排窗口。</p>
    ${editable ? `<form id="rule-form" class="rule-edit" novalidate>
      <input type="text" id="app-rule" dir="ltr" aria-label="程序文件名" autocomplete="off" spellcheck="false" placeholder="例如 Notes.exe" maxlength="${inputLimit.rule+2}">
      ${button('append-rule','添加','secondary','plus',16)}</form>` : `<p class="fine">${unavailable}</p>`}
    <ul id="rules" class="rules"></ul>
    <p class="fine">${fromScope ? '只有排除名单会带回确认页，试算勾选不会授权。' : '试算勾选仅在这里有效，不会更改分享范围。'}</p>`;
}

export function paintRules(scope: Scope, editable: boolean) {
  el('rules').innerHTML = scope.excluded.length === 0 ? '<li>尚未排除应用</li>' : scope.excluded.map((name,i) =>
    `<li><bdi dir="ltr">${escape(name)}</bdi>${editable ? `<button type="button" class="tool" data-action="remove-rule" data-index="${i}" aria-label="移除 ${escape(name)}">${icon('close',16)}</button>` : ''}</li>`).join('');
}

export function resetExample(failed = false) {
  const output = el('output-example');
  output.classList.remove('included');
  output.classList.add('indeterminate');
  text('verdict',failed ? '未能试算，请切换示例重试。' : '正在试算…');
  text('example-note','');
}
export function paintExample(d: Draft, result: Selection) {
  el('output-example').classList.remove('indeterminate');
  const name = d.example === 'unavailable' ? '无法识别' : d.example === 'regular' ? 'Editor.exe' : (d.scope.excluded[0] ?? 'Notes.exe');
  el('output-example').classList.toggle('included',result.screen === 'mosaic');
  text('verdict', `${titleResult(result)} · ${imageResult(result)}`);
  text('example-note', d.example === 'private' && !d.scope.excluded.length
    ? 'Notes.exe 未被排除。添加到下方名单再试。' : `前台为 ${name}。试算只判断本机选择，不代表服务器确认。`);
}
