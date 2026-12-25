import './style.css';
import {
  active, type Bridge, type Channel, type Command, type Example, type Interval, type Limit, type MigrationReview,
  type Preferences, type Reply, type Snapshot, type Theme,
} from '../shared/model';
import { endpoint, exclusionKey, parse, validRule } from '../shared/validate';
import { place, type Place, type WindowControls } from '../shared/view';
import { desktop } from './bridge';
import { subject } from '../shared/trial';
import { deskImage } from './trial';
import { PairingInput } from './credentials';
import {
  accessPage, draft, pairing, paintDestination, paintExample, paintPair, paintRules, paintScope, resetExample,
  scopePage, simulator, trialStatus, inputLimit, needsRuleReview, type Draft,
} from './consent';
import { button, checked, disabled, el, setButton, show, text, value } from './dom';
import { home, journal, paintHome, paintJournal } from './home';
import {
  confirmChange, handoff, historyIntro, installerAction, paintPreferences, paintUpdate, pairingInfo,
  panel, preferences, shortcuts, updatePage,
} from './panels';
import { migrationPage, migrationPlan } from './migration';
import { catalogIssue, confirmationLimit, heading, issueText } from './status';

type Page = Place['page'] | 'pair' | 'scope' | 'access' | 'simulate' | 'forget' | 'import' | 'migration'
  | 'updates' | 'keys' | 'install' | 'rollback';
interface Back { page: Page; offset: number; focus: string }

let bridge: Bridge, shell: WindowControls | undefined, s: Snapshot;
let page: Page = 'home', stack: Back[] = [];
let grant: Draft, simulation: Draft;
let previewFailed = false;
let generation = 0, exampleId = 0, pairingId = 0, staleTick = 0, lastRead = 0, notice = 0;
let pendingPair: number | undefined;
let credentials: PairingInput | undefined;
let savingRules = false, rulesUnconfirmed = false;
const savingNotice = '正在保存排除名单，请稍后再试。';
let migration: (MigrationReview & { context: number }) | undefined;
let readingLegacy = false;
let accepting = false, handingOff = false;
let starting: number | undefined;
let pausing = false, unconfirmedStop: number | undefined;
const stopNotice = () => pausing ? 'pending' as const : unconfirmedStop !== undefined ? 'failed' as const : undefined;
let checkedDeadline: number | undefined;
let screenContext = 0, login = false, running = false, background = false;
const sheet = el('surface');
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const rail = matchMedia('(min-width: 860px)');
const linkedTrial = () => stack.at(-1)?.page === 'scope';
const editing = () => !active(s.stage) && !s.lockedCredential && !s.sessionMonitorUnavailable && !s.storageBlocked;
// In between snapshots the wall clock can jump or sleep, and performance.now
// can pause on suspend. A rewind must not resurrect an expired reading.
let readMonotonic = 0, elapsed = 0;
function now() {
  elapsed = Math.max(elapsed, Date.now() - lastRead, Math.floor(performance.now() - readMonotonic));
  return s.now + elapsed;
}

function message(detail = '', temporary = false) {
  clearTimeout(notice);
  if (unconfirmedStop !== undefined && (!detail || temporary)) {
    detail = stopAdvice();
    temporary = false;
  } else if (!detail && (page === 'home' || page === 'preferences')) {
    if (savingRules) detail = savingNotice;
    else if ((rulesUnconfirmed || s?.ruleSaveFailed) && !active(s.stage)) {
      detail = '排除名单未确认保存。分享标题或截图前，请在试算中核对。';
    }
  }
  show('message', !!detail);
  text('message',detail);
  el('message').classList.toggle('success',temporary);
  el('message').classList.remove('tray-note');
  if (temporary) notice = window.setTimeout(() => message(), 4500);
}

function stopAdvice() {
  return s?.trayUnavailable
    ? '暂时无法联系后台。分享可能仍在继续，请关闭窗口并确认程序已退出。'
    : '暂时无法联系后台。分享可能仍在继续，请用托盘暂停或退出。';
}
function disconnected() {
  message(stopAdvice());
}

let trayNotice = false;
function explainTray() {
  if (s.trayUnavailable && !trayNotice && !document.hidden && !background &&
      !s.sessionMonitorUnavailable && !s.storageBlocked && !el('message').textContent) {
    trayNotice = true;
    message('系统托盘不可用，点 × 将退出。');
    el('message').classList.add('tray-note');
  }
}

function acknowledge() {
  requestAnimationFrame(() => { if (!background && !document.hidden && s) shell?.interactive(); });
}

function retire() {
  if (page === 'updates') stopFileCheck();
  if (page === 'import' || page === 'migration') readingLegacy = false;
  if (page === 'migration') migration = undefined;
  if (page === 'pair') {
    pairingId++;
    credentials?.retire();
    credentials = undefined;
    // A click can arrive before the host's first connecting snapshot. Retire
    // the local intent synchronously and invalidate only this handshake.
    const context = pendingPair;
    pendingPair = undefined;
    accepting = false;
    if (context !== undefined) void dispatch({kind:'cancelPair',context});
  }
  if (page === 'scope' && starting !== undefined) {
    // Stop is also a barrier against a start still waiting in the IPC queue.
    starting = undefined;
    pause();
  }
  if (page === 'simulate') exampleId++;
}

function remember() {
  if (!running) return;
  const next = place({ page, scroll: Math.max(0,Math.round(el('content').scrollTop)) });
  if (next) shell?.remember(next);
}

