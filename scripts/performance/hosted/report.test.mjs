import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { markdown, median, report } from './report.mjs';

function fixture(variants=['Tauri','Native','Electron'],schema=1,steadyMs=7000) {
  const lines=[{kind:'host',schema,revision:'a'.repeat(40),build:'10.0.20348',pwsh:'7.4.0',logical:4,
    ramMiB:8192,periodMs:500,steadyMs,
    artifacts:variants.map(variant=>({variant,binary:'A'.repeat(64),asar:variant==='Electron'?'B'.repeat(64):null}))}];
  for (let round=1; round<=3; round++) {
    for (let i=0; i<variants.length; i++) {
      const variant=variants[(i+round-1)%variants.length];
      lines.push({kind:'start',variant,round});
      let atMs=0;
      for (const phase of ['launch','settle','visible','hide','grace','tray','reopen','resettle','again','exit','drain']) {
        const measured=['visible','tray','again'].includes(phase);
        const count=phase==='drain'?2:measured?steadyMs/500+(schema===2?1:0):1;
        const phaseStartMs=measured?atMs:null;
        for(let j=0;j<count;j++) {
          const alive=phase!=='drain';
          const browser=alive && phase!=='tray' && variant!=='Native';
          const edge=browser && variant==='Tauri';
          const point={owner:alive,processes:alive?(browser?4:1):0,ambiguous:0,missingRows:0,unreadableWeb:0,
            web:edge?3:0,webHosts:edge?1:0,profileMatches:edge?1:0,renderers:browser?1:0,
            privateWs:alive?round*1048576:0,privateBytes:alive?round*2097152:0,
            threads:alive?30:0,handles:alive?125:0,cpuPct:alive?round/2:null};
          const tick={kind:'tick',phase,atMs,readMs:10,failure:null,point};
          if (schema===2) {
            tick.phaseStartMs=phaseStartMs;
            Object.assign(point,{missingAppRows:0,missingWebRows:0,staleRows:0,conflicts:0,profileHosts:edge?1:0,
              treeWeb:edge?2:0,cachedWeb:0,unknownWeb:0,cpuSpan100ns:alive?5000000:null});
          }
          lines.push(tick);
          atMs+=500;
        }
      }
      lines.push({kind:'end',ownerExit:0,forwardExit:0,failure:null,times:{launch:10*round,hide:2,reopen:8,exit:80,drain:540}});
    }
  }
  return lines;
}

test('three fresh rounds, order and medians for two or three candidates',()=>{
  for(const names of [['Tauri','Electron'],['Tauri','Native','Electron']]) {
    const summary=report(fixture(names));
    assert.equal(summary.comparable,true);
    assert.equal(summary.runs.length,names.length*3);
    for (const choice of summary.candidates) {
      assert.equal(choice.times.launch,20);
      assert.deepEqual(choice.intervals.visible,{sampledRounds:3,privateWsMiB:2,privateMiB:4,cpuPct:1,threads:30,handles:125,processes:choice.variant==='Native'?1:4});
    }
    assert.match(markdown(summary),/三轮中位数/);
  }
  assert.equal(median([]),null);
  assert.equal(median([1,null]),null);
  assert.equal(median([3,1,2,2]),2);
});

test('weight CPU by actual adjacent intervals and skip changed families',()=>{
  const lines=fixture(), ticks=lines.filter(t=>t.phase==='visible').slice(0,14);
  ticks[0].point.cpuPct=99; // previous phase
  ticks[1].atMs-=250;
  ticks[1].point.cpuPct=4;
  ticks[2].point.cpuPct=2;
  ticks[3].point.cpuPct=null;
  const result=report(lines).runs[0].windows.visible;
  assert.equal(result.cpuMs,6000);
  assert.equal(result.cpuPct,0.83333);
  assert(result.warnings.includes('cpu-interval-skipped'));
});

test('legacy CPU coverage distinguishes adjacent periods from the full window',()=>{
  const out=report(fixture());
  const w=out.runs[0].windows.visible;
  assert.equal(w.cpuIntervals,13);
  assert.equal(w.cpuMs,6500);
  assert.equal(w.cpuCoverage,1);
  assert.equal(w.cpuWindowCoverage,0.92857);
  assert.match(markdown(out),/92\.9%/);
  assert.equal(out.runs[0].transitions.reopen.missingWebRows,null);
});

