import { CHANNELS, INTERVALS, THEMES, active, electronAsset, type Snapshot } from '../shared/model';
import { button, callout, disabled, el, escape, options, show, text, tool } from './dom';
import { icon, type Icon } from './icons';
import { endpointLabel } from './consent';
import { catalogIssue, heading, issueText, period } from './status';

export function panel(title: string, content: string, foot = '', className = '') {
  return `<div id="panel" class="${className}">
    <header id="bar">${tool('back','返回 (Esc)','back')}<h1 id="title" tabindex="-1">${title}</h1>
      ${button('quick-pause','暂停分享','inline pause','pause',14)}</header>
    <div id="content" class="scroller" tabindex="-1"><div class="inner">${content}</div></div>
    ${foot ? `<footer class="actions">${foot}</footer>` : ''}
  </div>`;
}
function row(id: string, glyph: Icon, title: string, detail = '') {
  return `<button type="button" id="${id}" data-action="${id}" class="row-link">
    ${icon(glyph,19)}<span class="grow"><b>${title}</b>${detail ? `<small>${detail}</small>` : ''}</span>${icon('right',15)}</button>`;
}

export const themes = { system:'跟随系统', light:'浅色', dark:'深色' };
const symbols = { system:'system', light:'sun', dark:'moon' } as const;
const channels = { stable:'稳定版', beta:'测试版', nightly:'每日构建' };
const engines = { electron: 'Electron', tauri: 'Rust · Tauri', native: 'Rust' };

function startupOption(s: Snapshot) {
  if (!s.windows || s.isolated) return '';
  if (s.startupProblem) {
    const reason = s.startupProblem === 'other'
      ? '同名登录项已被占用。请先在原安装中关闭，或检查自定义启动项。'
      : '无法读取登录项。请检查当前账户的权限后再试。';
    return `<label class="option startup-locked" for="startup">
      <input type="checkbox" id="startup" disabled hidden>
      <span class="grow"><b>登录 Windows 时启动</b><small class="warning">${reason}</small></span>${icon('lock',17)}
    </label>${button('recheck-startup','重新检查登录项','inline','retry',16)}`;
  }
  return callout('startup','登录 Windows 时启动',s.trayUnavailable ?
    '托盘不可用时将显示窗口，不会自动分享。' : '进入托盘，不会自动分享。','switch',s.startup);
}

