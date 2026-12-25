// Offline consumer. Only data from the closed hosted collector schema reaches either report.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const phases = ['launch','settle','visible','hide','grace','tray','reopen','resettle','again','exit','drain'];
const windows = ['visible','tray','again'];
const moments = ['launch','hide','reopen','exit','drain'];
const metrics = ['privateWsMiB','privateMiB','cpuPct','threads','handles','processes'];
const uint = n => Number.isSafeInteger(n) && n >= 0;
const round = n => Math.round(n * 1e5) / 1e5;
const mib = n => round(n / 1048576);
const check = ok => { if (!ok) throw new Error('Invalid hosted recording'); };
const keys = (value,list) => {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const fields = list.split(' ');
  check(Object.keys(value).length === fields.length && fields.every(k => Object.hasOwn(value,k)));
};
export function median(values) {
  if (!values.length || !values.every(Number.isFinite)) return null;
  const sorted = [...values].sort((a,b) => a-b);
  return round((sorted[(sorted.length-1)>>1]+sorted[sorted.length>>1])/2);
}

function validateHeader(h) {
  keys(h,'kind schema revision artifacts build logical ramMiB pwsh periodMs steadyMs');
  check(h.kind==='host' && [1,2].includes(h.schema) && typeof h.revision==='string' && /^[0-9a-f]{40}$/.test(h.revision));
  check([h.build,h.pwsh].every(v=>typeof v==='string' && /^\d+(?:\.\d+){1,3}$/.test(v)));
  check(h.periodMs===500 && [h.logical,h.ramMiB].every(v=>uint(v)&&v>0));
  check(uint(h.steadyMs) && h.steadyMs>=7000 && h.steadyMs<=3600000 && h.steadyMs%h.periodMs===0);
  if (h.schema===1) check(h.steadyMs===7000);
  check(Array.isArray(h.artifacts));
  const order=h.artifacts.map(a=>{
    keys(a,'variant binary asar');
    const hash=v=>typeof v==='string' && /^[\da-f]{64}$/i.test(v);
    check(['Tauri','Native','Electron'].includes(a.variant) && hash(a.binary));
    check(a.variant==='Electron' ? hash(a.asar) : a.asar===null);
    return a.variant;
  });
  check(['Tauri,Native,Electron','Tauri,Electron'].includes(order.join(',')));
  return order;
}

function validateTick(tick, prior, h) {
  const detailed=h.schema===2;
  keys(tick,'kind phase atMs readMs failure point'+(detailed?' phaseStartMs':''));
  const {phase,atMs,readMs,failure,point:p}=tick;
  check(phases.includes(phase) && uint(atMs) && uint(readMs));
  if (prior) check(atMs>=prior.atMs && phases.indexOf(phase)>=phases.indexOf(prior.phase));
  if (detailed) {
    if (windows.includes(phase)) {
      check(uint(tick.phaseStartMs) && tick.phaseStartMs<=atMs);
      if (prior?.phase===phase) check(prior.phaseStartMs===tick.phaseStartMs);
      else if (prior) check(tick.phaseStartMs>=prior.atMs);
    } else check(tick.phaseStartMs===null);
  }
  if (failure!==null) { check(['counters','metadata','projection'].includes(failure) && p===null); return; }
  const extra=' missingAppRows missingWebRows staleRows conflicts profileHosts treeWeb cachedWeb unknownWeb cpuSpan100ns';
  keys(p,'owner processes ambiguous missingRows unreadableWeb web webHosts profileMatches renderers privateWs privateBytes threads handles cpuPct'+(detailed?extra:''));
  check(typeof p.owner==='boolean' && (p.cpuPct===null || (Number.isFinite(p.cpuPct) && p.cpuPct>=0 && p.cpuPct<=100)));
  for(const k of Object.keys(p)) if(!['owner','cpuPct','cpuSpan100ns'].includes(k)) check(uint(p[k]));
  check(p.web<=p.processes && p.webHosts<=p.web && p.renderers<=p.processes && (!p.owner||p.processes>0));
  if (detailed) {
    check(p.missingAppRows+p.missingWebRows===p.missingRows && p.conflicts<=p.ambiguous);
    check(p.profileMatches+p.treeWeb+p.cachedWeb===p.web && p.profileHosts<=Math.min(p.webHosts,p.profileMatches));
    check(p.unknownWeb+p.webHosts<=p.web);
    if (p.cpuPct===null) check(p.cpuSpan100ns===null);
    else check(uint(p.cpuSpan100ns) && p.cpuSpan100ns>0 && p.processes>0);
  }
}

function uncertain(p) {
  return Boolean(p.ambiguous || p.missingRows || p.staleRows || p.unknownWeb);
}