function move(next: Page, preserve = true) {
  if (savingRules && ['pair','scope','simulate'].includes(next)) { message(savingNotice); return; }
  if (preserve) {
    stack.push({ page, offset:el('content').scrollTop, focus:document.activeElement?.id ?? '' });
    if (stack.length > 8) stack.shift();
  } else stack = [];
  retire();
  if (next === 'scope') grant = draft(s,false,rulesUnconfirmed);
  if (next === 'pair') login = false;
  if (next === 'simulate') {
    simulation = page === 'scope' ? structuredClone(grant) : draft(s,true,rulesUnconfirmed);
    if (page === 'access' || active(s.stage)) simulation.scope = structuredClone(s.scope);
  }
  page = next;
  mount();
}

function back() {
  if (handingOff || accepting) return;
  if (page === 'home') { void dispatch({kind:'hide'}); return; }
  retire();
  const last = stack.pop();
  page = last?.page ?? 'home';
  if (page === 'scope' && grant.context !== s.context) {
    page = 'home'; stack = [];
  }
  mount(last);
}

function pause() {
  if (pausing) return;
  pausing = true;
  const previousPage = page;
  const context = s.context;
  if (page === 'home') paint();
  void dispatch({ kind:'pause' }).then(reply => {
    pausing = false;
    // A stop can originate while the consent page is being retired. Its
    // outcome belongs to the session, even if that page no longer exists.
    if (active(s.stage) || (!reply && context === s.context)) {
      unconfirmedStop = context;
      paint();
      disconnected();
      return;
    }
    unconfirmedStop = undefined;
    if (previousPage === 'forget' && page !== previousPage) { paint(); return; }
    if (page === 'access' || page === 'simulate') move('home',false);
    else paint();
    // Home already gives the result and the live region announces the new
    // stage. A duplicate banner would move the control under the pointer.
    if (page !== 'home') message('已暂停，不会自动恢复。',true);
    else message();
  });
}

function begin() {
  if (pausing) return;
  if (unconfirmedStop !== undefined) { pause(); return; }
  if (active(s.stage)) return;
  if (s.sessionMonitorUnavailable || s.storageBlocked) move('preferences');
  else if (s.lockedCredential || s.stage === 'denied') move('forget');
  else if (s.previous !== 'clear') move('import');
  else move(s.paired ? 'scope' : 'pair');
}

function secondary() {
  const has = s.paired && s.stage !== 'denied';
  move(has && (active(s.stage) || s.scope.title || s.scope.screen) ? 'access' : 'simulate');
}

function markup(): string {
  const cancel = button('cancel','取消','secondary');
  switch (page) {
    case 'home': return home();
    case 'history': return panel('分享记录',historyIntro(s) + journal('full'), '', 'history');
    case 'pair': return panel('连接服务', pairing(s,login),
      '<div class="pair-target"><span id="pair-label">发送至</span><bdi id="pair-target" dir="ltr"></bdi></div>' +
      button('cancel-pair','取消','secondary') + button('connect','验证并配对','primary'));
    case 'scope': return panel('核对分享范围',scopePage(s,grant),
      '<div id="grant-summary" role="status" aria-atomic="true"></div>' +
      cancel + button('start','确认并开始','primary','play'));
    case 'access': return panel('查看与撤回',accessPage(s),button('withdraw','撤回全部并停发','secondary danger','shield'));
    case 'simulate': return panel('隐私试算',simulator(simulation,editing(),linkedTrial(),s,!!stopNotice()),
      button('finish-trial', linkedTrial() ? '返回核对范围' : '完成','primary'));
    case 'preferences': return panel('设置',preferences(s),'','settings');
    case 'forget': return panel('管理配对',pairingInfo(s),cancel + button('forget-now','移除本机配对','primary critical'));
    case 'import': return panel('旧版交接',handoff(s,editing() && !s.connecting),
      button('cancel','返回上一级','secondary'));
    case 'migration': return migrationPage(s,migration!);
    case 'updates': return panel('版本与更新',updatePage(s));
    case 'keys': return panel('快捷键与托盘',shortcuts(s));
    case 'install': case 'rollback': return panel('安装确认',confirmChange(s,page === 'rollback'),
      cancel + button('execute','确认并退出','primary'));
  }
}

// Give overflowing reading panes a real Tab stop. Arrow and Page keys then
// reach all entries even when there are no links in the scrollable text.
function syncReadingStops() {
  for (const id of ['content','side-journal']) {
    const pane = document.getElementById(id);
    if (!pane) continue;
    pane.tabIndex = pane.scrollHeight > pane.clientHeight + 1 ? 0 : -1;
    pane.setAttribute('role','region');
    if (id === 'content') pane.setAttribute('aria-labelledby','title');
    else pane.setAttribute('aria-label','最近的发送');
  }
}
const scrollWatch = new ResizeObserver(syncReadingStops);

function mount(last?: Back, origin?: string) {
  scrollWatch.disconnect();
  generation++;
  screenContext = s.context;
  message();
  sheet.dataset.page = page;
  sheet.innerHTML = markup();
  if (page === 'scope') el('start').setAttribute('aria-describedby','grant-summary');
  if (page === 'pair') {
    if (origin !== undefined) el<HTMLInputElement>('endpoint').value = origin;
    el('connect').setAttribute('aria-describedby','pair-target');
    credentials = new PairingInput(login);
  }
  if (page === 'simulate') {
    paintRules(simulation.scope,editing());
    void preview();
  }
  paint();
  // The first Tab may arrive before the first ResizeObserver callback.
  // Measure now on navigation, and let the observer handle later resizes.
  syncReadingStops();
  const scroll = el('content');
  if (last) scroll.scrollTop = last.offset;
  const prior = last?.focus ? document.getElementById(last.focus) : null;
  const focus = prior && !prior.closest('[hidden],:disabled') ? prior : el('title');
  focus.focus({preventScroll:true});
  if (document.activeElement !== focus) el('title').focus({preventScroll:true});
  if (page === 'simulate' && !last && document.getElementById('rule-review')) {
    el('rule-review').focus({preventScroll:true});
    el('rule-review').scrollIntoView({block:'start'});
  }
  scroll.addEventListener('scrollend', remember);
  scrollWatch.observe(scroll);
  if (scroll.firstElementChild) scrollWatch.observe(scroll.firstElementChild);
  for (const other of document.querySelectorAll('#content > .inside, #side-journal, #side-rows')) scrollWatch.observe(other);
  remember();
}

