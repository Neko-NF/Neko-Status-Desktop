"use strict";

// Local, synthetic observations only. A receipt describes one request, never a viewer.
const find = id => document.getElementById(id);
const dialog = find("access");
const icon = id => '<svg aria-hidden="true"><use href="#' + id + '"/></svg>';
const seconds = (minute, second) => minute * 60 + second;
const clock = n => "14:" + [Math.floor(n / 60), n % 60].map(i => String(i).padStart(2, "0")).join(":");
const outcomes = {
  ok: "整批确认", unknown: "结果未知", skipped: "未发送", waiting: "待发送",
  removed: "已取消"
};
const photos = { blur: "已模糊", refused: "已拦截", off: "未采集", interval: "已跳过" };
const record = (minute, second, result, shot) => ({
  time: seconds(minute, second), result, shot, sent: result === "ok" || result === "unknown"
});
const demo = {
  online: () => [
    record(32, 42, "ok", "blur"), record(33, 12, "ok", "interval"),
    record(33, 42, "ok", "refused"), record(34, 12, "ok", "blur"),
    record(34, 42, "ok", "interval"), record(35, 12, "ok", "blur")
  ],
  offline: () => [
    record(31, 38, "ok", "blur"), record(32, 8, "ok", "blur"),
    record(32, 38, "unknown", "blur"), record(33, 8, "skipped", "off"),
    record(34, 38, "skipped", "off"), record(35, 8, "waiting", "off")
  ],
  fresh: () => []
};
const labButtons = [...document.querySelectorAll("[data-scene]")];
let state;
let retryTimer;
let mode;
let draftEntry;

function reset(scene) {
  clearTimeout(retryTimer);
  if (dialog.open) dialog.close();
  const entries = demo[scene]();
  state = {
    scene, entries, now: seconds(35, 20), configured: scene !== "fresh",
    allowed: scene !== "fresh", screenshots: scene !== "fresh", paused: false,
    offline: scene === "offline", connecting: false, recovered: false, hidden: false,
    selected: scene === "offline" ? 2 : entries.length - 1,
    lastAck: entries.filter(entry => entry.result === "ok").at(-1)?.time,
    retryCount: 0, lastDispatch: null
  };
  labButtons.forEach(button => button.setAttribute("aria-pressed", button.dataset.scene === scene));
  render();
}

function render() {
  const { allowed, configured, screenshots, paused, offline, lastAck, hidden } = state;
  const headline = paused ? "已暂停全部分享" : !screenshots ? "整屏截图共享已关闭" :
    offline ? "整屏截图已授权，等待重连" : "整屏截图共享已开启";
  const status = !configured ? "未配置服务器，全部分享均已关闭。" :
    !allowed ? "已撤回全部分享授权。只保留本机观测。" :
    paused ? "已停止截屏和发送，待发项已清除。恢复前会再次确认。" :
    offline && screenshots ? "断网不截屏。重连不补旧图，「私人笔记」隐藏标题、模糊画面。" :
    "「私人笔记」会隐藏窗口标题，" + (screenshots ? "整屏截图先模糊。其他画面可能原样发送。" : "不会采集画面。");
  find("app").hidden = hidden;
  find("traymode").hidden = !hidden;
  find("tray-label").textContent = "Neko · " + headline;
  find("tray-description").textContent = (offline ? "断网 · " : "") +
    (lastAck == null ? "没有确认记录" : "最后确认 " + clock(lastAck)) + " · 返回底片";
  find("tray-pause").hidden = !allowed || paused;
  find("headline").textContent = headline;
  find("rule").textContent = status;
  find("clock").textContent = clock(state.now);
  find("pause-now").innerHTML = !allowed ? icon("compare") + "用样例试算分享" :
    paused ? icon("resume") + "检查并恢复" : icon("pause") + "暂停全部分享";
  find("permissions").hidden = !allowed;
  find("history").hidden = !state.entries.length;
  find("film-title").textContent = paused ? "暂停前的记录" : "分享底片";
  find("empty").hidden = !!state.entries.length;
  find("empty-title").textContent = configured ? "本机分享记录已清除" : "还没有分享记录";
  find("trial").querySelector("span").textContent = screenshots ? "试算撤回截图" : "试算下次分享";
  renderConnection();
  renderFilm();
}

function renderConnection() {
  const { configured, allowed, paused, lastAck, offline, recovered, connecting } = state;
  const ack = lastAck == null ? "暂无确认" : "上次成功 " + clock(lastAck);
  let title, text, kind = "", picture = "okay";
  if (!allowed) {
    title = configured ? "仅本机 · 已停止分享" : "仅本机 · 尚未连接";
    text = "未开启截图、窗口缩略图、关注、诊断或推流。";
    kind = "neutral";
    picture = "lock";
  } else if (paused) {
    title = "暂停已生效";
    text = (offline ? "连接中断 · " : "") + ack + "。暂停无法收回已发出的内容。";
    kind = "neutral";
    picture = "lock";
  } else if (offline) {
    title = (connecting ? "正在重连" : "连接中断") + " · " + ack;
    text = "demo.example · 远端状态已过期 · " + (connecting ? "只发一份新状态" : "30 秒后重试");
    kind = "warn";
    picture = "offline";
  } else {
    title = "服务器已确认 · " + clock(lastAck);
    text = recovered ? "demo.example 已恢复。本次重连新发 " + state.retryCount + " 份，未重发旧记录。" :
      "demo.example · 每 30 秒上报一次";
  }
  find("status").className = "status " + kind;
  find("connection").innerHTML = "<b>" + icon(picture) + title + "</b><span>" + text + "</span>";
  find("retry-now").hidden = !offline || !allowed || paused;
  find("retry-now").disabled = connecting;
}

