// Synthetic renderer fixtures, loaded only by the lab and the offline walkthrough.
// No platform APIs, filesystem, external network or real authorization.
import { DEFAULTS, active, emptyScope, emptyUpdate, type Bridge, type Command, type Receipt, type Selection,
  type Snapshot, type Theme } from '../../client/shared/model';
import { subject } from '../../client/shared/trial';
import { parse } from '../../client/shared/validate';

declare global {
  interface Window {
    scene: { replace(state: Partial<Snapshot>): void; current(): Snapshot; commands: string[] };
  }
}
const params = new URLSearchParams(location.search);
const name = params.get('scene') ?? 'daily';
const theme = (params.get('theme') ?? 'light') as Theme;
const at = Date.UTC(2026,7,22,6,35,20);
const device = '书桌上的电脑';
let seq = 100;
function entry(n: number, changes: Partial<Receipt> = {}): Receipt {
  return { at: at - 8600 - n * 30000, acknowledgedAt: at - 8000 - n * 30000, id: seq - n,
    title: n % 6 === 2 ? 'excluded' : 'shared',screen:'off',outcome:'confirmed',imageResult:'none', ...changes };
}

const state: Snapshot = {
  protocol:1, revision:1, context:1, now:at, version:NEKO_VERSION, runtime:'electron', windows:true,
  device,prefs:{ ...DEFAULTS,interval:30,theme,reduced:params.has('still') },
  startup:false,legacy:'none',previous:'clear',priorFeatures:[],storageWarning:false,
  lockedCredential:false,paired:true,saved:true,canSave:true,connecting:false,
  endpoint:'https://status.example',stage:'confirmed',
  scope:{title:true,screen:false,excluded:['Notes.exe']},until:null,nextAt:at + 22000,lastAck:at-8000,issue:null,
  receipts:Array.from({length:12},(_,i) => entry(i)),
  samples:Array.from({length:60},(_,i) => {
    const cpu = 13 + 7*Math.cos(i*.37) + 5*Math.sin(i*1.97)+ 3*Math.cos(i*3.728) +
      (i === 17 ? 39 : i === 18 ? 15 : i === 37 ? 62 : i === 36 || i === 38 ? 22 : i === 52 ? 25 : 0);
    const used = 7.82 + Math.sin(i*.4)*.23 + Math.sin(i*1.87)*.08 + (i>15 ? 1.5 : 0) -
      (i>28 ? .8 : 0) + (i>46 ? .75 : 0);
    return { at:at-(59-i)*5000,cpu:i === 59 ? 26.5 : Math.max(1,Math.round(cpu*10)/10),
      total:16*2**30, used:Math.round((i === 59 ? 9.4 : used)*2**30), ac:true, battery:86 };
  }),
  update:emptyUpdate(),
};