function paint() {
  if (!running) return;
  const root = document.documentElement;
  root.dataset.theme = s.prefs.theme === 'system' ? (systemDark.matches ? 'dark' : 'light') : s.prefs.theme;
  root.classList.toggle('still',s.prefs.reduced);
  const live = active(s.stage);
  const lastFocus = document.activeElement?.id;
  const clock = now();
  if (page !== 'home') show('quick-pause',(live || !!stopNotice()) && starting === undefined);
  if (page === 'home') {
    paintHome(s,clock,stopNotice());
    const hide = el('hide');
    const label = s.trayUnavailable ? '最小化 (Esc)' : '收回托盘 (Esc)';
    if (hide.title !== label) {
      hide.title = label;
      hide.setAttribute('aria-label',label);
    }
    explainTray();
  }
  if (page === 'history') {
    text('latest',heading(s,clock).ack);
    paintJournal('full',s);
  }
  if (page === 'import' || page === 'migration') {
    const blocked = readingLegacy || !editing() || s.connecting || (!!migration && migration.context !== s.context);
    for (const id of ['dismiss','recheck','review-import','confirm-source']) {
      if (document.getElementById(id)) disabled(id,blocked);
    }
    if (document.getElementById('apply')) {
      disabled('apply',blocked || (!!document.getElementById('confirm-source') && !checked('confirm-source')));
    }
  }
  if (page === 'preferences') paintPreferences(s);
  if (page === 'updates') paintUpdate(s);
  if (page === 'pair') paintPair(s,login,pendingPair !== undefined,accepting);
  if (page === 'scope') paintScope(s,grant,starting !== undefined);
  if (page === 'access' && s.until != null && live) {
    show('overdue',clock >= s.until);
    show('stopping-at',clock < s.until);
  }
  if (page === 'install' || page === 'rollback') {
    disabled('execute',live || handingOff || !installerAction(s,page));
    disabled('cancel',handingOff);
    disabled('back',handingOff);
    setButton('execute',handingOff ? '正在交接…' : '确认并退出');
  }
  if (page === 'simulate') {
    const linked = linkedTrial();
    text('trial-status',trialStatus(s,!!stopNotice()));
    const rules = simulation.scope.excluded;
    const changed = editing() && JSON.stringify(rules) !== JSON.stringify(linked ? grant.scope.excluded : s.scope.excluded);
    const badge = savingRules ? '正在保存' : changed ? (linked ? '待采用' : '待保存') : '';
    text('rule-count',(badge ? badge + ' · ' : '') + rules.length + ' 个');
    show('rule-change',changed && !savingRules);
    setButton('finish-trial', savingRules ? '正在保存…'
      : editing() && simulation.ruleReview === 'required' ? (linked ? '确认名单并返回' : '确认并保存名单')
      : linked ? (changed ? '采用名单并返回' : '返回核对范围')
      : changed ? '保存排除名单' : '完成');
  }
  if ((lastFocus === 'quick-pause' && !live) || (lastFocus === 'retry' && s.stage !== 'waiting')) {
    syncReadingStops();
    el('title').focus({preventScroll:true});
  }
  // A single visible-only wake-up makes stalled samples visibly stale, even
  // if the host stops sending events. Rendering never drives system sampling.
  clearTimeout(staleTick);
  if (!background && !document.hidden && live && s.until != null && clock >= s.until && checkedDeadline !== s.context) {
    checkedDeadline = s.context;
    text('announce','已到停止时间，正在核实停发状态。');
    void dispatch({kind:'read'});
  }
  if (!background && !document.hidden && (page === 'home' || page === 'history' || page === 'access')) {
    const at = s.samples.at(-1)?.at;
    const deadlines = [
      live && s.until != null ? s.until : 0,
      at == null ? 0 : at + 15001,
      !live || s.priorAck || s.lastAck == null ? 0 : s.lastAck + confirmationLimit(s.prefs.interval) + 1,
    ].filter(deadline => deadline > clock);
    if (deadlines.length) staleTick = window.setTimeout(paint,Math.min(...deadlines) - clock);
  }
}

