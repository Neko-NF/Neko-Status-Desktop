import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { markdown, median, report } from './report.mjs';

function fixture(variants=['Tauri','Native','Electron']) {
  const lines=[{kind:'host',schema:1,revision:'a'.repeat(40),build:'10.0.20348',pwsh:'7.4.0',logical:4,
    ramMiB:8192,periodMs:500,steadyMs:7000,
    artifacts:variants.map(variant=>({variant,binary:'A'.repeat(64),asar:variant==='Electron'?'B'.repeat(64):null}))}];
  for (let round=1; round<=3; round++) {
    for (let i=0; i<variants.length; i++) {
      const variant=variants[(i+round-1)%variants.length];
      lines.push({kind:'start',variant,round});
      let atMs=0;
      for (const phase of ['launch','settle','visible','hide','grace','tray','reopen','resettle','again','exit','drain']) {
        const count=phase==='drain'?2:['visible','tray','again'].includes(phase)?14:1;
        for(let j=0;j<count;j++) {
          const alive=phase!=='drain';
          const browser=alive && phase!=='tray' && variant!=='Native';
          const edge=browser && variant==='Tauri';
          const point={owner:alive,processes:alive?(browser?4:1):0,ambiguous:0,missingRows:0,unreadableWeb:0,
            web:edge?3:0,webHosts:edge?1:0,profileMatches:edge?1:0,renderers:browser?1:0,
            privateWs:alive?round*1048576:0,privateBytes:alive?round*2097152:0,
            threads:alive?30:0,handles:alive?125:0,cpuPct:alive?round/2:null};
          lines.push({kind:'tick',phase,atMs,readMs:10,failure:null,point});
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