function scenario(kind: string) {
  switch (kind) {
    case 'installer':
      scenario('first');
      state.packageRoute = 'setup';
      state.update = { ...emptyUpdate(), phase:'manual', version:'2.1.0',
        proof:{bytes:87_214_532,digest:'0123456789abcdef'.repeat(4)} };
      break;
    case 'startup-other':
    case 'startup-blocked':
      scenario('first');
      state.startupProblem = kind === 'startup-other' ? 'other' : 'unavailable';
      break;
    case 'storage-blocked':
      scenario('first');
      Object.assign(state,{storageBlocked:true,storageWarning:true});
      break;
    case 'monitor':
      scenario('ready');
      state.sessionMonitorUnavailable=true;
      break;
    case 'tray-unavailable':
      scenario('paused');
      state.trayUnavailable = true;
      break;
    case 'first': case 'legacy-other': case 'legacy': case 'empty': case 'old': case 'locked':
      Object.assign(state,{paired:false,saved:false,beforeReport:false,stage:'local',priorAck:false,scope:emptyScope(),receipts:[],lastAck:null,nextAt:null});
      if (kind === 'legacy' || kind === 'legacy-other') Object.assign(state,{legacy:'available',priorFeatures:['diagnostics','activity','stream','screen']});
      if (kind === 'old') state.previous = 'configured';
      if (kind === 'locked') Object.assign(state,{lockedCredential:true,storageWarning:true,saved:true});
      if (kind === 'empty') state.samples = [];
      break;
    case 'ready': Object.assign(state,{stage:'ready',scope:emptyScope(),receipts:[],lastAck:null,nextAt:null}); break;
    case 'time': state.until = at + 24 * 60000; break;
    case 'protected':
      state.scope.screen = true;
      state.receipts[0] = entry(0,{screen:'mosaic',imageResult:'stored'});
      break;
    case 'expired': case 'denied': case 'paused':
      Object.assign(state,{ stage:kind, nextAt:null, issue:kind === 'denied' ? 'denied' : null }); break;
    case 'binding-change':
      scenario('offline');
      Object.assign(state,{stage:'denied',nextAt:null,issue:'denied'}); break;
    case 'offline': case 'limited':
      Object.assign(state,{stage:kind === 'limited' ? 'limited':'waiting',issue:kind === 'limited' ? 'limited':'offline',
        nextAt:at+30000,lastAck:at-192000,scope:{ ...state.scope,screen:true }});
      state.receipts = [
        entry(0,{outcome:'unknown',screen:'mosaic',imageResult:'unknown',acknowledgedAt:null}),
        entry(6,{at:at-193000,acknowledgedAt:at-192000}),
        ...Array.from({length:10},(_,i) => entry(i+7)),
      ]; break;
    case 'overnight':
      scenario('offline');
      state.lastAck = at - 86400000;
      state.receipts = [state.receipts[0]!, entry(1, {at:state.lastAck-1000,acknowledgedAt:state.lastAck})];
      break;
    case 'stale': state.samples.forEach(row => row.at -= 60000); state.lastAck = at-119000; break;
    case 'unavailable':
      for (const x of state.samples.slice(-12)) Object.assign(x,{cpu:null,ac:null,battery:null});
      for (const x of state.samples.slice(21,29)) Object.assign(x,{used:null,total:null});
      break;
    case 'long':
      state.device = '设计实验室 · 翻译与项目准备 ' + 'Ｍ移动工作站'.repeat(14);
      state.endpoint = 'https://' + ('documentation-reference-' + 'studio-'.repeat(5)+ '.').repeat(3) + 'example';
      state.scope.excluded.push('PRIVATE-'.repeat(13) + 'note.exe');
      break;
    case 'recheck':
      scenario('protected');
      Object.assign(state,{stage:'sending',scope:emptyScope(),beforeReport:true,priorAck:true,nextAt:null});
      break;
    case 'preflight':
      scenario('recheck');
      Object.assign(state,{stage:'waiting',issue:'offline',nextAt:at+5000});
      break;
    case 'slow':
      scenario('ready');
      state.prefs.interval = 300;
      break;
    case 'pending': Object.assign(state,{stage:'sending',receipts:[entry(0,{outcome:'pending',acknowledgedAt:null})],lastAck:null}); break;
    case 'images':
      state.scope.screen = true;
      state.receipts[0] = entry(0,{screen:'mosaic',imageResult:'failed'});
      state.receipts[1] = entry(1,{screen:'mosaic',imageResult:'stored'});
      state.receipts[2] = entry(2,{outcome:'unknown',imageResult:'unknown',screen:'mosaic',acknowledgedAt:null});
      state.receipts[3] = entry(3,{title:'retry',screen:'retry'});
      state.receipts[4] = entry(4,{title:'locked',screen:'locked'});
      state.receipts[5] = entry(5,{title:'unavailable',screen:'unavailable'});
      state.receipts[6] = entry(6,{title:'excluded',screen:'excluded'});
      break;
  }
}
scenario(name);
const clone = () => structuredClone(state);
const commands: string[] = [];
const observers = new Set<(s:Snapshot) => void>();
let timer = 0;
let staged: {endpoint:string;remember:boolean;context:number} | undefined;
function publish(delta: Partial<Snapshot>) {
  Object.assign(state,delta);
  state.revision++;
  for (const listener of observers) listener(clone());
}
window.scene = { replace:publish,current:clone,commands };
function confirm(retry: boolean) {
  const context = state.context;
  publish({stage:'sending',beforeReport:true,issue:null,nextAt:null});
  const id = ++seq;
  timer = window.setTimeout(() => {
    if (state.context !== context || state.stage !== 'sending') return;
    const t = state.now + 900;
    const row = entry(0,{id,at:t-850,acknowledgedAt:t,
      title:!state.scope.title ? 'off' : retry ? 'retry' : 'shared',
      screen:!state.scope.screen ? 'off' : retry ? 'retry' : 'mosaic',
      imageResult:state.scope.screen && !retry ? 'stored' : 'none'});
    publish({stage:'confirmed',lastAck:t,priorAck:false,beforeReport:false,nextAt:t+30000,now:t,receipts:[row,...state.receipts].slice(0,12)});
  },900);
}
const fixture: Bridge = {
  async request(input) {
    const c: Command = parse(input);
    commands.push(c.kind);
    if ('context' in c && c.context !== state.context) return {state:clone(),issue:'stale'};
    switch (c.kind) {
      case 'preview': {
        const app = subject(c.scope, c.example);
        const block = !app ? 'unavailable' :
          c.scope.excluded.some(x => x.toLowerCase() === app.name.toLowerCase()) ? 'excluded' : null;
        const preview: Selection = {
          screen: c.scope.screen ? block ?? 'mosaic' : 'off', title:c.scope.title ? block ?? (app?.title ? 'shared' : 'unavailable') : 'off',
        };
        return {state:clone(),preview};
      }
      case 'pair':
        if (state.connecting || state.paired) return {state:clone(),issue:'busy'};
        publish({connecting:true});
        await new Promise(done => setTimeout(done,650));
        if (!state.connecting || c.context !== state.context) return { state:clone(),issue:'cancelled' };
        staged = {endpoint:c.endpoint,remember:c.remember,context:c.context};
        break;
      case 'acceptPair':
        if (!staged || !state.connecting || staged.context !== state.context) return {state:clone(),issue:'busy'};
        publish({paired:true,connecting:false,stage:'ready',endpoint:staged.endpoint,context:state.context+1,saved:staged.remember});
        staged = undefined;
        break;
      case 'cancelPair':
        staged = undefined;
        if (!state.paired) publish({connecting:false,context:state.context+1});
        break;
      case 'start':
        if (active(state.stage) || !state.paired) return {state:clone(),issue:'busy'};
        if (state.ruleSaveFailed && (c.scope.title || c.scope.screen) && !c.reviewedRules) return {state:clone(),issue:'stale'};
        if (c.reviewedRules || JSON.stringify(c.scope.excluded)!==JSON.stringify(state.scope.excluded)) delete state.ruleSaveFailed;
        publish({scope:c.scope,stage:'queued',priorAck:state.lastAck!=null,beforeReport:true,context:state.context+1,until:c.minutes ? state.now+c.minutes*60000 : null});
        confirm(false); break;
      case 'retry': confirm(true); break;
      case 'pause': publish({stage:'paused',until:null,nextAt:null,issue:null,context:state.context+1}); break;
      case 'withdraw':
        if (c.item === 'all') publish({scope:{...state.scope,title:false,screen:false},stage:'paused',until:null,nextAt:null,context:state.context+1});
        else publish({scope:{...state.scope,[c.item]:false},context:state.context+1});
        break;
      case 'rules':
        delete state.ruleSaveFailed;
        publish({scope:{ ...state.scope,excluded:c.excluded},context:state.context+1}); break;
      case 'forget': scenario('first'); publish({lockedCredential:false,storageWarning:false,context:state.context+1}); break;
      case 'settings': publish({prefs:c.prefs,context:state.context+1}); break;
      case 'cancel':
        clearTimeout(timer); publish({connecting:false,update:emptyUpdate()}); break;
      case 'checkUpdate':
        publish({update:{...emptyUpdate(),phase:'checking'}});
        timer = window.setTimeout(() => publish({update:{...emptyUpdate(),phase:'manual'}}),850); break;
      case 'startup': publish({startup:c.enabled}); break;
      case 'reviewMigration': return {state:clone(),migration:{
        source:name === 'legacy-other' ? 'otherBackup' : 'primary',theme:'dark',interval:30,
        priorFeatures:state.priorFeatures,added:['Notes.exe','私人日记.exe'],reviewId:'120ab000-0000-4444-8a00-000000000000',
      }};
      case 'migrate': publish({legacy:c.apply ? 'imported' : 'dismissed',context:state.context+1,priorFeatures:[],
        ...(c.apply ? {prefs:{...state.prefs,theme:'dark' as const,interval:30 as const},
          scope:{...state.scope,excluded:[...state.scope.excluded,'Notes.exe','私人日记.exe']}} : {})}); break;
      case 'recheck': publish({previous:'clear'}); break;
      case 'hide': case 'exit': window.dispatchEvent(new CustomEvent('demo-action',{detail:c.kind})); break;
    }
    return {state:clone()};
  },
  subscribe(listener) { observers.add(listener); return () => observers.delete(listener); },
};
window.neko = fixture;
if (name === 'installer') {
  window.nekoView = {
    resume:async () => undefined, remember() {}, interactive() {}, visibility:notify => {
      const relay = (event: Event) => notify((event as CustomEvent<boolean>).detail);
      window.addEventListener('fixture-visibility',relay);
      return () => window.removeEventListener('fixture-visibility',relay);
    },
    openReleases:async () => { commands.push('open-releases'); return true; },
    checkPackage:async () => { commands.push('compare-local'); return 'match'; },
    cancelPackage:() => { commands.push('cancel-local'); },
  };
}
