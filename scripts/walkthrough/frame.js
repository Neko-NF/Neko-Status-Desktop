// This file runs only in the opaque, sandboxed demo frame.
(() => {
  'use strict';
  const [requested, appearance] = window.name.split('.');
  const scene = ['first','daily','protected','offline','time'].includes(requested) ? requested : 'first';
  const theme = appearance === 'dark' ? 'dark' : 'light';
  window.name = '';
  // The test fixture normally uses a local scene query. Supply its input
  // lexically. A query or fragment on the downloaded HTML has no authority.
  (function(location) {
    [[ fixture ]]
  })({ search: '?scene=' + scene + '&theme=' + theme });

  const model = window.scene;
  const host = window.neko;
  const $ = id => document.getElementById(id);
  const current = () => model.current();
  const sample = current();
  const origin = 'https://status.example';
  const key = 'DEMO-ONLY';
  const active = stage => ['sending','queued','confirmed','limited','waiting'].includes(stage);
  let mode = 'open', visibility, last = '', receipt = 20000;
  const relay = (action, info = {}) => parent.postMessage({ neko:action, ...info }, '*');
  model.replace({canSave:false,saved:false,endpoint:origin});
  window.neko = Object.freeze({
    request(command) {
      // Defense in depth. A browser autofill extension cannot turn this
      // into a path for submitting its values, even to the test adapter.
      if (command.kind === 'pair') {
        command = {kind:'pair',context:command.context,endpoint:origin,remember:false,
          method:command.method,user:command.method === 'login' ? 'visitor' : '',secret:key};
      }
      return host.request(command);
    },
    subscribe:host.subscribe,
  });
  window.nekoView = {
    async resume() { return undefined; },
    remember() {}, // The retained frame already owns this volatile position.
    interactive() { report(); },
    visibility(listener) { visibility = listener; return () => { visibility = undefined; }; },
  };

  function stamp(field, text) {
    const node = $(field);
    if (!node || node.readOnly) return;
    node.readOnly = true;
    node.tabIndex = -1;
    node.inputMode = 'none';
    node.autocomplete = 'off';
    node.required = false;
    node.dataset.lpignore = 'true';
    node.setAttribute('data-1p-ignore', 'true');
    node.setAttribute('aria-readonly','true');
    if (field === 'secret') node.type = 'text';
    node.value = text;
    if (field !== 'app-rule') node.dispatchEvent(new Event('input',{bubbles:true}));
  }
  function refresh() {
    stamp('endpoint',origin);
    stamp('user','visitor');
    stamp('secret',key);
    stamp('app-rule','');
    if ($('secret-label')) {
      const label = $('by-login').getAttribute('aria-pressed') === 'true' ? '密码' : '设备密钥';
      const text = label + '（模拟，已填好）';
      if ($('secret-label').textContent !== text) $('secret-label').textContent = text;
    }
    if ($('app-rule')) {
      const full = document.querySelectorAll('#rules bdi').length >= 4;
      $('app-rule').placeholder = full ? '已添加全部示例' : '点添加，使用示例程序';
      $('append-rule').disabled = full;
    }
    report();
  }
  // No free-form credentials, server names, program names or file drops.
  for (const type of ['paste','beforeinput','drop','dragover']) {
    document.addEventListener(type, event => event.preventDefault(), true);
  }
  const addSample = () => {
    const known = Array.from(document.querySelectorAll('#rules bdi'), item => item.textContent);
    const next = ['Notes.exe','Mail.exe','Editor.exe','Chat.exe'].find(item => !known.includes(item));
    if ($('app-rule')) $('app-rule').value = next ?? '';
  };
  document.addEventListener('click', e => {
    if (e.target.closest('#append-rule')) addSample();
  },true);
  document.addEventListener('submit', e => {
    if (e.target.id === 'rule-form') addSample();
  },true);
  document.addEventListener('keydown', e => {
    if (e.key === 'F2') {
      e.preventDefault();
      relay('rail');
    }
  },true);

  function report() {
    const page = $('surface').dataset.page;
    if (!page) return;
    const s = current();
    const data = {
      mode, page, stage:s.stage, screen:s.scope.screen, title:s.scope.title,
      trial:document.querySelector('[data-action="example"][aria-pressed="true"]')?.dataset.value,
      theme:document.documentElement.dataset.theme, sharing:active(s.stage),
      excludesNotes:Array.from(document.querySelectorAll('#rules bdi')).some(el=>el.textContent==='Notes.exe'),
      recovered:s.stage === 'confirmed' && s.receipts[0]?.screen === 'retry',
    };
    const state = JSON.stringify(data);
    if (state !== last) { last = state; relay('state',data); }
  }
  new MutationObserver(refresh).observe($('surface'),{
    childList:true,subtree:true,attributes:true,attributeFilter:['data-page','aria-pressed'],
  });
  host.subscribe(() => queueMicrotask(refresh));
  window.addEventListener('demo-action', event => {
    if (mode !== 'open') return;
    mode = event.detail === 'hide' ? 'tray' : 'exit';
    visibility?.(false);
    report();
  });
  window.addEventListener('message', ({source,data}) => {
    if (source !== parent || !data || mode === 'exit') return;
    if (data.neko === 'theme' && ['light','dark'].includes(data.theme)) {
      model.replace({prefs:{...current().prefs,theme:data.theme}});
    }
    if (data.neko === 'pause' && mode === 'tray' && active(current().stage)) {
      host.request({kind:'pause'});
    }
    if (data.neko === 'open') {
      if (mode === 'tray') { mode = 'open'; visibility?.(true); }
      $('title')?.focus({preventScroll:true});
      report();
    }
  });

  // Keep the synthetic timeline alive while reading the walkthrough. One
  // update per five seconds, no replay of missed intervals after a tab nap.
  const began = performance.now();
  function tick() {
    if (mode === 'exit' || document.hidden) return;
    const s = current();
    const now = Math.max(s.now, sample.now + Math.round(performance.now() - began));
    const time = sample.now + 5000 * Math.floor((now - sample.now) / 5000);
    const point = s.samples.at(-1);
    const delta = {now};
    const due = s.stage === 'confirmed' && s.lastAck != null ? s.lastAck + s.prefs.interval * 1000 : s.nextAt;
    if (time > point.at) {
      const index = Math.round((time - sample.now)/5000);
      const cpu = Math.round((21 + 9 * Math.sin(.41 * index) + 5 * Math.cos(index * 1.12))*10)/10;
      const used = Math.round((9.36 + Math.sin(index*.68)*.17)*2**30);
      delta.samples = [...s.samples.slice(-59),{...point,at:time,cpu,used}];
    }
    if (active(s.stage) && s.until != null && now >= s.until) {
      Object.assign(delta,{stage:'expired',context:s.context+1,nextAt:null,until:null});
    } else if (due != null && now >= due) {
      if (s.stage === 'waiting') {
        model.replace(delta);
        host.request({kind:'retry'});
        return;
      }
      if (s.stage === 'confirmed') {
        const row = {
          at:now-600,acknowledgedAt:now,id:++receipt,outcome:'confirmed',
          title:s.scope.title ? 'shared' : 'off',screen:s.scope.screen ? 'mosaic':'off',
          imageResult:s.scope.screen ? 'stored':'none',
        };
        Object.assign(delta,{lastAck:now,nextAt:now+s.prefs.interval*1000,receipts:[row,...s.receipts.slice(0,11)]});
      }
    }
    model.replace(delta);
  }
  setInterval(tick,5000);
  document.addEventListener('visibilitychange',tick);
})();