function renderFilm(focus = false) {
  if (!state.entries.length) {
    find("strip").replaceChildren();
    find("details").replaceChildren();
    return;
  }
  // Keep a legible, keyboard-operable window of events rather than squeezing the text.
  const count = Math.max(2, Math.min(6, Math.floor(find("strip").clientWidth / (innerWidth <= 580 ? 76 : 100))));
  const { entries, selected } = state;
  const start = Math.max(0, Math.min(entries.length - count, selected - Math.floor(count / 2)));
  const columns = entries.slice(start, start + count).map((entry, offset) => {
    const index = offset + start;
    const checked = index === selected;
    const button = document.createElement("button");
    const title = entry.sent ? "已隐藏" : "未打包";
    const device = entry.sent ? "已打包" : entry.result === "waiting" ? "等重连" : "仅本机";
    const image = photos[entry.shot];
    const result = outcomes[entry.result];
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", checked);
    button.setAttribute("aria-label", clock(entry.time) + "，整屏截图" + image + "，窗口标题" + title +
      "，设备状态" + device + "，服务器" + result);
    button.tabIndex = checked ? 0 : -1;
    button.className = checked ? "frame selected" : "frame";
    button.innerHTML = "<time>" + clock(entry.time) + "</time>" +
      '<span class="capture ' + entry.shot + '"><i></i>' + image + "</span>" +
      "<span>" + title + "</span><span>" + device + "</span>" +
      '<span class="outcome ' + entry.result + '">' + result + "</span>";
    button.addEventListener("click", () => choose(index, true));
    return button;
  });
  find("strip").replaceChildren(...columns);
  find("older").disabled = selected === 0;
  find("newer").disabled = find("latest").disabled = selected === entries.length - 1;
  const entry = entries[selected];
  let title, body;
  if (entry.sent) {
    title = entry.result === "ok" ? "服务器已确认整批请求，无法判断是否有人看过" : "已发出，没收到响应，可能已送达";
    const shot = entry.shot === "blur" ? "附带已模糊的整屏截图" :
      entry.shot === "refused" ? "画面保护失败，已拦截原图" :
      entry.shot === "interval" ? "未到截图时间，没有附图" : "没有附图";
    body = "已发设备和电源状态，" + shot + "。真实标题未发送。";
  } else if (entry.result === "waiting") {
    title = "等待重连，还没发出";
    body = "只记住需要更新状态，未留存截图。重连后重新采样，不补发旧记录。";
  } else if (entry.result === "removed") {
    title = "待发项已清除，没有发送";
    body = "未采集截图。再分享时只取新的观测值。";
  } else {
    title = "断网期间，仅本机观测";
    body = "没有发起请求，也未采集截图。";
  }
  find("details").innerHTML = "<b>" + clock(entry.time) + " · " + title + "</b><p>" + body + "</p>";
  if (focus) find("strip").querySelector(".selected").focus({preventScroll: true});
}

function choose(index, focus = false) {
  state.selected = Math.min(state.entries.length - 1, Math.max(0, index));
  renderFilm(focus);
}

function dropWaiting() {
  state.entries.forEach(entry => {
    if (entry.result === "waiting") entry.result = "removed";
  });
}

function postFresh() {
  if (state.paused || state.offline || !state.allowed || state.lastDispatch === state.now) return;
  dropWaiting();
  const mark = { time: state.now, result: "ok", shot: state.screenshots ? "blur" : "off", sent: true };
  state.entries = [...state.entries, mark].slice(-6);
  state.lastDispatch = mark.time;
  if (state.recovered) state.retryCount++;
  state.selected = state.entries.length - 1;
  state.lastAck = mark.time;
}

function pause() {
  if (!state.allowed) return inspect("setup");
  if (state.paused) return inspect("resume");
  state.paused = true;
  state.connecting = false;
  clearTimeout(retryTimer);
  state.now++;
  dropWaiting();
  render();
  if (state.hidden) find("open-app").focus();
}

function reconnect() {
  if (state.connecting || !state.offline || !state.allowed || state.paused) return;
  state.connecting = true;
  renderConnection();
  retryTimer = setTimeout(() => {
    state.now++;
    state.offline = state.connecting = false;
    state.recovered = true;
    state.retryCount = 0;
    postFresh();
    render();
    if (!state.hidden && !dialog.open && document.activeElement === document.body) find("pause-now").focus();
  }, 480);
}