function receive(state: Snapshot) {
  if (state.protocol !== 1) { disconnected(); return; }
  if (s && state.revision < s.revision) return;
  const before = s;
  s = state;
  if (unconfirmedStop !== undefined && s.context !== unconfirmedStop && !active(s.stage)) {
    unconfirmedStop = undefined;
    message();
  }
  if (before && page === 'updates' && (before.prefs.channel !== state.prefs.channel ||
      before.packageRoute !== state.packageRoute || before.update.phase !== state.update.phase ||
      before.update.proof?.bytes !== state.update.proof?.bytes ||
      before.update.proof?.digest !== state.update.proof?.digest || before.update.version !== state.update.version)) {
    stopFileCheck();
  }
  if (before?.now !== s.now) {
    lastRead = Date.now();
    readMonotonic = performance.now();
    elapsed = 0;
  }
  if (!running || background || document.hidden) return;
  if (page === 'access' && (!s.paired || s.stage === 'denied')) {
    move('home',false);
    return;
  }
  if ((page === 'pair' || page === 'scope') && s.previous !== 'clear') {
    move('import',false);
    return;
  }
  if (page === 'pair' && s.paired && !accepting) {
    pairedOutsideForm();
    return;
  }
  if (before?.stage !== s.stage && s.stage !== 'sending' && !(before?.stage === 'sending' && s.stage === 'confirmed' && before.lastAck)) {
    text('announce',heading(s,s.now).title);
  }
  if (s.sessionMonitorUnavailable && !before?.sessionMonitorUnavailable && page !== 'home') {
    move('home',false);
    message(issueText.sessionMonitor);
    return;
  }
  if (s.storageBlocked && !before?.storageBlocked && page !== 'home') {
    move('home',false);
    message('原设置未完整读取，请先检查文件。');
    return;
  }
  if (page === 'scope' && starting === undefined && grant.context !== s.context) {
    move('home',false);
    message('设置或授权已变化，请重新核对分享范围。');
    return;
  }
  if (page === 'migration' && !readingLegacy && (migration?.context !== s.context || !editing())) {
    back();
    message('设置已变化。请重新核对导入内容。');
    return;
  }
  if (page === 'forget' && s.paired && screenContext !== s.context) {
    move('home',false);
    message('配对或分享状态已变，请重新打开管理配对。');
    return;
  }
  if (page === 'preferences' && (before?.startupProblem !== s.startupProblem || before?.previous !== s.previous || before?.legacy !== s.legacy ||
      before?.paired !== s.paired || before?.saved !== s.saved || before?.lockedCredential !== s.lockedCredential ||
      before?.endpoint !== s.endpoint || before?.storageWarning !== s.storageWarning ||
      JSON.stringify(before?.scope.excluded) !== JSON.stringify(s.scope.excluded))) {
    const prior = document.activeElement?.id ?? '';
    const focus = ['recheck-startup','startup'].includes(prior) ? (s.startupProblem ? 'recheck-startup' : 'startup') : prior;
    mount({page,offset:el('content').scrollTop,focus});
    return;
  }
  if ((page === 'preferences' || page === 'keys' || page === 'scope') && before?.trayUnavailable !== s.trayUnavailable) {
    mount({page,offset:el('content').scrollTop,focus:document.activeElement?.id ?? ''});
    return;
  }
  if (page === 'access' && (screenContext !== state.context || before?.until !== state.until ||
      !!document.getElementById('stopping-at') !== (active(state.stage) && state.until != null) ||
      !!document.getElementById('basic-share') !== active(state.stage))) {
    const focus = document.activeElement?.id ?? '';
    mount({page,offset:el('content').scrollTop,focus});
    return;
  }
  if (before && active(before.stage) && !active(s.stage) && (page === 'simulate' || page === 'import' || page === 'rollback' || page === 'install')) {
    move('home',false);
    return;
  }
  paint();
}

async function dispatch(command: Command, rejected?: () => void): Promise<Reply | undefined> {
  let timer = 0;
  const id = generation;
  try {
    const checked = parse(command);
    const timeout = command.kind === 'download' ? 310000
      : ['install','rollback','checkUpdate'].includes(command.kind) ? 70000
      : command.kind === 'pair' ? 23000 : 9000;
    const reply = await Promise.race([bridge.request(checked), new Promise<never>((_ok, fail) => {
      timer = window.setTimeout(fail,timeout);
    })]);
    receive(reply.state);
    if (reply.issue) {
      rejected?.();
      if (command.kind !== 'preview' && id === generation && reply.issue !== 'cancelled') {
        if (command.kind === 'startup' && ['storage','unavailable'].includes(reply.issue)) {
          message('未能更改登录项。请核对 Windows 启动应用设置和账户权限。');
          return;
        }
        if (command.kind === 'forget' && ['secret','storage'].includes(reply.issue)) {
          move('home',false);
          message(reply.state.saved ? '已停止分享，密钥可能仍在本机。请检查写入权限，再重试移除。'
            : '已停止分享，未能保存变更。请检查磁盘空间和写入权限。');
          return;
        }
        if ((command.kind === 'migrate' || command.kind === 'reviewMigration') &&
            (reply.issue === 'stale' || reply.issue === 'legacy')) {
          if (page === 'migration') back();
          message(reply.issue === 'stale' ? '设置已变化。请重新核对导入内容。' : '无法完整导入，请检查旧设置和排除名单。');
          return;
        }
        if (reply.issue === 'stale') move('home', false);
        message(s.runtime === 'electron' && command.kind === 'checkUpdate' && reply.issue === 'integrity'
          ? catalogIssue : issueText[reply.issue]);
      }
      return;
    }
    return reply;
  } catch {
    if (id === generation && command.kind !== 'preview') {
      if (command.kind === 'pair' || command.kind === 'acceptPair') {
        void bridge.request({kind:'cancelPair',context:command.context}).catch(() => {});
      } else if (command.kind === 'download' || command.kind === 'checkUpdate') {
        void bridge.request({kind:'cancel'}).catch(() => {});
      } else if (command.kind === 'start') {
        starting = undefined;
        move('home',false);
        pause();
        return;
      }
      disconnected();
    }
    return;
  } finally { clearTimeout(timer); }
}

async function preview() {
  const id = ++exampleId;
  previewFailed = false;
  resetExample();
  const reply = await dispatch({kind:'preview', example:simulation.example,scope:structuredClone(simulation.scope)});
  if (page !== 'simulate' || id !== exampleId) return;
  previewFailed = !reply?.preview;
  if (!reply?.preview) resetExample(true);
  else paintExample(simulation,reply.preview);
}

