// Optional Linux diagnostic. Only synthetic tray entries, no application,
// renderer, profile, service or captured heap. Run with Node, never Electron.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Share the existing SNI observer and authenticated Xvfb harness. The panel
// checks the executable and the nested PID namespace before allowing clicks.
const panel = String.raw`
import sys, os, json, tempfile, subprocess as sp
from pathlib import Path
sys.path.insert(0, '/lab/sni')
from watcher import session, Watcher, require
from run import exchange
with tempfile.TemporaryDirectory(dir='/tmp', prefix='neko-sni-') as folder, \
     session(Path(folder)) as (address, conn, daemon), \
     Watcher(conn, Path('/app/electron')).serve() as watcher:
    command = ['unshare', '--user', '--map-current-user', '--keep-caps', '--net', '--ipc',
               '--uts', '--pid', '--fork', '--mount-proc', '--kill-child=SIGTERM', '--',
               'sh', '-ec', 'hostname neko-bench; exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- "$@"',
               'fixture', sys.executable, '-IB', '-c', *sys.argv[1:]]
    with sp.Popen(command, env={**os.environ, 'NEKO_LAB_SESSION':address},
                  stdin=sp.PIPE, stdout=sp.PIPE, bufsize=0) as child:
        report = exchange(child, watcher, 75)
        require(child.wait(timeout=8) == 0 and watcher.item and not watcher.error, 'tray check failed')
        print(json.dumps(report))
`;
const desktop = String.raw`
import sys, os, tempfile, subprocess as sp
from pathlib import Path
sys.path[:0] = ['/lab/linux', '/lab/sni']
from scenario import clean_desktop, private_address
address = private_address()
with tempfile.TemporaryDirectory(dir='/tmp') as tmp, clean_desktop(Path(tmp)):
    sp.run(['/app/electron', '/lab/probe.mjs', sys.argv[1]], check=True, timeout=65,
           env={**os.environ, 'DBUS_SESSION_BUS_ADDRESS':address}, stderr=sp.DEVNULL)
`;

const require = createRequire(import.meta.url);
function trial(mode) {
  const lab = fileURLToPath(new URL('../../scripts/performance/', import.meta.url));
  const xvfb = process.env.PATH.split(':').map(dir => join(dir,'Xvfb')).find(existsSync);
  assert.ok(xvfb, 'Xvfb required');
  const result = spawnSync('bwrap', [
    '--die-with-parent', '--unshare-all', '--new-session', '--hostname', 'neko-panel',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc/fonts', '/etc/fonts', '--file', '0', '/etc/passwd',
    ...['bin','sbin','lib','lib64'].filter(name => existsSync('/usr/' + name))
      .flatMap(name => ['--symlink', 'usr/' + name, '/' + name]),
    '--ro-bind', xvfb, '/tools/Xvfb', '--ro-bind', dirname(require('electron')), '/app',
    '--ro-bind', join(lab,'sni'), '/lab/sni', '--ro-bind', join(lab,'linux'), '/lab/linux',
    '--ro-bind', fileURLToPath(import.meta.url), '/lab/probe.mjs',
    '--ro-bind', fileURLToPath(new URL('../../client/assets/tray.json', import.meta.url)), '/lab/tray.json',
    '--chdir', '/tmp', '--', '/usr/bin/python3', '-IB', '-c', panel, desktop, mode,
  ], {
    env: { HOME:'/tmp', PATH:'/tools:/usr/bin:/usr/sbin', LANG:'C.UTF-8', DBUS_SYSTEM_BUS_ADDRESS:'unix:path=/run/absent' },
    input:'fixture:x:' + process.getuid() + ':' + process.getgid() + '::/tmp:/bin/false\n',
    timeout:90000, encoding:'utf8',
  });
  const error = result.error?.code ?? result.signal ?? result.status;
  assert.equal(result.status, 0, 'Isolated tray trial failed (' + error + '). Check the Linux lab prerequisites.');
  return JSON.parse(result.stdout);
}

async function measure() {
  assert.equal(fileURLToPath(import.meta.url), '/lab/probe.mjs');
  assert.equal(process.env.DISPLAY, ':88');
  assert.match(process.env.DBUS_SESSION_BUS_ADDRESS, /^unix:path=\/tmp\/neko-sni-\w+\/panel\.socket$/);
  const { app, nativeImage, Menu, MenuItem, Tray } = require('electron');
  const { queryObjects } = require('node:v8');
  const mode = process.argv.at(-1);
  const reader = createInterface({input:process.stdin})[Symbol.asyncIterator]();
  async function request(operation) {
    writeSync(1, operation + '\n');
    return JSON.parse((await reader.next()).value);
  }
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-component-update');
  await app.whenReady();
  const image = nativeImage.createEmpty();
  for (const [size, png] of Object.entries(JSON.parse(readFileSync('/lab/tray.json','utf8')).awake)) {
    image.addRepresentation({scaleFactor:Number(size)/16, buffer:Buffer.from(png,'base64')});
  }
  const tray = new Tray(image);
  const cache = new Map(), samples = [];
  let builds = 0, pauses = 0, changes = 0;
  function reflect(line) {
    let menu = cache.get(line);
    if (!menu) {
      menu = Menu.buildFromTemplate([
        { label:line, enabled:false }, { label:'打开 Neko', click:() => {} },
        { label:'暂停分享', click:() => { pauses++; } }, { type:'separator' },
        { label:'退出 Neko', click:() => {} },
      ]);
      builds++;
      if (mode === 'reuse') cache.set(line,menu);
    }
    tray.setToolTip('Neko · ' + line);
    tray.setContextMenu(menu);
    changes++;
  }
  const confirmed = '分享中 · 仅设备状态';
  reflect(confirmed);
  for (let batch = 0; batch <= 3; batch++) {
    if (batch) {
      for (let i = 0; i < 360; i++) {
        reflect('正在确认 · 仅设备状态');
        await wait(2);
        reflect(confirmed);
        await wait(2);
      }
    }
    const until = Date.now() + 4000;
    while (!await request('registered') || await request('state') !== 'sharing') {
      assert.ok(Date.now() < until, 'Tray registration or status missing');
      await wait(40);
    }
    await request('pause');
    while (pauses < batch + 1) {
      assert.ok(Date.now() < until, 'Tray callback missing');
      await wait(20);
    }
    assert.equal(pauses, batch + 1);
    // queryObjects performs full garbage collection and returns only a count.
    const items = queryObjects(MenuItem);
    samples.push({cycles:batch*360, builds, changes, pauses, items, heapKiB:Math.round(process.memoryUsage().heapUsed/1024)});
  }
  tray.destroy();
  writeSync(1, JSON.stringify({mode,electron:process.versions.electron,samples}) + '\n');
  app.quit();
}

if (process.versions.electron) {
  // Electron emits ready after evaluating the main ES module.
  void measure().catch(() => require('electron').app.exit(1));
} else {
  assert.ok(process.platform === 'linux' && process.getuid() !== 0, 'Use a non-root Linux lab account');
  for (const mode of ['rebuild','reuse']) console.log(JSON.stringify(trial(mode)));
}