function interval(ticks, phase, variant, h) {
  const warnings=new Set();
  const stable=ticks.filter(t=>t.phase===phase);
  const points=[];
  const detailed=h.schema===2;
  const planned=h.steadyMs/h.periodMs+(detailed?1:0);
  // Older records have no explicit boundaries and omit the final observation.
  const begin=stable[0]?.phaseStartMs ?? stable[0]?.atMs ?? 0;
  const end=begin+h.steadyMs;
  let previous=null, lastValid=begin, maxGap=0, integrated=0, cpuMs=0, cpuIntervals=0;
  for (const tick of stable) {
    const {point:p,atMs,readMs}=tick;
    if (readMs>=h.periodMs) warnings.add('slow-collector');
    if (!p) { warnings.add('missing-tick'); previous=null; continue; }
    if (p.unreadableWeb) warnings.add('unreadable-webview-metadata');
    if (p.ambiguous) warnings.add('ambiguous-process');
    if (p.missingRows) warnings.add('missing-counter-row');
    if (p.staleRows) warnings.add('process-identity-mismatch');
    if (p.conflicts) warnings.add('conflicting-process-metadata');
    if (p.unknownWeb) warnings.add('unknown-webview-role');
    if (!p.owner) warnings.add('owner-unobserved');
    const shown=phase!=='tray';
    const missingBrowser=shown && variant==='Tauri' && (!p.webHosts || p.web<2);
    const missingRenderer=shown && variant!=='Native' && !p.renderers;
    // A single match elsewhere in the window cannot validate this sample.
    const missingProfile=variant==='Tauri' && (shown || p.web>0) && !(detailed?p.profileHosts:p.profileMatches);
    if (missingBrowser) warnings.add('webview-host-missing');
    if (missingRenderer) warnings.add('renderer-missing');
    if (missingProfile) warnings.add('isolated-webview-profile-unconfirmed');
    const outside=atMs>end+h.periodMs;
    if (outside) warnings.add('late-boundary');
    if (!p.owner || uncertain(p) || missingBrowser || missingRenderer || missingProfile || outside) {
      // Break the CPU chain only. Retain the preceding valid time for gaps.
      previous=null;
      continue;
    }
    points.push(p);
    maxGap=Math.max(maxGap,atMs-lastValid);
    lastValid=atMs;
    if (previous) {
      const dt=atMs-previous.atMs;
      const span=detailed?p.cpuSpan100ns/10000:dt;
      // The PerfProc observation must lie within the two provider reads.
      // Allow 2 ms for integer stopwatch truncation and clock quantization.
      const plausible=span>=dt-previous.readMs-2 && span<=dt+readMs+2;
      if (dt>0 && dt<=2*h.periodMs && span>0 && span<=2*h.periodMs && plausible && p.cpuPct!==null) {
        integrated+=p.cpuPct*span;
        cpuMs+=span;
        cpuIntervals++;
      } else warnings.add('cpu-interval-skipped');
    }
    previous=tick;
  }
  maxGap=Math.max(maxGap,end-lastValid);
  const cpuCoverage=Math.min(1,cpuMs/((planned-1)*h.periodMs));
  const cpuWindowCoverage=Math.min(1,cpuMs/h.steadyMs);
  if (points.length<planned*0.85 || maxGap>h.periodMs*3) warnings.add('low-sample-coverage');
  if (cpuCoverage<0.75) warnings.add('low-cpu-coverage');
  const qualified=!warnings.has('low-sample-coverage') && !warnings.has('low-cpu-coverage');
  const middle=key=>median(points.map(p=>p[key]));
  return {
    qualified, warnings:[...warnings], planned, observed:stable.length, used:points.length,
    cpuCoverage:round(cpuCoverage), cpuWindowCoverage:round(cpuWindowCoverage), cpuIntervals,
    cpuMs:round(cpuMs), maxGapMs:maxGap,
    privateWsMiB:points.length ? mib(middle('privateWs')) : null,
    privateMiB:points.length ? mib(middle('privateBytes')) : null,
    cpuPct:cpuMs ? round(integrated / cpuMs) : null,
    threads:middle('threads'),handles:middle('handles'),processes:middle('processes'),
  };
}