function validation(id: string, reason: string) {
  const field = el(id);
  field.focus();
  field.setAttribute('aria-invalid','true');
  field.setAttribute('aria-describedby','message');
  message(reason);
}

function pairedOutsideForm() {
  move('home',false);
  if (!active(s.stage) && s.stage==='ready') message('已配对，尚未开始分享。请核对服务地址和分享范围。');
}

async function connect() {
  if (s.paired) { pairedOutsideForm(); return; }
  if (s.connecting || pendingPair !== undefined || !credentials) return;
  const changed = credentials.check();
  paintDestination(s);
  if (changed) return validation(login && !value('user') ? 'user' : 'secret',changed);
  const id = ++pairingId;
  if (value('endpoint').length > inputLimit.endpoint) {
    return validation('endpoint','服务地址过长，请核对完整地址。最多 255 个字符。');
  }
  let origin: string;
  try { origin = endpoint(value('endpoint').trim(), s.isolated); }
  catch {
    validation('endpoint',s.isolated ? '隔离试用只允许本机地址 127.0.0.1 或 [::1]。' : '请填写 HTTPS 服务地址，不要附带路径或账号。');
    return;
  }
  if (login && value('user').length > inputLimit.user) return validation('user','用户名过长，请核对账号。');
  const user = login ? value('user').trim() : '';
  if (login && !user) { validation('user','请填写用户名。'); return; }
  const secret = value('secret');
  if (secret.length > inputLimit.secret) return validation('secret','输入过长，请核对完整密钥或密码。');
  if (!secret || (!login && !/^[!-~]+$/u.test(secret))) {
    validation('secret',login ? '请填写密码。' : '请填写完整密钥，去掉空格。'); return;
  }
  credentials.submitted();
  const context = screenContext;
  pendingPair = context;
  paintPair(s,login,true);
  const verified = await dispatch({kind:'pair',method:login ? 'login' : 'key',user,secret,
    endpoint:origin, remember:s.canSave && checked('remember'),context});
  if (id !== pairingId || page !== 'pair') return;
  // A successful network reply alone is not authority to remember a key.
  // Never confirm from a dismissed view, including during a delayed IPC.
  const ready = verified && !document.hidden && !background && s.connecting && s.context === context;
  if (ready) {
    accepting = true;
    paintPair(s,login,true,true);
  }
  const result = ready ? await dispatch({kind:'acceptPair',context}) : undefined;
  if (id !== pairingId || page !== 'pair') return;
  // The host may have committed the binding before its direct reply was
  // lost. Reconcile once, never repost the credentials to find out.
  if (ready && !result && !s.paired) await dispatch({kind:'read'});
  if (id !== pairingId || page !== 'pair') return;
  accepting = false;
  pendingPair = undefined;
  if (!result && s.paired) {
    pairedOutsideForm();
  } else if (result && s.paired) {
    move('scope',false);
  } else {
    if (s.connecting) await dispatch({kind:'cancelPair',context});
    if (id !== pairingId || page !== 'pair') return;
    screenContext = s.context;
    paintPair(s,login);
    el('secret').focus();
  }
}

function freezeRules(busy: boolean) {
  savingRules = busy;
  for (const control of sheet.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
    '#app-rule, #append-rule, [data-action="remove-rule"], #finish-trial')) control.disabled = busy;
  paint();
}

function selectExample(kind: Example) {
  simulation.example = kind;
  el('example-source').innerHTML = deskImage(kind);
  for (const button of sheet.querySelectorAll<HTMLButtonElement>('[data-action="example"]')) {
    button.setAttribute('aria-pressed',String(button.dataset.value === kind));
  }
}

function addRule() {
  if (savingRules || !editing()) return;
  if (value('app-rule').length > inputLimit.rule) return validation('app-rule','程序文件名过长，请核对后重试。');
  const name = value('app-rule');
  const rules = simulation.scope.excluded;
  if (!validRule(name)) return validation('app-rule','请填完整文件名，如 Notes.exe。不要包含路径或隐藏字符。');
  const key = exclusionKey(name);
  if (rules.some(x => exclusionKey(x) === key)) return validation('app-rule','该程序已在排除名单。');
  if (rules.length >= 64) return validation('app-rule','最多可排除 64 个程序，请先移除不需要的项目。');
  rules.push(name);
  const matching = (['regular','notes','untitled'] as const)
    .find(kind => exclusionKey(subject(simulation.scope,kind)?.name ?? '') === key);
  if (matching) selectExample(matching);
  el<HTMLInputElement>('app-rule').value = '';
  paintRules(simulation.scope,editing());
  el('app-rule').focus();
  paint();
  void preview();
}

function option(prefs: Partial<Preferences>) {
  void dispatch({ kind:'settings', context:s.context, prefs:{ ...s.prefs, ...prefs } });
}
async function commitAction(command: Command, note: string, destination: Page = 'home') {
  const id = generation;
  const result = await dispatch(command);
  if (result && id === generation) { move(destination,false); message(note,true); }
}

