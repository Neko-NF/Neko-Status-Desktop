// Record only a fresh, network-disabled test page. Chromium supplies the
// rendered PNG frames and their timestamps. No desktop or audio capture.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as hold } from 'node:timers/promises';
import { app, launch, out, proof, ready } from './browser.mjs';

const run = (bin,args) => {
  const result=spawnSync(bin,args,{encoding:'utf8'});
  if (result.error) throw result.error;
  if (result.status!==0) throw new Error(result.stderr.slice(-800));
  return result.stdout;
};
const ffmpeg = process.env.FFMPEG || 'ffmpeg', ffprobe = process.env.FFPROBE || 'ffprobe';
for (const bin of [ffmpeg,ffprobe]) run(bin,['-version']);
const target = join(out,'Neko-Walkthrough.mp4');
const frames = await mkdtemp(join(out,'capture-'));
const {browser,open,verify} = await launch();
const manifest = [], writes = [], keyframes = [];
let end, version;
try {
  const page = await open(1280,840,'light',{reducedMotion:'no-preference'});
  version = browser.version();
  const view = app(page);
  // Browser screenshots do not include the OS cursor. Show the same click
  // target in the parent document and never modify individual video frames.
  await page.evaluate(()=>{
    const cursor = document.createElement('div');
    cursor.id = 'recorded-pointer';
    Object.assign(cursor.style,{position:'fixed',pointerEvents:'none',left:'-24px',top:'-24px',
      width:'56px',height:'56px',zIndex:'100',transform:'translate(1120px, 740px)'});
    cursor.innerHTML = '<svg viewBox="0 0 56 56" width="56" height="56" aria-hidden="true">' +
      '<circle cx="24" cy="24" r="21" fill="#5597ff" stroke="#2558ae" stroke-width="1.7" opacity="0"/>' +
      '<path d="M24 24L24 43L29 38L33 47L37 45L33 36L40 36Z" fill="#1b2943" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    document.body.append(cursor);
  });
  const session = await page.context().newCDPSession(page);
  session.on('Page.screencastFrame',event=>{
    const name = String(manifest.length).padStart(6,'0')+'.png';
    manifest.push({name,at:event.metadata.timestamp ?? Date.now()/1000});
    writes.push(writeFile(join(frames,name),Buffer.from(event.data,'base64')));
    writes.push(session.send('Page.screencastFrameAck',{sessionId:event.sessionId}));
  });
  await session.send('Page.startScreencast',{format:'png',everyNthFrame:1,maxWidth:1280,maxHeight:840});
  async function click(locator, travel=345) {
    await locator.waitFor();
    const box = await locator.boundingBox();
    assert.ok(box && box.width>0 && box.height>0);
    const x = Math.round(box.x + box.width*(box.width>135 ? .74:.5));
    const y = Math.round(box.y + box.height*.5);
    assert.ok(x>0 && x<1280 && y>0 && y<840);
    await page.evaluate(({x,y,travel})=>{
      const cursor = document.getElementById('recorded-pointer');
      const transform = cursor.style.transform;
      cursor.style.transform = 'translate('+x+'px,'+y+'px)';
      cursor.animate([{transform},{transform:cursor.style.transform}],{duration:travel,easing:'cubic-bezier(.4,0,.2,1)'});
    },{x,y,travel});
    await hold(travel);
    await page.mouse.move(x,y);
    await hold(50);
    await page.evaluate(()=>{
      const pulse = document.querySelector('#recorded-pointer circle');
      pulse.style.transformOrigin='24px 24px';
      pulse.animate([{opacity:.55,transform:'scale(.23)'},{opacity:0,transform:'scale(1.05)'}],
        {duration:370,easing:'ease-out'});
    });
    await page.mouse.click(x,y);
  }
  const inner = selector => click(view.locator(selector));
  const outer = id => click(page.locator('#'+id));
  const chapter = async name => { await outer('scene-'+name); await ready(page); };
  const stage = name => view.locator('#scene[data-stage="'+name+'"]').waitFor();
  const mark = label => {
    assert.ok(manifest.length);
    keyframes.push({label,at:Date.now()/1000});
  };

  await hold(1650); mark('first');
  await inner('#primary-action'); await hold(1300); mark('pair');
  await inner('#connect'); await view.locator('#basic').waitFor({state:'attached'}); await hold(850);
  await inner('label[for=basic]'); await hold(750); mark('scope');
  await inner('#start'); await stage('confirmed'); await hold(1450); mark('confirmed');
  await chapter('daily'); await hold(1150);
  await inner('#last'); await hold(1350); mark('journal');
  await chapter('protected'); await hold(1250);
  await inner('#secondary'); await hold(950);
  await inner('#simulate'); await hold(1500); mark('mosaic');
  await inner('#example-source [data-window=notes]');
  await view.locator('[data-value=notes][aria-pressed=true]').waitFor();
  await hold(1750); mark('exclude');
  await inner('#finish-trial'); await hold(550);
  await inner('#revoke-screen'); await hold(1300); mark('revoke');
  await inner('#withdraw'); await stage('paused'); await hold(1250);
  await outer('theme'); await hold(450);
  await chapter('offline'); await hold(1600); mark('offline');
  await inner('#retry'); await stage('confirmed'); await hold(1300);
  await inner('#last'); await hold(1800); mark('retry');
  await chapter('time'); await hold(1000);
  await inner('#hide'); await hold(1200); mark('tray');
  await outer('stop'); await page.locator('#stop').waitFor({state:'hidden'}); await hold(1050);
  await outer('open'); await stage('paused'); await hold(2050); mark('paused');
  await session.send('Page.stopScreencast');
  end = Date.now()/1000;
  await Promise.all(writes);
  await session.detach();
  verify();
} finally { await browser.close(); }