export function preferences(s: Snapshot) {
  if (s.storageBlocked) return `<section>
    <h2 class="section-name">原设置未完整读取</h2>
    <p>为避免连错服务或覆盖原设置，已停用配对与分享。仍可查看本机读数和试算示例。</p>
    <p class="fine">请保留原文件，检查配置目录的读写权限。若文件被替换或由同步软件更新，请重开 Neko，核对配对和排除名单。若曾用较新版打开，改用原来的版本。</p>
    ${s.sessionMonitorUnavailable ? '<p>还需要恢复 Windows 锁屏检测。</p>' : ''}
    ${s.paired || s.lockedCredential ? row('forget','link','管理配对','若无法写入磁盘，移除只在本次运行生效') : ''}
    <button type="button" id="exit" data-action="exit" class="row-link danger">${icon('exit')}<b>退出 Neko</b></button>
  </section>`;
  if (s.sessionMonitorUnavailable) return `<section>
    <h2 class="section-name">无法检测锁屏</h2>
    <p>无法确认 Windows 锁屏状态，已阻止配对和分享。请退出 Neko 后重新打开。</p>
    ${s.runtime === 'electron' ? '<p class="fine">请检查程序是否完整。便携版需解压整个文件夹，安装版可重新安装。原有配对不会自动移除。</p>' : ''}
    <p class="fine">设置暂时只读，仍可移除配对。收起窗口不会重新检测。</p>
    <button type="button" id="exit" data-action="exit" class="row-link danger">${icon('exit')}<b>退出 Neko</b></button>
    ${s.paired || s.lockedCredential ? row('forget','link','管理配对',escape(s.endpoint || '服务地址待确认')) : ''}
  </section>`;
  const migration = ['available','damaged','dismissed'].includes(s.legacy);
  return `<section>
    ${s.storageWarning ? '<h2 class="section-name">本机设置未能读取或保存</h2><p>请检查磁盘空间和配置目录的读写权限。保留原文件，修复后重试。</p>' : ''}
    <h2 class="section-name">连接与隐私</h2>
    ${s.paired || s.lockedCredential
      ? row('forget','link',s.lockedCredential ? '处理受锁凭据' : '管理配对', `${escape(s.endpoint || '服务地址待确认')} · ${s.lockedCredential ? '密钥暂不可用' : s.saved ? '已在本机加密保存' : '仅本次运行'}`)
      : s.previous === 'clear' ? row('pair','link','连接服务','用设备密钥或账号配对') : ''}
    ${row('simulate','shield', '排除应用与隐私试算',s.scope.excluded.length ? `已排除 ${s.scope.excluded.length} 个应用` : '用合成桌面验证规则')}
    ${migration || s.previous !== 'clear' ? row('import','archive','旧版交接',s.previous !== 'clear' ? '请先检查旧版进程与自启项' : '可选择导入旧偏好') : ''}
    <label class="select-line" for="interval"><span class="grow"><b>发送间隔</b><small id="interval-detail">只在分享时生效</small></span>
      <select id="interval">${options(INTERVALS,s.prefs.interval,period)}</select></label>
  </section>
  <section>
    <h2 class="section-name">窗口与外观</h2>
    <div class="segments" role="group" aria-label="外观">
      ${THEMES.map(x => `<button id="theme-${x}" type="button" data-action="theme" data-value="${x}" aria-pressed="${x === s.prefs.theme}">${icon(symbols[x],16)}${themes[x]}</button>`).join('')}
    </div>
    ${callout('reduced','减少动态效果','同时尊重系统中的减少动态设置。','switch',s.prefs.reduced)}
    ${startupOption(s)}
  </section>
  <section>
    <h2 class="section-name">Neko Next</h2>
    ${row('updates','update','版本与更新',`${escape(s.version)} · ${engines[s.runtime]}`)}
    ${row('keys','pc','快捷键与托盘',s.trayUnavailable ? '最小化可继续分享，点 × 将退出' : '关闭窗口后，已授权的分享会继续')}
    <button type="button" id="exit" data-action="exit" class="row-link danger">${icon('exit')}<b>退出 Neko</b></button>
  </section>`;
}
export function paintPreferences(s: Snapshot) {
  if (s.sessionMonitorUnavailable || s.storageBlocked) return;
  for (const theme of THEMES) el('theme-' + theme).setAttribute('aria-pressed', String(s.prefs.theme === theme));
  el<HTMLInputElement>('reduced').checked = s.prefs.reduced;
  if (s.windows && !s.isolated) el<HTMLInputElement>('startup').checked = s.startup;
  el<HTMLSelectElement>('interval').value = String(s.prefs.interval);
  const slow = s.prefs.interval === 300;
  text('interval-detail',slow ? '间隔 5 分钟时，网页可能短暂显示离线。' : '只在分享时生效');
  el('interval-detail').classList.toggle('warning',slow);
}

export function pairingInfo(s: Snapshot) {
  return `${endpointLabel(s)}
    <h2 class="question">${s.lockedCredential ? '已保存的密钥暂不可用' : s.stage === 'denied' ? '凭据已无法使用' : '移除这台电脑的配对？'}</h2>
    <p>${s.lockedCredential ? '请检查配置目录的读写权限，并尝试用原 Windows 账户启动。移除成功后，本机无法再恢复这个密钥。'
      : s.stage === 'denied' ? '请检查设备是否已换绑。若要换用新的密钥，需要先移除本机配对。'
      : '移除会停止本次分享，清除本机密钥和本次记录。你随时可以重新配对。'}</p>
    <p class="fine">不影响排除名单，不会注销远端设备、吊销服务器密钥或删除已上传的内容。</p>`;
}

export function priorFeatures(features: Snapshot['priorFeatures']) {
  const old = { activity: '关注与通知', screen: '图像', stream:'直播', diagnostics:'诊断', lab:'界面实验', automatic:'自动任务' };
  return features.length ? `<p class="fine">旧版曾开启${features.map(x => old[x]).join('、')}。这些功能不会在这里启动。</p>` : '';
}
export function handoff(s: Snapshot, canPreview: boolean) {
  const reason = { clear:'未发现已知旧版冲突', running:'旧版或活动代理仍在运行', configured:'检测到旧版启动项', unknown:'无法确定旧版运行状态' };
  const help = {
    clear: '可以继续使用本版本。旧版启动时可能自动上报。如需打开旧版，请先暂停并退出本版本，再断网操作。',
    running: '请先断网，在旧版暂停上报、关闭关注动态和自动启动。从托盘退出旧版与活动代理后再联网，避免延迟上报。',
    configured: '请先核对 Windows 启动应用中的旧版与活动代理。禁用后仍可能保留启动项。旧版可能自动上报，如需打开请先断网。',
    unknown: '未能完整检查进程或启动项。请在任务管理器核对旧版与活动代理，再重新检查。如需打开旧版，请先断网。',
  };
  const migrating = ['available','damaged','dismissed'].includes(s.legacy);
  return `<h2 class="question">${reason[s.previous]}</h2>
    <p>${help[s.previous]}</p>
    ${s.previous !== 'clear' ? '<p class="fine">确认无冲突前，本版本不会开始分享。旧版需单独停止。</p>' : ''}
    ${button('recheck','重新检查','inline','retry',16)}
    ${migrating ? `<h2 class="section-name">旧设置</h2>
      <p>${s.legacy === 'damaged' ? '旧设置损坏或排除规则无法识别，已保留原文件。请先备份，修复后重新读取。打开旧版可能自动分享。'
       : '只导入支持的外观、发送间隔和排除名单。名单合并，其余支持的偏好会覆盖本机对应设置。'}</p>
      ${canPreview ? row('review-import','archive',s.legacy === 'damaged' ? '重新读取旧设置' : '预览导入偏好','先比较改动，确认后才会写入') : ''}
      ${priorFeatures(s.priorFeatures)}
      <p class="fine">不导入服务器、密钥或分享授权。不会启动旧版的代理、推流或诊断任务，原配置保持不变。</p>
      ${active(s.stage) ? '<p>请先暂停分享，再处理导入。</p>' : ''}
      ${s.lockedCredential ? '<p>请先处理受锁凭据。</p>' : ''}` : ''}`;
}

