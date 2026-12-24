import assert from 'node:assert/strict';
import { test } from 'node:test';
import { age, heading, imageResult, time, trend } from '../../client/web/status';
import type { Sample, Snapshot } from '../../client/shared/model';

function reading(at:number,cpu:number|null): Sample {
  return {at,cpu,used:cpu,total:100,battery:null,ac:null};
}

test('chart keeps a fixed axis and breaks at skipped, missing or stale samples', () => {
  const points = [reading(0,1),reading(100000,0),reading(105000,17),reading(115000,29),
    reading(120000,null),reading(125000,45),reading(130000,89),reading(300000,null)];
  const plot = trend(points,'cpu');
  assert.equal(plot.endpoint,undefined);
  assert.equal(plot.path.split('M').length-1,3);
  assert.equal(plot.area.split('Z').length-1,3);
  assert.equal(plot.path.split('L').length-1,2);
  assert.equal(plot.summary,'近 5 分钟内 5 个读数，最低 0%，最高 89%');
  assert.equal(trend(points,'used').path,plot.path);
  assert.deepEqual(trend([reading(5,0)],'cpu').endpoint,[200,33]);
  assert.equal(trend([reading(5,null)],'cpu').path,'');
  assert.equal(trend([],'cpu').summary,'没有读数');
  assert.equal(trend([{...reading(2,2),total:0}],'used').endpoint,undefined);
});

test('a local pause never makes a privacy claim about a previous instance', () => {
  const s = {stage:'local', prefs:{interval:10}, receipts:[],lastAck:null,now:0} as unknown as Snapshot;
  for (const previous of ['running','configured','unknown'] as const) {
    const next = heading({...s,previous},0);
    assert.equal(next.title,'本版本未分享');
    assert.match(next.line,/旧版/);
    assert.equal(heading({...s,previous,stage:'paused'},0).title,'已暂停');
    assert.equal(heading({...s,previous,stage:'confirmed'},0).title,'正在分享');
  }
  assert.equal(heading({...s,previous:'clear'},0).title,'只在本机');
});

test('the service may have received the last upload even when the binding changed', () => {
  const s = {stage:'denied', previous:'clear', receipts:[{outcome:'unknown'}], now:1} as Snapshot;
  const denied = heading(s,1);
  assert.equal(denied.title,'设备验证异常');
  assert.equal(denied.signal,'内容可能已送达');
  assert.equal(denied.live,false);
  assert.equal(denied.uncertain,true);
  assert.equal(heading({...s,stage:'paused'},1).signal,'上次发送结果未知');
  assert.equal(heading({...s,stage:'waiting'},1).signal,'本次结果未知');
});

test('receipt is distinct from permission, routine preflight and current sample freshness', () => {
  const test = {stage:'confirmed', prefs:{interval:10}, receipts:[],lastAck:10000,now:12100} as unknown as Snapshot;
  assert.equal(heading(test,12100).title,'正在分享');
  assert.equal(heading({...test,stage:'sending'},12100).title,'正在分享');
  assert.equal(heading({...test,stage:'sending',lastAck:null},12100).title,'等待确认');
  assert.equal(heading(test,42000).expiredAck,true);
  const offline = heading({...test,stage:'waiting',issue:'offline',nextAt:80000},42000);
  assert.equal(offline.title,'连接中断');
  assert.ok(offline.ack.includes(time(10000)));
  assert.ok(offline.line.includes(time(80000)));
  for (const stage of ['limited','waiting'] as const) {
    const ending = heading({...test,stage,nextAt:80000,until:50000},42000);
    assert.ok(!ending.line.includes('再试'));
    assert.ok(ending.line.includes(time(50000)));
  }
  assert.equal(heading({...test,stage:'paused'},42000).live,false);
  assert.equal(imageResult({title:'off',screen:'mosaic'},'unknown'),'保护图结果未知');
  assert.equal(age(9,10,5000),true);
  assert.equal(age(10,10,5000),false);
  assert.equal(age(15002,1,15000),true);
});

test('a response to an earlier grant is historical, even at identical wall times', () => {
  const stored = {at:19000,acknowledgedAt:20000,screen:'mosaic',imageResult:'stored',outcome:'confirmed'};
  const s = {stage:'sending',prefs:{interval:300},previous:'clear',beforeReport:true,priorAck:true,
    receipts:[stored],lastAck:20000,now:20000} as unknown as Snapshot;
  for (const now of [20000,320000]) {
    const preparing=heading(s,now);
    assert.equal(preparing.title,'准备发送');
    assert.match(preparing.ack,/上轮确认/);
    assert.equal(preparing.signal,'');
    assert.equal(preparing.expiredAck,false);
    assert.equal(heading({...s,stage:'waiting'},now).signal,'本次未发状态');
    assert.equal(heading({...s,stage:'denied'},now).signal,'本次未发状态');
    const pending=heading({...s,beforeReport:false,receipts:[{...s.receipts[0]!,outcome:'pending',acknowledgedAt:null}]},now);
    assert.equal(pending.title,'等待确认');
    assert.equal(pending.signal,'本次待确认');
  }
  assert.equal(heading({...s,priorAck:false},20000).signal,'保护图已保存');
  assert.equal(heading({...s,priorAck:false,stage:'waiting'},20000).signal,'本次未发状态');
  const confirmed = {...s,stage:'confirmed' as const,priorAck:false,beforeReport:false};
  assert.equal(heading(confirmed,319999).title,'正在分享');
  assert.equal(heading(confirmed,320000).title,'确认已过期');
  assert.equal(imageResult({title:'shared',screen:'mosaic'},'failed'),'保护图处理异常');
  const stopped=heading({...confirmed,stage:'paused',receipts:[{...s.receipts[0]!,outcome:'rejected'}]},21000);
  assert.equal(stopped.signal,'上次发送被拒绝');
});
