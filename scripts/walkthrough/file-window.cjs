// A disposable file: origin smoke runner. There is no privileged bridge.
const { app, BrowserWindow, session } = require('electron');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const profile = process.env.NEKO_WALKTHROUGH_TEST_HOME;
if (!profile) throw new Error('Run node scripts/walkthrough/file-test.mjs');
app.setPath('userData',profile);
app.setPath('sessionData',profile);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.whenReady().then(async () => {
  const file = resolve(__dirname, '../../dist/walkthrough/Neko-Walkthrough.html');
  const origin = pathToFileURL(file).href;
  const context = session.fromPartition('walkthrough-once',{cache:false});
  globalThis.rejected = 0;
  context.webRequest.onBeforeRequest((request,reply)=>{
    const cancel = request.url !== origin && !request.url.startsWith('data:image/svg+xml');
    if (cancel) globalThis.rejected++;
    reply({cancel});
  });
  context.setPermissionRequestHandler((_w,_permission,callback)=>callback(false));
  context.setPermissionCheckHandler(()=>false);
  const window = new BrowserWindow({
    width:1152,height:780,show:false,
    webPreferences:{session:context,sandbox:true,contextIsolation:true,nodeIntegration:false},
  });
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.webContents.on('will-navigate',e=>e.preventDefault());
  await window.loadFile(file);
});
