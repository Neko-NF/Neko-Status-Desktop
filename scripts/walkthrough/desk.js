(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const scenes = [
    ['first','首次连接','从本机开始','点「连接服务」。演示已填好虚拟密钥，配对后仍要由你决定是否分享。'],
    ['daily','日常分享','谁能看到什么','CPU 和内存只在本机显示。打开底部的回执，看看每次实际发送了哪些内容。'],
    ['protected','试算与撤回','先试算，再撤回','打开「查看与撤回」，选择「隐私试算」。换一个前台应用，观察保护图的变化。'],
    ['offline','连接中断','断线之后','点「现在重试」。网络恢复后，第一条状态会跳过标题和截图。'],
    ['time','暂停与托盘','暂时离开窗台','点右上角的收起图标，或在首页按 Esc。试试直接在模拟托盘里暂停分享。'],
  ];
  const content = $('content').content.textContent;
  const mobile = matchMedia('(max-width:819px)');
  let frame, active = 0, mode = 'open', restoreFocus = false;

  function controls() {
    return mobile.matches ? $('pick') : $('chapters').children[active];
  }
  function appearance(theme) {
    document.documentElement.dataset.theme = theme;
    const label = theme === 'dark' ? '切换浅色' : '切换深色';
    $('theme').setAttribute('aria-label',label);
    $('theme').title = label;
  }
  function send(neko, fields = {}) {
    frame?.contentWindow?.postMessage({neko,...fields},'*');
  }
  function set(id,value) {
    if ($(id).textContent !== value) $(id).textContent = value;
  }
  function openScene(index, focus = true) {
    if (!scenes[index]) return;
    active = index;
    mode = 'open';
    $('pick').value = String(index);
    for (const [i,button] of [...$('chapters').children].entries()) {
      button.setAttribute('aria-selected',String(i === index));
      button.tabIndex = i === index ? 0 : -1;
    }
    const [id,label,title,hint] = scenes[active];
    set('headline',title);
    set('hint',hint);
    $('shelf').hidden = true;
    $('loading').hidden = false;
    $('stage').dataset.scene = id;
    $('stage').dataset.mode = mode;
    frame?.remove();
    frame = document.createElement('iframe');
    frame.title = '交互窗台 · ' + label + '（模拟设备）';
    frame.setAttribute('sandbox','allow-scripts');
    frame.setAttribute('referrerpolicy','no-referrer');
    frame.name = id + '.' + document.documentElement.dataset.theme;
    frame.srcdoc = content;
    restoreFocus = focus;
    $('stage').append(frame);
    if (focus) controls().focus({preventScroll:true});
  }

  function guide(data) {
    const { page, stage, screen, title, trial } = data;
    if (mode === 'tray' && !data.sharing) return ['安心离开','现在没有分享任何内容。点「从托盘打开」，核对窗台中的分享状态。'];
    if (mode === 'tray') return ['窗口收起以后','收起窗口会保留后台任务。要停止发送，请明确选择「暂停分享」。'];
    if (mode === 'exit') return ['演示已退出','本次模拟操作已清空。可重新打开当前场景，或切换到另一个场景。'];
    if (page === 'pair') return ['验证虚拟设备','点「验证并配对」模拟连接。地址和密钥均已锁定，无需输入任何信息。'];
    if (page === 'scope') return ['逐项确认','勾选「设备状态」才能开始。标题和截图可以分别选择，也可以设置自动停止时间。'];
    if (page === 'access' && !data.sharing) return ['清除先前的选择','目前已停发。你可以继续撤回先前选择的内容，或返回窗台。'];
    if (page === 'access' && screen) return ['随时收回选择','点「隐私试算」预览保护效果。回来后可单独撤回屏幕截图，其他项继续分享。'];
    if (page === 'access' && title) return ['截图已关闭','设备状态和标题仍在分享。点「撤回全部并停发」清除选择。'];
    if (page === 'access') return ['只剩设备状态','确认不再需要分享后，选择「撤回全部并停发」。'];
    if (page === 'simulate' && trial === 'notes' && !data.excludesNotes) return ['先加一个例外','便笺还没被排除。停发时点「添加」，演示会加入 Notes.exe。'];
    if (page === 'simulate' && trial === 'notes') return ['看看排除结果','命中排除名单时，标题和整张保护图都不会发送。这里的勾选只用于试算。'];
    if (page === 'simulate' && trial === 'untitled') return ['有图也可能没有标题','阅读器标题为空。允许截图且未排除此应用时，仍会附上保护图。'];
    if (page === 'simulate' && trial === 'unavailable') return ['识别失败就跳过','即使已授权，无法识别前台应用时也会跳过标题和保护图。'];
    if (page === 'simulate' && !data.excludesNotes) return ['试一次排除','请在停发时点「添加」加入示例程序，再选「便笺」比较结果。'];
    if (page === 'simulate') return ['试一次排除','点一下左图的黄色便笺，或选择上方的「便笺」。试算不会更改授权。'];
    if (page === 'history') return ['确认到哪一步','最近 12 条记录只留时间和类型。状态确认与图像保存分开显示。'];
    if (page === 'keys') return ['这里使用浏览器','部分组合键由浏览器保留。演示中可用 Esc 返回或收起，用 F2 回到场景选择。'];
    if (page === 'preferences') return ['试试不同的外观','切换深浅色或减少动态效果。所有设置都只在本次离线演示中生效。'];
    if (page !== 'home') return ['留在演示里','这里的操作只影响当前模拟场景。按 Esc 返回上一级，或重置场景从头体验。'];
    if (stage === 'paused') return ['分享已经停止','不会自动恢复。再次核对范围时，每一项都需要重新勾选。'];
    if (stage === 'expired') return ['到时间了','分享已自动停止。再次开始前，仍需重新核对每一项。'];
    if (stage === 'sending') return ['等待确认','本机已经准备好。收到服务回应后，才能确认这一条分享的结果。'];
    if (data.recovered) return ['连接已恢复','打开底部回执。上次结果未知的内容没有重发，新的一条跳过了标题和截图。'];
    if (stage === 'confirmed' && active === 3) return ['恢复日常分享','打开底部记录。重连时跳过了敏感内容，后续按当前范围分享。'];
    if (stage === 'confirmed' && active === 0) return ['第一条回执','检查分享范围和最近确认时间。点「暂停分享」或按 Ctrl + . 即可停发。'];
    if (stage === 'confirmed' && active === 2 && !screen) return ['截图已关闭','新发送将不再附图。撤回无法删除已保存的旧图，底部仍显示上一次结果。'];
    if (stage === 'local') return scenes[0].slice(2);
    return scenes[active].slice(2);
  }

  window.addEventListener('message', ({source,data}) => {
    if (!frame || source !== frame.contentWindow || !data) return;
    if (data.neko === 'rail') { controls().focus(); return; }
    if (data.neko !== 'state' || !['open','tray','exit'].includes(data.mode)) return;
    const changed = mode !== data.mode;
    mode = data.mode;
    $('stage').dataset.mode = mode;
    $('loading').hidden = true;
    $('shelf').hidden = mode === 'open';
    frame.hidden = mode !== 'open';
    if (mode === 'open' && ['dark','light'].includes(data.theme)) appearance(data.theme);
    const [title,hint] = guide(data);
    set('headline',title);
    set('hint',hint);
    if (mode !== 'open') {
      const exit = mode === 'exit';
      const stopping = document.activeElement === $('stop');
      $('stop').hidden = exit || !data.sharing;
      set('shelf-label',exit ? '模拟退出' : '模拟托盘');
      set('shelf-title',exit ? '已退出 Neko' : data.stage === 'paused' ? '分享已暂停' : '已收回托盘');
      set('shelf-detail',exit ? '本次演示已结束，刷新和切换场景都不会保留记录。'
        : !data.sharing ? '当前没有发送。打开窗口后可核对设备状态。'
        : data.stage === 'waiting' ? '连接中断，仍会重试。可在此处暂停。'
        : '模拟设备仍在分享，' + (data.screen ? '允许保护图。' : '屏幕截图已关闭。'));
      set('open',exit ? '重新体验' : '从托盘打开');
      if (changed || stopping) $('open').focus({preventScroll:true});
      if (exit) { frame.remove(); frame = undefined; }
    } else if (restoreFocus) {
      controls().focus({preventScroll:true});
      restoreFocus = false;
    }
  });

  for (const [i,entry] of scenes.entries()) {
    const button = document.createElement('button');
    button.id = 'scene-' + entry[0];
    button.setAttribute('role','tab');
    button.setAttribute('aria-controls','stage');
    button.innerHTML = '<span class="no" aria-hidden="true">0' + (i+1) + '</span>' + entry[1] +
      '<svg viewBox="0 0 24 24" class="chevron" aria-hidden="true"><path d="M2 12h19M15 6l6 6-6 6"/></svg>';
    button.addEventListener('click',() => openScene(i));
    button.addEventListener('keydown',e => {
      const next = { Home:0, End:scenes.length-1, ArrowUp:(i+scenes.length-1)%scenes.length,
        ArrowDown:(i+1)%scenes.length }[e.key];
      if (next == null) return;
      e.preventDefault();
      openScene(next);
    });
    $('chapters').append(button);
    $('pick').add(new Option('0' + (i+1) + '  ' + entry[1],String(i)));
  }
  window.addEventListener('keydown',event => {
    if (event.key !== 'F2' || event.repeat) return;
    event.preventDefault();
    if (mode === 'open') { frame.focus({preventScroll:true}); send('open'); }
    else $('open').focus();
  });
  $('pick').addEventListener('change',() => openScene(Number($('pick').value)));
  $('reset').addEventListener('click',() => openScene(active));
  $('theme').addEventListener('click',() => {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    appearance(theme);
    send('theme',{theme});
  });
  $('open').addEventListener('click',() => {
    if (mode === 'exit') { openScene(active); return; }
    frame.hidden = false;
    frame.focus({preventScroll:true});
    send('open');
  });
  $('stop').addEventListener('click',() => send('pause'));
  appearance(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  openScene(0,false);
})();