function inspect(intent) {
  mode = intent;
  draftEntry = state.entries[state.selected];
  const isTrial = mode === "trial";
  find("dialog-title").textContent = mode === "setup" ? "用样例试算分享" : mode === "resume" ? "恢复前，核对分享范围" :
    isTrial ? "如果现在撤回整屏截图" : "检查与撤回";
  find("dialog-intro").textContent = "模拟目标 demo.example · 每 30 秒一次。先试算，确认前权限不会改变。";
  find("dialog-pause").hidden = !state.allowed || state.paused;
  find("allow-state").checked = state.allowed;
  find("allow-screen").checked = state.screenshots && !isTrial;
  find("preview-title").textContent = "以「私人笔记」为例，比较同样条件下的内容";
  find("old-time").textContent = draftEntry ? clock(draftEntry.time) + " 记录" : "现在";
  find("new-time").textContent = state.paused ? "恢复后预计" : "下次预计";
  compare();
  dialog.showModal();
}

function compare() {
  const status = find("allow-state").checked;
  const screenshot = find("allow-screen");
  if (!status) screenshot.checked = false;
  screenshot.disabled = !status;
  const photo = screenshot.checked;
  const before = draftEntry?.sent;
  const rows = [
    ["整屏截图", before ? photos[draftEntry.shot] : "未发送", photo ? "模糊后发送" : "不采集"],
    ["窗口标题", before ? "已隐藏" : "未发送", status ? "隐藏" : "不发送"],
    ["设备与电源", before ? "已打包" : "未发送", status ? "发送" : "不发送"]
  ];
  find("preview").innerHTML = rows.map(([key, oldValue, next]) =>
    "<tr><th scope='row'>" + key + "</th><td>" + oldValue + "</td><td>" + next + "</td></tr>"
  ).join("");
  const resume = mode === "resume";
  const effect = !status ? "所有分享均关闭，待发项会被清除。" :
    state.paused && !resume ? "保存后仍会暂停分享。" :
    state.offline ? "断网时不会发送，重连只取一份新状态。" : "确认后仅按右列的范围分享。";
  find("effect").textContent = effect + (!photo && state.screenshots && status ? " 不再截屏。" : "");
  find("commit").textContent = !state.allowed ? "开始模拟分享" : !status ? "撤回全部分享" :
    resume ? "确认恢复分享" : !photo && state.screenshots ? "确认撤回截图" :
    photo && !state.screenshots ? "允许整屏截图" : "保存设置";
  find("commit").disabled = !state.allowed && !status ||
    state.allowed === status && state.screenshots === photo && !resume;
}

function commit() {
  const wasAllowed = state.allowed;
  state.allowed = find("allow-state").checked;
  state.screenshots = state.allowed && find("allow-screen").checked;
  state.now++;
  if (!state.allowed) {
    clearTimeout(retryTimer);
    state.connecting = state.paused = false;
    state.entries = [];
    state.selected = -1;
    state.retryCount = 0;
    state.lastAck = state.lastDispatch = null;
  } else if (!wasAllowed || mode === "resume") {
    state.paused = false;
    state.configured = true;
    state.recovered = false;
    if (!state.offline) postFresh();
    else {
      state.entries.push({time: state.now, result: "waiting", shot: "off", sent: false});
      state.entries = state.entries.slice(-6);
      state.selected = state.entries.length - 1;
    }
  }
  dialog.close();
  render();
  find("pause-now").focus();
}

find("strip").addEventListener("keydown", event => {
  const positions = { ArrowLeft: state.selected - 1, ArrowRight: state.selected + 1,
    ArrowDown: state.selected + 1, ArrowUp: state.selected - 1, Home: 0, End: state.entries.length - 1 };
  if (Object.hasOwn(positions, event.key)) {
    event.preventDefault();
    choose(positions[event.key], true);
  }
});
find("older").onclick = () => choose(state.selected - 1, true);
find("newer").onclick = () => choose(state.selected + 1, true);
find("latest").onclick = () => choose(state.entries.length - 1, true);
find("pause-now").onclick = find("tray-pause").onclick = pause;
find("dialog-pause").onclick = () => {
  dialog.close();
  pause();
  find("pause-now").focus();
};
find("permissions").onclick = () => inspect("permissions");
find("trial").onclick = () => inspect(state.screenshots ? "trial" : "permissions");
find("retry-now").onclick = reconnect;
find("allow-state").onchange = find("allow-screen").onchange = compare;
find("dismiss").onclick = find("cancel").onclick = () => dialog.close();
find("commit").onclick = commit;
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  draftEntry = null;
  find("old-time").textContent = "";
  find("preview").replaceChildren();
});
find("hide").onclick = () => {
  state.hidden = true;
  render();
  find("open-app").focus();
};
find("open-app").onclick = () => {
  state.hidden = false;
  render();
  (find("strip").querySelector(".selected") || find("pause-now")).focus();
};
find("theme").onchange = event => { document.documentElement.dataset.theme = event.target.value; };
labButtons.forEach(button => { button.onclick = () => reset(button.dataset.scene); });
window.addEventListener("resize", () => {
  if (!state.hidden) renderFilm(find("strip").contains(document.activeElement));
});
reset("online");