function finish(run, end, h) {
  keys(end,'kind times ownerExit forwardExit failure');
  check(end.failure===null || [...phases,'isolation','cleanup'].includes(end.failure));
  check([end.ownerExit,end.forwardExit].every(n=>n===null || Number.isSafeInteger(n)));
  check(end.times && typeof end.times==='object' && !Array.isArray(end.times));
  check(Object.entries(end.times).every(([k,v])=>moments.includes(k) && uint(v)));
  const {variant,round:index,ticks}=run;
  const windowsByName=Object.fromEntries(windows.map(p=>[p,interval(ticks,p,variant,h)]));
  const warnings=[];
  const tail=ticks.filter(t=>t.phase==='drain').slice(-2);
  if (tail.length!==2 || tail[1].atMs-tail[0].atMs<h.periodMs-1 ||
      tail.some(t=>!t.point || t.point.processes || uncertain(t.point) || t.point.unreadableWeb)) {
    warnings.push('exit-unverified');
  }
  if (end.failure || end.ownerExit!==0 || end.forwardExit!==0) warnings.push('lifecycle-failed');
  if (!moments.every(key=>uint(end.times[key])) || !phases.every(phase=>ticks.some(t=>t.phase===phase))) {
    warnings.push('incomplete-timeline');
  }
  // Lifecycle, stable-window coverage and sampled transition peaks have
  // separate validity rules. A transition race does not invalidate a later window.
  const complete=!warnings.length;
  if (ticks.some(t=>!t.point)) warnings.push('missing-snapshots');
  if (ticks.some(t=>t.point && uncertain(t.point))) warnings.push('attribution-gaps');
  if (ticks.some(t=>t.point?.unreadableWeb)) warnings.push('unreadable-webview-metadata');
  const peaks={}, transitions={};
  for (const [label,group] of Object.entries({launch:['launch','settle'], hide:['hide','grace'], reopen:['reopen','resettle'], exit:['exit','drain']})) {
    const samples=ticks.filter(t=>group.includes(t.phase));
    // Exit can leave a verified browser family after the owner has disappeared.
    const points=samples.filter(t=>t.point && !uncertain(t.point) && (label==='exit'?t.point.processes:t.point.owner));
    peaks[label]=points.length ? mib(points.reduce((n,t)=>Math.max(n,t.point.privateWs),0)) : null;
    const sum=key=>samples.reduce((n,t)=>n+(t.point?.[key]??0),0);
    transitions[label]={
      observed:samples.length, missing:samples.filter(t=>!t.point).length,
      uncertain:samples.filter(t=>t.point && uncertain(t.point)).length,
      unreadable:samples.filter(t=>t.point?.unreadableWeb).length,
      missingRows:sum('missingRows'),
      missingAppRows:h.schema===2?sum('missingAppRows'):null,
      missingWebRows:h.schema===2?sum('missingWebRows'):null,
    };
  }
  return {variant,round:index,complete,failure:end.failure,ownerExit:end.ownerExit,forwardExit:end.forwardExit,
    times:end.times,observedPeakPrivateWsMiB:peaks,transitions,windows:windowsByName,warnings};
}

export function report(lines) {
  const [header,...records]=lines;
  const order=validateHeader(header);
  let run;
  const runs=[];
  for (const item of records) {
    if (item.kind==='start') {
      keys(item,'kind variant round');
      const index=runs.length;
      const round=1+Math.floor(index/order.length);
      check(!run && item.round===round && round<=3 && item.variant===order[(index+round-1)%order.length]);
      run={variant:item.variant,round,ticks:[]};
    } else if (item.kind==='tick') {
      check(run);
      validateTick(item,run.ticks.at(-1),header);
      run.ticks.push(item);
    } else {
      check(item.kind==='end' && run);
      runs.push(finish(run,item,header));
      run=null;
    }
  }
  check(!run);
  const complete=runs.length===3*order.length && runs.every(r=>r.complete);
  const candidates=order.map(variant=>{
    const set=runs.filter(run=>run.variant===variant && run.complete);
    const times=Object.fromEntries(moments.map(k=>[k,set.length===3?median(set.map(r=>r.times[k])):null]));
    const intervals=Object.fromEntries(windows.map(phase=>{
      const valid=set.map(r=>r.windows[phase]).filter(w=>w.qualified);
      const data=Object.fromEntries(metrics.map(k=>[k,valid.length===3?median(valid.map(w=>w[k])):null]));
      return [phase,{sampledRounds:valid.length,...data}];
    }));
    return {variant,times,intervals};
  });
  const comparable=complete && candidates.every(c=>windows.every(p=>c.intervals[p].sampledRounds===3));
  return {header,complete,comparable,candidates,runs};
}