export function updatePage(s: Snapshot) {
  return `<div class="version"><div class="seal">${icon('update',26)}</div><div><h2>Neko Next</h2>
    <p class="fine" id="version-label">${escape(s.version)} · ${engines[s.runtime]}</p></div></div>
    <label class="select-line" for="channel"><b>更新通道</b><select id="channel">${options(CHANNELS,s.prefs.channel,x => channels[x])}</select></label>
    <p id="channel-note" class="fine"></p>
    <div class="update-status">
      <p id="update-status" role="status"></p>
      ${button('check','检查更新','secondary','retry')}
      ${button('cancel-update','取消','secondary')}
      ${button('download','下载并验证','primary','update')}
      ${button('install','准备安装','primary')}
      ${button('releases','GitHub 发布页','inline','link',15)}
    </div>
    <section id="package-proof" hidden>
      <h2 class="section-name">核对下载文件</h2>
      <bdi id="asset-name" dir="ltr"></bdi>
      <p class="fine" id="asset-size"></p>
      <details id="proof-details"><summary>查看 SHA-256</summary><code id="asset-digest" dir="ltr"></code></details>
      ${button('check-package','选择本机文件核对','secondary','shield',16)}
      <p class="fine" id="compare-result" role="status"></p>
    </section>
    <p id="update-method" class="fine"></p>
    <p id="manual-update" class="fine">使用便携版时，请从项目发布页核对来源和摘要，退出后完整解压到新目录。不要覆盖原目录。</p>
    ${button('rollback','回退到已验证的上一版本','inline','history',16)}
    <p id="rollback-note" class="fine">仅在上一版本仍可验证且保留本机安装包时提供回退。</p>`;
}
export function installerAction(s: Snapshot, action: 'download' | 'install' | 'rollback') {
  if (s.isolated || !s.windows || s.runtime !== 'tauri') return false;
  const {phase,rollback} = s.update;
  if (action === 'download') return phase === 'available';
  if (action === 'install') return phase === 'verified';
  return rollback && (phase === 'verified' || phase === 'available' || phase === 'current');
}
export function paintUpdate(s: Snapshot) {
  const u = s.update;
  const electron = s.runtime === 'electron';
  const setup = electron && s.packageRoute === 'setup';
  const unknown = electron && s.packageRoute === 'uncertain';
  const edition = setup ? '安装版' : '便携版';
  const badge = unknown ? '安装标记异常' : s.packageRoute === 'development' ? '开发环境' : edition;
  text('version-label',s.version + ' · ' + engines[s.runtime] + (electron && s.windows ? ' · ' + badge : ''));
  const working = u.phase === 'checking' || (u.phase === 'downloading' && s.runtime !== 'electron');
  const status = {
    idle:'尚未检查更新', checking:'正在检查…', current:'此通道未找到可用的新版本',
    manual:u.version ? '可手动更新至' + edition + ' ' + u.version : setup ? '未找到较新的匹配安装包' : '未找到较新的匹配便携包',
    available:'可下载 ' + u.version, downloading:'正在下载并验证…', verified:`${u.version} 已通过验证`,
    failed: electron && u.issue === 'integrity' ? catalogIssue : issueText[u.issue ?? 'internal'],
  };
  text('channel-note', s.prefs.channel === 'stable' ? '仅正式发布的版本。' : '包含预发布构建，功能和配置可能变化。');
  const stale = s.runtime === 'electron' && (u.phase === 'available' || u.phase === 'verified' || u.phase === 'downloading');
  text('update-status', s.isolated ? '隔离试用不连接更新服务。' : !s.windows ? '此构建不支持 Windows 安装包更新。'
    : unknown ? '无法确认安装文件，请先检查安装目录。'
    : stale ? edition + '仅支持手动更新，请重新检查。' : status[u.phase]);
  el<HTMLSelectElement>('channel').value = s.prefs.channel;
  disabled('channel',working || unknown);
  show('check',s.windows && !s.isolated && !working && !unknown);
  show('cancel-update',working);
  const enabled = s.windows && !s.isolated;
  const manual = electron || u.phase === 'manual';
  text('update-method',unknown ? '程序位于安装目录，但安装标记缺失或无法读取。已停用版本查询，请保留资料并核对原安装程序。'
    : electron ? '点「检查更新」只向 GitHub 查询匹配的 ' + (setup ? 'EXE' : 'ZIP') + ' 版本。这里不会下载、安装或回退。'
    : manual ? '仅查询了 GitHub 上的便携包。当前是便携版，或无法验证安装位置与签名。这里不会下载、安装或回退。'
    : '手动检查会联系 GitHub。安装需验证完整性、产品版本及发布者签名。未签名的开发构建无法自动安装更新。');
  show('update-method',enabled);
  if (electron) text('manual-update',unknown
    ? '退出后请备份个人设置，从可信备份恢复完整安装目录或联系维护者。请勿覆盖原目录或自行补写安装标记。'
    : setup
      ? '按 Ctrl + Q 退出，再运行核对过的新安装程序。不要把 ZIP 解压到安装目录。若提示文件列表变化，请先卸载再安装，个人设置会保留，登录启动需重新开启。'
      : '核对发布来源和摘要。若已开启登录启动，先关闭它。按 Ctrl + Q 退出后完整解压到新目录，再按需开启登录启动。不要覆盖原目录。');
  show('manual-update',enabled && manual);
  const proof = enabled && electron && !unknown && u.phase === 'manual' && u.version ? u.proof : undefined;
  show('releases',!!proof);
  show('package-proof',!!proof);
  if (proof && u.version) {
    text('asset-name',electronAsset(u.version,setup ? 'exe' : 'zip'));
    text('asset-size',proof.bytes.toLocaleString('zh-CN') + ' 字节 · 本机计算摘要，Neko 不会上传或运行文件。');
    text('asset-digest',proof.digest);
  } else {
    text('asset-name','');
    text('asset-digest','');
    text('compare-result','');
    el<HTMLDetailsElement>('proof-details').open = false;
  }
  show('download',installerAction(s,'download'));
  show('install',installerAction(s,'install'));
  show('rollback',installerAction(s,'rollback'));
  show('rollback-note',enabled && !manual && !u.rollback && !working);
}
export function confirmChange(s: Snapshot, undo: boolean) {
  return `<h2 class="question">${undo ? '回退至上一版本？' : `安装 ${escape(s.update.version ?? '')}？`}</h2>
    <p>将再次核验安装包，验证成功后 Neko 会退出并交给安装程序。升级失败时，保留当前安装目录和设置才能手动恢复。</p>
    ${active(s.stage) ? '<p class="warning">请先暂停分享。</p>' : ''}
    ${undo ? '<p>回退只更换程序版本，不会撤销导入的偏好，也不会启动旧版客户端。</p>' : ''}
    <p class="fine">安装过程不会开启分享。如需使用旧版，请先关闭当前版本的自启并退出。</p>`;
}
export function shortcuts(s: Snapshot) {
  const keys = [
    ['Ctrl + Enter','打开配对或范围确认'], ['Ctrl + .','立即暂停分享'], ['Ctrl + ,','打开设置'],
    ['Esc',s.trayUnavailable ? '返回上一级，或最小化' : '返回上一级，或收回托盘'], ['Ctrl + Q','退出 Neko'],
  ];
  return `<p class="lead">${s.trayUnavailable
    ? '系统托盘不可用。请从任务栏恢复窗口，或再次启动 Neko。点 × 将退出程序。'
    : '在系统托盘中可以打开窗口、暂停分享或彻底退出。'}</p>
    <div class="shortcuts">${keys.map(([key,use])=>`<div><span>${use}</span><kbd>${key}</kbd></div>`).join('')}</div>
    <p class="fine">快捷键仅在窗口内有效。收起时不保存未提交的凭据和授权草稿。若系统没有显示托盘图标，可再次启动程序唤回。</p>`;
}
export function historyIntro(s: Snapshot) {
  const h = heading(s,s.now);
  return `<div class="history-intro"><h2 id="latest">${h.ack}</h2>
    ${s.paired ? endpointLabel(s) : ''}<p class="fine">记录以本机时间显示。没有成功确认的发送可能已经到达服务，恢复时只发新状态。</p></div>`;
}