// PNGs can finish compression out of presentation order. Sort by the
// capture timestamp. Round only absolute timestamps to milliseconds to
// avoid accumulating a rounding error across a thousand short frames.
manifest.sort((a,b)=>a.at-b.at);
const duration=end-manifest[0].at;
const ticks = at => Math.round((at - manifest[0].at) * 1000);
const timeline = ['ffconcat version 1.0'];
for (const [i,frame] of manifest.entries()) {
  const seconds = (ticks(manifest[i+1]?.at ?? end) - ticks(frame.at))/1000;
  if (seconds <= 0) continue;
  timeline.push("file '"+frame.name+"'",'option framerate 1000','duration '+seconds.toFixed(3));
}
timeline.push("file '"+manifest.at(-1).name+"'",'option framerate 1000');
const list = join(frames,'timeline.ffconcat');
await writeFile(list,timeline.join('\n')+'\n');
console.log('Captured',manifest.length,'frames in',(end-manifest[0].at).toFixed(2),'seconds.');
for (const key of keyframes) {
  const frame=manifest.findLast(item=>item.at<=key.at);
  key.seconds=+(key.at-manifest[0].at).toFixed(2);
  delete key.at;
  await copyFile(join(frames,frame.name),join(proof,'film-'+key.label+'.png'));
}
// Some muxers infer an additional last frame spanning the full final
// hold. Cap output at the actual presentation end instead.
const candidate = join(frames,'recording.mp4');
run(ffmpeg,['-hide_banner','-loglevel','error','-y','-f','concat','-safe','0','-i',list,
  '-an','-map_metadata','-1','-vf','fps=30,format=yuv420p','-c:v','libx264','-preset','fast','-crf','15',
  '-threads','2','-frames:v',String(Math.round(duration*30)),'-movflags','+faststart',candidate]);
const info = JSON.parse(run(ffprobe,['-v','error','-show_entries',
  'stream=codec_type,codec_name,width,height,avg_frame_rate,nb_frames:format=duration,size','-of','json',candidate]));
assert.equal(info.streams.length,1);
assert.equal(info.streams[0].codec_type,'video');
assert.equal(info.streams[0].codec_name,'h264');
assert.equal(info.streams[0].width,1280);
assert.equal(info.streams[0].height,840);
assert.ok(+info.format.duration>=20 && +info.format.duration<=50);
assert.ok(Math.abs(+info.format.duration-duration)<.04);
await rename(candidate,target);
await writeFile(join(proof,'film.json'),JSON.stringify({chromium:version,...info,keyframes},null,2)+'\n');
console.log(info);
await rm(frames,{recursive:true,force:true});