async function importAction(action: 'review-import' | 'apply' | 'dismiss') {
  if (readingLegacy || !editing() || s.connecting || (page !== 'import' && page !== 'migration')) return;
  const prior = migration;
  if (action !== 'review-import') {
    if (page !== 'migration' || !prior || prior.context !== s.context) return;
    const plan = migrationPlan(s,prior);
    if (!plan.known || (action === 'apply' && (!plan.ready || (plan.confirm && !checked('confirm-source'))))) return;
  }
  const id = generation, context = s.context;
  readingLegacy = true;
  paint();
  try {
    if (action === 'review-import') {
      const result = await dispatch({kind:'reviewMigration',context});
      if (id !== generation || !result) return;
      if (!result.migration || context !== s.context || !editing()) {
        if (page === 'migration') back();
        message('设置已变化。请重新核对导入内容。');
        return;
      }
      migration = {...result.migration,context};
      readingLegacy = false;
      if (page === 'migration') mount();
      else move('migration');
      return;
    }
    const result = await dispatch({kind:'migrate',apply:action === 'apply',reviewId:prior!.reviewId,context});
    if (id !== generation) return;
    if (result) {
      move('home',false);
      message(action === 'apply' ? '已导入本机偏好，分享仍关闭。' : '已保留旧设置，可在设置中再次预览。',true);
    } else {
      // The host consumes a review on the first attempt, including failed writes.
      const detail = el('message').textContent;
      back();
      message(detail || '导入未确认。请重新核对设置。');
    }
  } finally {
    if (id === generation) { readingLegacy = false; paint(); }
  }
}

let localCheck = 0, comparing = false;
function stopFileCheck() {
  localCheck++;
  if (comparing) shell?.cancelPackage?.();
  comparing = false;
  if (document.getElementById('compare-result')) {
    text('compare-result','');
    disabled('check-package',false);
  }
}
async function checkPackage() {
  if (background || comparing || !shell?.checkPackage || page !== 'updates' || s.runtime !== 'electron' || s.isolated || !s.windows ||
      s.update.phase !== 'manual' || !s.update.proof || s.packageRoute === 'uncertain') return;
  const id = generation, operation = ++localCheck;
  comparing = true;
  disabled('check-package',true);
  el('compare-result').classList.remove('warning');
  text('compare-result','请选择文件，核对期间请稍候。');
  const result = await shell.checkPackage().catch(() => 'unreadable' as const);
  if (id !== generation || localCheck !== operation) return;
  comparing = false;
  disabled('check-package',false);
  el('compare-result').classList.toggle('warning',result !== 'match' && result !== 'cancelled');
  text('compare-result',{
    match:s.packageRoute === 'setup'
      ? '本次读取的文件大小和 SHA-256 与发布记录一致。运行安装程序前仍需核实发布者签名。'
      : '本次读取的文件大小和 SHA-256 与发布记录一致。解压前仍需核实发布来源。',
    busy:'上一次文件核对仍在进行，请先关闭选择窗口。',
    different:'文件与发布记录不符，请不要运行或解压。请核对版本和文件类型。',
    unreadable:'未能读完文件，请检查权限或将文件保存在本机后重试。',
    cancelled:'已取消核对。', stale:'发布记录已变化，请重新检查更新。',
  }[result]);
  el('compare-result').scrollIntoView({block:'nearest'});
}