test('v2 includes both endpoints and uses the provider clock, skipping impossible spans',()=>{
  const lines=fixture(undefined,2), ticks=lines.filter(t=>t.phase==='visible').slice(0,15);
  const w=report(lines).runs[0].windows.visible;
  assert.equal(w.planned,15);
  assert.equal(w.cpuIntervals,14);
  assert.equal(w.cpuMs,7000);
  assert.equal(w.cpuWindowCoverage,1);
  assert.equal(w.maxGapMs,500);
  ticks[0].point.cpuPct=99; // prior phase
  Object.assign(ticks[1].point,{cpuPct:4,cpuSpan100ns:4900000});
  Object.assign(ticks[2].point,{cpuPct:2,cpuSpan100ns:5100000});
  ticks[3].point.cpuSpan100ns=7500000; // cannot fit into either 10 ms read
  const out=report(lines);
  const changed=out.runs[0].windows.visible;
  assert.equal(changed.cpuIntervals,13);
  assert.equal(changed.cpuMs,6500);
  assert.equal(changed.cpuPct,0.88154);
  assert(changed.warnings.includes('cpu-interval-skipped'));
  assert.equal(out.comparable,true);
  assert.match(markdown(out),/PerfProc/);
});

test('a pair of invalid rows cannot hide a gap crossing three periods',()=>{
  const lines=fixture(), ticks=lines.filter(t=>t.phase==='visible').slice(0,14);
  ticks[2].point.missingRows=1;
  ticks[3].point.missingRows=1;
  ticks[4].atMs+=12;
  const out=report(lines), w=out.runs[0].windows.visible;
  assert.equal(w.used,12);
  assert.equal(w.cpuIntervals,10);
  assert.equal(w.maxGapMs,1512);
  assert(w.cpuCoverage>=0.75);
  assert(w.warnings.includes('low-sample-coverage'));
  assert.equal(out.comparable,false);
});

test('long windows see missing leading and trailing samples independently of CPU coverage',()=>{
  const lines=fixture(['Tauri','Electron'],2,300000);
  const visible=lines.filter(t=>t.phase==='visible').slice(0,601);
  const tray=lines.filter(t=>t.phase==='tray').slice(0,601);
  for (const t of [...visible.slice(0,4),...tray.slice(-4)]) Object.assign(t,{point:null,failure:'metadata'});
  const out=report(lines);
  for (const phase of ['visible','tray']) {
    const w=out.runs[0].windows[phase];
    assert.equal(w.used,597);
    assert.equal(w.maxGapMs,2000);
    assert.equal(w.cpuIntervals,596);
    assert(w.cpuCoverage>0.99);
    assert.equal(w.qualified,false);
  }
  assert.match(markdown(out),/每段测量 300 秒/);
});

test('profile provenance must hold for every included Tauri point',()=>{
  for (const schema of [1,2]) {
    const lines=fixture(undefined,schema);
    const ticks=lines.filter(t=>t.phase==='visible').slice(0,schema===1?14:15);
    for (const {point} of ticks.slice(1)) {
      if (schema===1) point.profileMatches=0;
      else point.profileHosts=0; // renderer profile alone cannot validate the browser host
    }
    const out=report(lines);
    const w=out.runs[0].windows.visible;
    assert.equal(w.used,1);
    assert(w.warnings.includes('isolated-webview-profile-unconfirmed'));
    assert.equal(out.comparable,false);
  }
});

test('new provenance diagnostics separate transient gaps, role conflicts and shutdown survivors',()=>{
  const lines=fixture(undefined,2);
  Object.assign(lines.find(t=>t.phase==='reopen').point,{missingRows:2,missingAppRows:1,missingWebRows:1,privateWs:12*1048576,cpuPct:null,cpuSpan100ns:null});
  Object.assign(lines.find(t=>t.phase==='exit').point,{owner:false,unreadableWeb:1,privateWs:3*1048576});
  const out=report(lines), r=out.runs[0];
  assert.equal(out.comparable,true);
  assert.equal(r.observedPeakPrivateWsMiB.exit,3);
  assert.equal(r.observedPeakPrivateWsMiB.reopen,1); // only the following verified resettle sample
  assert.equal(r.transitions.exit.unreadable,1);
  assert.equal(r.transitions.reopen.missingAppRows,1);
  assert.equal(r.transitions.reopen.missingWebRows,1);
  assert.equal(r.transitions.reopen.uncertain,1);
  assert(r.warnings.includes('unreadable-webview-metadata'));
  for (const [change,warning] of [
    [{staleRows:1},'process-identity-mismatch'],
    [{ambiguous:1,conflicts:1},'conflicting-process-metadata'],
    [{unknownWeb:1},'unknown-webview-role'],
  ]) {
    const altered=structuredClone(lines);
    Object.assign(altered.find(t=>t.phase==='visible').point,change,{cpuPct:null,cpuSpan100ns:null});
    const w=report(altered).runs[0].windows.visible;
    assert.equal(w.used,14);
    assert(w.warnings.includes(warning));
  }
});