export function markdown(summary) {
  const {header,complete,comparable,candidates,runs}=summary;
  const number=n=>n==null?'—':String(n);
  const row=fields=>'| '+fields.map(number).join(' | ')+' |';
  const names={visible:'首次可见',tray:'收起后',again:'再次可见'};
  const text=[
    header.steadyMs===7000?'# Windows 同机短测':'# Windows 同机测量',
    '',
    '提交 '+header.revision.slice(0,12)+'，Windows '+header.build+'，'+header.logical+' 个逻辑处理器，'+header.ramMiB+' MiB 内存。',
    '',
    complete?'所有轮次均已正常退出，两次连续观测未发现归属本轮的残留进程。':'**未完成全部轮次或退出核验。请查看下方记录。**',
    comparable?'各阶段均有三轮符合覆盖条件的记录。':'**部分样本不满足比较条件。缺测保留为横线。**',
    '',
    '## 三轮中位数',
    '',
    row(['候选','阶段','专用工作集 MiB','专用字节 MiB','全机 CPU %','线程','句柄','进程']),
    '|---|---|---:|---:|---:|---:|---:|---:|',
  ];
  for (const {variant,intervals} of candidates) {
    for (const phase of windows) text.push(row([variant,names[phase],...metrics.map(k=>intervals[phase][k])]));
  }
  text.push('', '## 窗口和退出耗时，单位为毫秒', '',
    row(['候选','首次可见','收起','再次可见','主进程退出','退出后确认清空']),
    '|---|---:|---:|---:|---:|---:|');
  for (const {variant,times} of candidates) text.push(row([variant,...moments.map(k=>times[k])]));
  text.push('', '## 逐轮覆盖情况', '',
    row(['轮次','候选','首次可见','收起后','再次可见','主进程退出码','转发退出码','警告']),
    '|---:|---|---|---|---|---:|---:|---|');
  for (const run of runs) {
    const warnings=[...run.warnings];
    if (run.failure) warnings.unshift(run.failure);
    const coverage=windows.map(phase=>{
      const w=run.windows[phase];
      if (w.warnings.length) warnings.push(phase+' '+w.warnings.join(', '));
      return w.used+'/'+w.planned+' · '+(w.cpuWindowCoverage*100).toFixed(1)+'% · '+w.maxGapMs+' ms';
    });
    text.push(row([run.round,run.variant,...coverage,run.ownerExit,run.forwardExit,warnings.join(' · ')||'无']));
  }
  text.push('', '各阶段依次列出可用样本数与计划样本数、CPU 时间占完整测量窗口的比例、有效样本最大间隔。有效样本不足 85%、间隔超过三个采样周期或可计算的 CPU 时间不足计划差分时长的 75% 时，该轮对应阶段不参与比较。',
    '', header.schema===2
      ?'每段包括起止两端。全机 CPU 按同一组进程的相邻 PerfProc 计数器时间差加权，跳过成员变化、时钟异常和漏采。'
      :'旧版记录没有结束时刻的样本。CPU 按相邻采集开始时间差加权，计划差分时长为 6.5 秒。阶段边界从首次观测估算。',
    '', '## 过渡阶段观测', '',
    row(['轮次','候选','阶段','专用工作集采样峰值 MiB','采集失败','归属不确定','WebView 信息不可读','缺行合计','应用缺行','WebView 缺行']),
    '|---:|---|---|---:|---:|---:|---:|---:|---:|---:|');
  const labels={launch:'启动',hide:'收起及等待',reopen:'再次打开',exit:'退出及清理'};
  for (const run of runs) {
    for (const [phase,t] of Object.entries(run.transitions)) {
      if (t.observed) text.push(row([run.round,run.variant,labels[phase],run.observedPeakPrivateWsMiB[phase],
        t.missing,t.uncertain,t.unreadable,t.missingRows,t.missingAppRows,t.missingWebRows]));
    }
  }
  text.push('', '失败、归属不确定与信息不可读按采样次数计，缺行按当次缺失的计数器行数累计。过渡阶段单独评估，采样间隙内的瞬时峰值和短命进程可能遗漏。退出阶段包含可归属的残留子进程。',
    '', '每段测量 '+header.steadyMs/1000+' 秒，使用全新临时配置，默认关闭分享。收起后等待 24 秒才进入稳态测量。首次可见按窗口显示计时，不代表完成交互或系统冷启动。这项实验无法证明长期耗电、内存泄漏、真实分享负载或物理电脑上的排名。', '');
  return text.join('\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const base=resolve(process.argv[2]);
    const input=readFileSync(join(base,'ticks.jsonl'),'utf8').trimEnd().split(/\r?\n/).map(line=>JSON.parse(line));
    const summary=report(input);
    writeFileSync(join(base,'summary.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
    writeFileSync(join(base,'summary.md'),markdown(summary),{flag:'wx'});
    if (!summary.comparable) {
      console.error('Incomplete lifecycle or insufficient measurement coverage. Review summary.md.');
      process.exitCode=1;
    }
  } catch {
    console.error('Cannot read a validated recording or create new output files.');
    process.exitCode=2;
  }
}