async function choose(action: string, sender: HTMLButtonElement) {
  message();
  switch (action) {
    case 'back': case 'cancel': case 'cancel-pair': back(); break;
    case 'history': case 'all-history': move('history'); break;
    case 'preferences': case 'keys': case 'updates': case 'pair': case 'import': case 'forget': move(action); break;
    case 'install': case 'rollback':
      if (page === 'updates' && installerAction(s,action)) move(action);
      break;
    case 'primary-action': if (active(s.stage)) pause(); else begin(); break;
    case 'secondary': secondary(); break;
    case 'origin': {
      const expanded = sender.getAttribute('aria-expanded') !== 'true';
      sender.setAttribute('aria-expanded', String(expanded));
      paintHome(s,now(),stopNotice());
      if (expanded) el('destination').scrollIntoView({block:'nearest'});
      sender.scrollIntoView({block:'nearest'});
      break;
    }
    case 'quick-pause': pause(); break;
    case 'resolve': move(s.storageBlocked ? 'preferences' : s.lockedCredential ? 'forget' :
      s.previous !== 'clear' || s.legacy === 'available' || s.legacy === 'damaged' ? 'import' : 'preferences'); break;
    case 'exit': case 'hide': case 'retry': await dispatch({kind:action}); break;
    case 'download':
      if (page === 'updates' && installerAction(s,action)) await dispatch({kind:action});
      break;
    case 'check': await dispatch({kind:'checkUpdate'}); break;
    case 'releases': {
      if (page !== 'updates' || s.runtime !== 'electron' || s.isolated || !s.windows || s.packageRoute === 'uncertain') break;
      const id = generation;
      const opened = await shell?.openReleases?.().catch(() => false);
      if (!opened && id === generation) message('未能打开浏览器，请在 GitHub 查看 Neko-NF/Neko-Status-Desktop 的 Releases。');
      break;
    }
    case 'check-package': await checkPackage(); break;
    case 'cancel-update': await dispatch({kind:'cancel'}); break;
    case 'execute':
      if (handingOff || active(s.stage) || (page !== 'install' && page !== 'rollback') || !installerAction(s,page)) break;
      // The installer might already own the operation when an IPC times out.
      // Only a definite refusal restores the option to submit again.
      handingOff = true;
      paint();
      await dispatch({kind: page === 'rollback' ? 'rollback' : 'install'},() => {
        handingOff = false;
        paint();
      });
      break;
    case 'recheck-startup':
      if (page === 'preferences' && s.startupProblem) await dispatch({kind:'recheck'});
      break;
    case 'recheck':
      await dispatch({kind:'recheck'});
      if (page === 'import') mount();
      break;
    case 'finish-review': back(); break;
    case 'review-import': case 'dismiss': case 'apply':
      await importAction(action);
      break;
    case 'theme': option({theme:sender.dataset.value as Theme}); break;
    case 'by-key': case 'by-login': {
      const next = action === 'by-login';
      if (login === next) break;
      const origin = value('endpoint');
      credentials?.retire();
      login = next;
      mount(undefined,origin);
      el(login ? 'user' : 'secret').focus();
      break;
    }
    case 'connect': await connect(); break;
    case 'forget-now': await commitAction({kind:'forget',context:screenContext},'已移除本机配对。'); break;
    case 'start': {
      if (!grant.basic || needsRuleReview(grant) || active(s.stage) || starting !== undefined) break;
      const id = generation;
      starting = id;
      paint();
      const sensitive = grant.scope.title || grant.scope.screen;
      const changed = JSON.stringify(grant.scope.excluded) !== JSON.stringify(s.scope.excluded);
      const reply = await dispatch({kind:'start',scope:structuredClone(grant.scope),minutes:grant.minutes,context:grant.context,
        ...(s.ruleSaveFailed && grant.ruleReview === 'accepted' && sensitive ? {reviewedRules:true} : {})});
      if (page !== 'scope' || id !== starting) break;
      starting = undefined;
      if (reply && (changed || sensitive)) rulesUnconfirmed = false;
      if (!reply && changed) rulesUnconfirmed = true;
      if (reply) move('home',false);
      else if (s.previous !== 'clear') move('import',false);
      else paintScope(s,grant);
      break;
    }
    case 'withdraw': case 'revoke-title': case 'revoke-screen': {
      const item = action === 'withdraw' ? 'all' : action === 'revoke-title' ? 'title' : 'screen';
      const result = await dispatch({kind:'withdraw',item,context:screenContext});
      // The state push may have arrived before this reply. A later grant
      // wins, even when it selects the exact same fields again.
      if (result && page === 'access' && result.state.context === s.context &&
          (item === 'all' ? !active(s.stage) && !s.scope.title && !s.scope.screen : !s.scope[item])) {
        if (item === 'all') move('home',false);
        message(item === 'all' ? '已停止分享并撤回全部选择。' : item === 'title' ? '已撤回应用与标题。' : '已停发新截图，旧图可能仍可见。',true);
      }
      break;
    }
    case 'simulate': case 'try-scope': move('simulate'); break;
    case 'example':
      if (simulation.example === sender.dataset.value && !previewFailed) break;
      selectExample(sender.dataset.value as Example);
      await preview();
      break;
    case 'append-rule': addRule(); break;
    case 'remove-rule': {
      if (savingRules || !editing()) break;
      const index = Number(sender.dataset.index);
      simulation.scope.excluded.splice(index,1);
      paintRules(simulation.scope,editing());
      const removers = document.querySelectorAll<HTMLButtonElement>('[data-action="remove-rule"]');
      (removers[index] ?? removers[index-1] ?? el('app-rule')).focus();
      paint();
      await preview();
      break;
    }
    case 'finish-trial': {
      if (savingRules) break;
      if (simulation.context !== s.context) {
        message('授权或名单已变更。请返回后重新打开试算。');
        break;
      }
      if (editing() && value('app-rule')) { validation('app-rule','请先添加这个名称，或清空输入。'); break; }
      const excluded = [...simulation.scope.excluded];
      if (linkedTrial()) {
        grant.scope.excluded = excluded;
        grant.ruleReview = 'accepted';
      } else if (editing() && (simulation.ruleReview === 'required' || JSON.stringify(excluded) !== JSON.stringify(s.scope.excluded))) {
        const id = generation;
        freezeRules(true);
        const saved = await dispatch({ kind:'rules', excluded, context:simulation.context });
        savingRules = false;
        rulesUnconfirmed = !saved;
        if (id !== generation || page !== 'simulate') {
          if (!saved || el('message').textContent === savingNotice) message();
          break;
        }
        if (!saved) {
          freezeRules(false);
          el('finish-trial').focus();
          break;
        }
      }
      back();
      break;
    }
  }
}

function change(target: HTMLInputElement | HTMLSelectElement) {
  // Blurring a text field can fire "change" between pointerdown and click.
  // Do not resize the form by removing its notice during that transition.
  if (credentials) {
    const changed = credentials.check();
    paintDestination(s);
    if (changed) message(changed,true);
    return;
  }
  message();
  switch (target.id) {
    case 'confirm-source': paint(); break;
    case 'basic': case 'allow-title': case 'allow-screen': case 'until':
      grant.basic = checked('basic');
      grant.scope.title = grant.basic && checked('allow-title');
      grant.scope.screen = grant.basic && checked('allow-screen');
      grant.minutes = Number(value('until')) as Limit;
      paintScope(s,grant,starting !== undefined);
      break;
    case 'test-title': case 'test-screen':
      simulation.scope.title = checked('test-title');
      simulation.scope.screen = checked('test-screen');
      void preview(); break;
    case 'interval': option({interval:Number(value('interval')) as Interval}); break;
    case 'reduced': option({reduced:checked('reduced')}); break;
    case 'channel': option({channel:value('channel') as Channel}); break;
    case 'startup':
      if (!s.startupProblem && s.windows && !s.isolated) void dispatch({kind:'startup',enabled:checked('startup')});
      break;
  }
}

