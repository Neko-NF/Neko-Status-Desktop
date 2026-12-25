import assert from 'node:assert/strict';
import { test } from 'node:test';
import { age, heading, imageResult, readings, time, trend } from '../../client/web/status';
import type { Receipt, Sample, Snapshot } from '../../client/shared/model';

function reading(at:number,cpu:number|null): Sample {
  return {at,cpu,used:cpu,total:100,battery:null,ac:null};
}

test('chart keeps a fixed axis and breaks at skipped, missing or stale samples', () => {
  const points = [reading(0,1),reading(100000,0),reading(105000,17),reading(115000,29),
    reading(120000,null),reading(125000,45),reading(130000,89),reading(300000,null)];
  const data = readings(points,300000);
  const plot = trend(data,'cpu');
  assert.equal(plot.endpoint,undefined);
  assert.equal(plot.path.split('M').length-1,3);
  assert.equal(plot.area.split('Z').length-1,3);
  assert.equal(plot.path.split('L').length-1,2);
  assert.equal(plot.summary,'本次暂无读数，近 5 分钟内 5 个读数，最低 0%，最高 89%');
  assert.equal(trend(data,'used').path,plot.path);
  assert.deepEqual(trend(readings([reading(5,0)],5),'cpu').endpoint,[200,33]);
  assert.equal(trend(readings([reading(5,null)],5),'cpu').path,'');
  assert.equal(trend(readings([],5),'cpu').summary,'没有读数');
  assert.equal(trend(readings([{...reading(2,2),total:0}],2),'used').endpoint,undefined);
});

test('the chart uses the current clock and retires stale and future readings with their dots', () => {
  const t = 900_000, points = Array.from({length:60}, (_,i) => reading(t - (59-i)*5000,i+1));
  const full = readings(points,t);
  assert.equal(full.state,'近 5 分钟');
  assert.match(trend(full,'cpu').summary,/60 个读数/);
  assert.ok(readings(points,t+1,t-1).stale); // A local redraw cannot rescue a future sample.
  const late = readings(points,t+15_000);
  assert.equal(late.points.length,57); // Left boundary is exclusive.
  assert.deepEqual(trend(late,'cpu').endpoint,[190,15]);
  for (const now of [t-1,t+15_001,t+86_400_000]) {
    const expired = readings(points,now);
    assert.equal(expired.state,'读数过期');
    for (const key of ['cpu','used'] as const) {
      const chart = trend(expired,key);
      assert.equal(chart.path + chart.area,'');
      assert.equal(chart.endpoint,undefined);
      assert.match(chart.summary,/过期/);
      assert.doesNotMatch(chart.summary,/近 5 分钟/);
    }
  }
  const wake = t+86_400_000;
  const fresh = readings([...points.slice(1),{...reading(wake,37),cpu:null}],wake);
  assert.equal(fresh.state,'首次采样');
  assert.equal(trend(fresh,'cpu').summary,'没有读数');
  assert.match(trend(fresh,'used').summary,/1 个读数/);
});

test('a clock rewind starts a new segment even as the wall clock catches up', () => {
  const points = [reading(0,90),reading(5000,95),reading(10000,99),{...reading(5000,31),cpu:null}];
  const back = readings(points,5000);
  assert.equal(back.points.length,1);
  assert.equal(trend(back,'cpu').endpoint,undefined);
  assert.deepEqual(trend(back,'used').endpoint,[200,23.7]);
  const resumed = readings([...points,reading(10000,35)],10000);
  assert.equal(resumed.state,'记录中');
  assert.equal(trend(resumed,'cpu').summary,'近 5 分钟内 1 个读数，最低 35%，最高 35%');
  assert.equal(trend(resumed,'used').summary,'近 5 分钟内 2 个读数，最低 31%，最高 35%');
  const duplicate = readings([reading(0,82),reading(0,null)],0);
  assert.equal(trend(duplicate,'cpu').path,'');
  assert.equal(trend(duplicate,'cpu').endpoint,undefined);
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
  const now = new Date(2026, 11, 31, 23, 59, 55).getTime();
  const delayed = { ...test, stage:'limited' as const, nextAt: now + 86_400_000 };
  assert.equal(heading(delayed,now).line,'明天 23:59:55 再试');
  assert.equal(heading(delayed,now + 10000).line,'23:59:55 再试');
  assert.equal(heading({...delayed,until:now + 10000},now).line,'明天 00:00:05 到时停止');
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

test('confirmed title classifications appear without overstating permission or hiding delivery failures', () => {
  const s = {stage:'confirmed',previous:'clear',prefs:{interval:30},now:1000,lastAck:1000} as Snapshot;
  const view = (changes:Partial<Receipt>) => {
    const row:Receipt = {id:1, at:950, acknowledgedAt:1000, outcome:'confirmed', title:'shared', screen:'off',
      imageResult:'none', ...changes};
    return heading({...s,receipts:[row]},s.now);
  };
  assert.equal(view({}).signal,'已发送应用和标题');
  assert.equal(view({title:'off'}).signal,'');
  assert.equal(view({title:'excluded'}).signal,'标题已排除');
  assert.equal(view({title:'unavailable'}).signal,'标题保护性跳过');
  assert.equal(view({title:'locked'}).signal,'标题锁定跳过');
  assert.equal(view({title:'retry'}).signal,'标题重连跳过');
  assert.equal(view({outcome:'unknown'}).signal,'本次结果未知');
  assert.equal(view({outcome:'rejected'}).signal,'本次被拒绝');
  assert.equal(view({screen:'mosaic',imageResult:'failed'}).signal,'保护图处理异常');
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