test('an unreadable last browser, stale metadata or duplicate drain timestamp cannot prove shutdown',()=>{
  for (const change of [
    t=>t[0].point.unreadableWeb=1,
    t=>t[1].point.staleRows=1,
    t=>t[1].atMs=t[0].atMs,
  ]) {
    const lines=fixture(undefined,2);
    change(lines.filter(t=>t.phase==='drain'));
    const out=report(lines);
    assert.equal(out.complete,false);
    assert(out.runs[0].warnings.includes('exit-unverified'));
  }
});

test('a versioned schema rejects malformed provenance and timing without weakening redaction',()=>{
  for (const change of [
    t=>delete t[0].point.cachedWeb,
    t=>t[0].point.treeWeb=100,
    t=>t[0].point.profileHosts=2,
    t=>t[0].point.conflicts=1,
    t=>t[0].point.missingAppRows=1,
    t=>t[0].point.cpuSpan100ns=null,
    t=>t[0].point.cpuPct=null,
    t=>t[0].point.cpuSpan100ns=-1,
    t=>t[0].point.creationDate=1,
    t=>t[1].phaseStartMs++,
    t=>t[0].phaseStartMs=null,
  ]) {
    const lines=fixture(undefined,2);
    change(lines.filter(t=>t.phase==='visible'));
    assert.throws(()=>report(lines));
  }
});

test('no comparison with missing WebView profile, invisible renderer or ambiguous neighbours',()=>{
  for (const [change,warning] of [
    [{profileMatches:0},'isolated-webview-profile-unconfirmed'],
    [{renderers:0},'renderer-missing'],
    [{ambiguous:1},'ambiguous-process'],
    [{webHosts:0},'webview-host-missing'],
    [{owner:false},'owner-unobserved'],
    [{cpuPct:null},'low-cpu-coverage'],
  ]) {
    const lines=fixture();
    for(const t of lines.filter(t=>t.phase==='visible').slice(0,14)) Object.assign(t.point,change);
    const out=report(lines);
    assert.equal(out.comparable,false);
    assert(out.runs[0].windows.visible.warnings.includes(warning));
    assert.equal(out.candidates[0].intervals.visible.privateWsMiB,null);
    assert.equal(out.candidates[0].intervals.tray.privateWsMiB,2);
  }
});

test('three missed steady ticks are not zero memory, even if other rounds look fine',()=>{
  const lines=fixture();
  for(const t of lines.filter(t=>t.phase==='tray').slice(0,3)) Object.assign(t,{point:null,failure:'projection'});
  const out=report(lines);
  assert.equal(out.runs[0].windows.tray.used,11);
  assert.equal(out.runs[0].windows.tray.privateWsMiB,1);
  assert.equal(out.comparable,false);
});

test('unverified exits, a failed launch or a nonzero forwarder cannot qualify',()=>{
  for(const field of ['ownerExit','forwardExit','failure']) {
    const lines=fixture();
    lines.find(t=>t.kind==='end')[field]=field==='failure'?'launch':-1;
    assert.equal(report(lines).complete,false);
  }
  const lines=fixture();
  lines.find(t=>t.phase==='drain').point.processes=1;
  assert.equal(report(lines).complete,false);
  assert.equal(report(lines.slice(0,1)).comparable,false);
});

test('reject reordered rounds, malformed ticks and data outside the redaction boundary',()=>{
  for (const change of [
    l=>l[1].variant='Electron',
    l=>l[1].round=2,
    l=>l[2].point.privateWs=-1,
    l=>l[3].atMs=-1,
    l=>l[3].point.cpuPct=101,
    l=>l[3].point.command='SYNTHETIC_SECRET',
    l=>l[0].path='SYNTHETIC_SECRET',
    l=>l.pop(),
  ]) {
    const lines=fixture();
    change(lines);
    assert.throws(()=>report(lines));
  }
});

test('CLI reports once, refuses overwrites and does not print untrusted input',()=>{
  const folder=mkdtempSync(join(tmpdir(),'neko-hosted-test-'));
  try {
    const run=()=>spawnSync(process.execPath,[fileURLToPath(new URL('report.mjs',import.meta.url)),folder],{encoding:'utf8'});
    const raw=join(folder,'ticks.jsonl');
    writeFileSync(raw,fixture().map(t=>JSON.stringify(t)).join('\n')+'\n');
    assert.equal(run().status,0);
    const summary=readFileSync(join(folder,'summary.json'),'utf8');
    assert.equal(JSON.parse(summary).comparable,true);
    assert.equal(run().status,2);
    assert.equal(readFileSync(join(folder,'summary.json'),'utf8'),summary);
    writeFileSync(raw,'SYNTHETIC_SECRET');
    const result=run();
    assert.equal(result.status,2);
    assert(!result.stderr.includes('SYNTHETIC_SECRET'));
  } finally { rmSync(folder,{recursive:true}); }
});