function bindings() {
  // A single double-click must not act on the next screen or remove the
  // next entry in a list. Some touch drivers send two separate clicks
  // (both detail=1), so also remember the last point, never a form node.
  let lastPress: {x:number;y:number;at:number;view:number;remove:boolean} | undefined;
  sheet.addEventListener('click',e => {
    const target = e.target as Element;
    const button = target.closest<HTMLButtonElement>('button[data-action]');
    if (e.detail > 0) {
      // An independent pause click always works, including directly after
      // starting. Only the continuation of a native double-click is ignored.
      const pause = button?.id === 'quick-pause' || (button?.id === 'primary-action' && active(s.stage));
      const remove = button?.dataset.action === 'remove-rule';
      const radius = 'pointerType' in e && e.pointerType === 'touch' ? 20 : 6;
      const previous = lastPress;
      const replaced = previous && (previous.view !== generation || (remove && previous.remove));
      const repeated = replaced && e.timeStamp - previous.at <= 500 &&
        Math.abs(e.screenX-previous.x) <= radius && Math.abs(e.screenY-previous.y) <= radius;
      if ((repeated && !pause) || (e.detail > 1 && (button || replaced))) {
        e.preventDefault();
        // Pointer-down has already focused the button under the second
        // press. Do not leave it armed for an unrelated Enter keystroke.
        if (replaced) el('title').focus({preventScroll:true});
        return;
      }
      lastPress = {x:e.screenX,y:e.screenY,at:e.timeStamp,view:generation,remove};
    }
    const windowId = page === 'simulate' && target.closest<SVGElement>('#example-source [data-window]')?.dataset.window;
    // The image is an alternate pointer target for the keyboard-accessible
    // group. Do not steal focus or scroll a short window to the top.
    const sender = windowId
      ? [...sheet.querySelectorAll<HTMLButtonElement>('button[data-action="example"]')].find(b => b.dataset.value === windowId)
      : button;
    if (!sender || sender.disabled) return;
    void choose(sender.dataset.action!,sender).catch(disconnected);
  });
  sheet.addEventListener('submit',e => {
    e.preventDefault();
    const id = (e.target as Element).id;
    if (id === 'pair-form') void connect();
    if (id === 'rule-form') addRule();
  });
  sheet.addEventListener('change',e => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) change(e.target);
  });
  sheet.addEventListener('paste', e => {
    if (!(e.target instanceof HTMLInputElement) || !['endpoint','user','secret','app-rule'].includes(e.target.id)) return;
    // Single-line HTML inputs concatenate lines when pasted. Never join two
    // host names or silently retain the previous destination on rejection.
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(e.clipboardData?.getData('text/plain') ?? '')) {
      e.preventDefault();
      e.target.value = '';
      credentials?.check(e.target,true);
      if (credentials) paintDestination(s);
      validation(e.target.id,'请只粘贴一行完整内容。');
    }
  });
  sheet.addEventListener('input',e => {
    lastPress = undefined;
    if (!(e.target instanceof HTMLInputElement)) return;
    if (e.target.hasAttribute('aria-invalid')) message();
    e.target.removeAttribute('aria-invalid');
    e.target.removeAttribute('aria-describedby');
    const changed = credentials?.check(e.target);
    if (credentials) paintDestination(s);
    if (changed) message(changed,true);
  });
  document.addEventListener('keydown',e => {
    lastPress = undefined;
    if (!running || e.defaultPrevented || e.isComposing || e.altKey || e.metaKey) return;
    if (e.repeat && e.key === 'Enter' && e.target instanceof HTMLButtonElement) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!e.repeat) back();
    } else if (e.ctrlKey && !e.shiftKey) {
      const key = e.key.toLowerCase();
      if (!['enter','q',',','.','w'].includes(key)) return;
      e.preventDefault();
      if (e.repeat) return;
      if (key === 'q') { void dispatch({kind:'exit'}); return; }
      if (key === 'w') { void dispatch({kind:'hide'}); return; }
      if (key === '.' && starting !== undefined) { back(); return; }
      if (key === '.' && (active(s.stage) || unconfirmedStop !== undefined)) { pause(); return; }
      if (page !== 'home') return;
      if (key === 'enter') begin();
      if (key === ',') move('preferences');
    } else if (e.key === 'Enter' && page === 'pair' && e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') {
      e.preventDefault();
      if (e.repeat) return;
      if (e.target.id === 'endpoint' || e.target.id === 'user') {
        el(e.target.id === 'endpoint' && login ? 'user' : 'secret').focus();
      } else if (e.target.id === 'secret') void connect();
    }
  });
  systemDark.addEventListener('change',paint);
  rail.addEventListener('change',() => { if (!document.hidden) paint(); });
  function visibility(open: boolean) {
    if (!running || background === !open) return;
    background = !open;
    if (!open) {
      if (page === 'updates') stopFileCheck();
      clearTimeout(staleTick);
      remember();
      if (!handingOff && ['pair','scope','simulate','forget','install','rollback'].includes(page)) move('home',false);
    } else {
      void dispatch({kind:'read'}).then(acknowledge);
    }
  }
  if (shell) {
    const forgetVisibility = shell.visibility(visibility);
    window.addEventListener('pagehide',forgetVisibility,{once:true});
  }
  document.addEventListener('visibilitychange',() => visibility(!document.hidden));
}

async function open() {
  const host = desktop();
  bridge = host.bridge;
  shell = host.controls;
  const stop = bridge.subscribe(receive);
  window.addEventListener('pagehide',stop,{once:true});
  const [first, last] = await Promise.all([dispatch({kind:'read'}),shell?.resume()]);
  if (!first || !s) throw new Error('No state');
  bindings();
  const saved = place(last);
  page = saved?.page ?? 'home';
  running = true;
  mount(saved ? {page,offset:saved.scroll,focus:''} : undefined);
  acknowledge();
}

void open().catch(() => {
  sheet.innerHTML = '<div id="starting"><h1>暂时无法读取状态</h1><p>请从托盘暂停分享，或完全退出 Neko 后重新打开。请确认旧进程已经结束。</p></div>';
  disconnected();
});
