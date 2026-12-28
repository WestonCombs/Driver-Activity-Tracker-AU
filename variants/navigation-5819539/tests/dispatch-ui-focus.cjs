// Run with Node 24 and an installed Edge executable: node tests/dispatch-ui-focus.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = path.resolve(__dirname,'..');
const edge = process.env.DISPATCH_TEST_EDGE || path.join(process.env['ProgramFiles(x86)'] || process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
const mock = String.raw`
const now = () => new Date().toISOString();
const params = new URL(location.href).searchParams;
const scenario = sessionStorage.getItem('fixture-reload');
const role = scenario === 'downgrade' ? 'supervisor' : params.get('role');
const authSession = role && role !== 'anonymous' && scenario !== 'expired'
  ? {access_token: 'fixture.' + btoa(JSON.stringify({session_id: role + (scenario === 'new-session' ? '-new' : '-session')})) + '.fixture'}
  : null;
if (scenario === 'blocked') {
  const getItem = Storage.prototype.getItem;
  const setItem = Storage.prototype.setItem;
  Storage.prototype.getItem = function(key) {
    if (key.startsWith('dispatch.navigation.')) throw new Error('Storage blocked');
    return getItem.call(this, key);
  };
  Storage.prototype.setItem = function(key, value) {
    if (key.startsWith('dispatch.navigation.')) throw new Error('Storage blocked');
    return setItem.call(this, key, value);
  };
}
const id = role + '-synthetic';
const options = [
  {id:2, category:'location', label:'Synthetic Building A', isBuildingPost:true, building_number:2, buildings:[]},
  {id:3, category:'location', label:'Synthetic Building B', isBuildingPost:true, building_number:3, buildings:[]},
  {id:4, category:'service', label:'Synthetic escort', buildings:[]},
  {id:5, category:'service', label:'Synthetic check-in', buildings:[]}
];
const fixture = window.fixture = {
  account: {id:scenario === 'new-account' ? 'other-synthetic' : id, role, roles:[role], session_id:role+'-session', first_name:'Synthetic', last_name:'Staff',
    name:'Synthetic Staff', selected_profile:role},
  presenceVisits: 0,
  patrolPost: role==='patrol' ? 2 : null,
  officerMutations: 0,
  adminMutations: [],
  supervisorMutations: [],
  blocks: [{id:11, ip:'192.0.2.11', reason:'Synthetic block', created_at:now()}],
  newJob(overrides={}) {
    return {id:1, title:'Synthetic request', status:'Pending', kind:'request', created_at:now(),
      dispatch_role:role==='post'||role==='admin'?'driver':role, creator:role==='post'?id:'synthetic-officer',
      creator_session:role==='post'?role+'-session':null, requester:'Synthetic Officer',
      location:'Synthetic Gate', building:'', notes:'Synthetic note', driver:null, patrol:null,
      origin_post_id:2, ...overrides};
  }
};
fixture.jobs=[fixture.newJob()];
fixture.audit = [];
if (scenario?.startsWith('records')) {
  const created = new Date();
  created.setDate(created.getDate() - 10);
  const timestamp = created.toISOString();
  if (scenario !== 'records-missing') {
    fixture.jobs.push(fixture.newJob({id:101, title:'Synthetic completed detail', status:'Complete',
      creator: scenario === 'records-denied' ? 'another-officer' : id,
      in_recent_requests:true, completed_at:timestamp, history_at:timestamp, created_at:timestamp}));
  }
  if (scenario !== 'records-missing') {
    fixture.jobs.push(...Array.from({length:34}, (_, index) => fixture.newJob({
      id:200 + index, title:'Synthetic activity ' + index,
      notes:'Synthetic saved activity detail', created_at:now()
    })));
    fixture.audit = Array.from({length:55}, (_, index) => ({
      id:index + 1, occurred_at:now(), action:'Synthetic audit ' + (index + 1)
    }));
  } else {
    options.splice(options.findIndex(option => option.id === 3), 1);
  }
}
Object.defineProperty(window,'Notification',{value:{permission:'denied'}});
Object.defineProperty(navigator,'serviceWorker',{value:{getRegistration:async()=>undefined}});
const result = data => Promise.resolve({data,error:null});
class Query {
  constructor(table) {this.table=table;this.filters=[];this.sort=[];}
  select() {return this;}
  order(key, {ascending = true} = {}) {this.sort.push([key, ascending]);return this;}
  range(start, end) {this.bounds=[start,end+1];return this;}
  limit(count) {this.bounds=[0,count];return this;}
  is(key,value) {this.filters.push(row=>(row[key]??null)===value);return this;}
  not(key) {this.filters.push(row=>row[key]!=null);return this;}
  lt(key,value) {this.filters.push(row=>row[key]<value);return this;}
  gte(key,value) {this.filters.push(row=>row[key]>=value);return this;}
  delete() {this.removing=true;return this;}
  single() {return this.then(({data,error})=>({data:data[0],error}));}
  maybeSingle() {return this.then(({data,error})=>({data:data[0]??null,error}));}
  or(list) {
    const matches = (row, condition) => {
      if (condition.startsWith('and(')) return condition.slice(4,-1).split(',').every(part => matches(row, part));
      const [key, op, ...parts] = condition.split('.');
      const value = parts.join('.');
      if (op === 'eq') return String(row[key]) === value;
      if (op === 'gt') return row[key] != null && (typeof row[key] === 'number' ? row[key] > Number(value) : row[key] > value);
      if (op === 'is') return row[key] == null;
      return op === 'not' && row[key] != null;
    };
    this.filters.push(row=>list.split(/,(?![^()]*\))/).some(condition=>matches(row,condition)));
    return this;
  }
  eq(key,value) {
    this.filters.push(row=>key==='patrol_queue_job' ? row.origin_post_id===fixture.patrolPost : row[key]===value);
    return this;
  }
  neq(key,value) {
    this.filters.push(row=>row[key]!==value);
    if (key==='status' && value==='Complete') this.openJobs=true;
    return this;
  }
  then(resolve,reject) {
    if (this.table==='job_options' && fixture.deferOptions) return fixture.deferOptions.then(()=>result(options)).then(resolve,reject);
    const rows={job_options:options,jobs:fixture.jobs,tracker_audit:fixture.audit,tracker_blocks:fixture.blocks}[this.table];
    const data=rows.filter(row=>this.filters.every(f=>f(row)));
    if(this.removing && this.table==='job_options'){
      for(const option of data){
        fixture.adminMutations.push(['removeOption',option.id]);
        rows.splice(rows.indexOf(option),1);
      }
    }
    if (scenario?.startsWith('records')) {
      data.sort((left, right) => {
        for (const [key, ascending] of this.sort) {
          if (left[key] < right[key]) return ascending ? -1 : 1;
          if (left[key] > right[key]) return ascending ? 1 : -1;
        }
        return 0;
      });
    }
    const snapshot={data:structuredClone(scenario?.startsWith('records') && this.bounds ? data.slice(...this.bounds) : data),
      error:null,count:data.length};
    const hold=fixture.holdReads;
    if (hold?.table===this.table && hold.afterMutation===fixture.adminMutations.length &&
      !this.removing && (this.table!=='jobs' || this.openJobs) && hold.reads.length<2) {
      return new Promise(release=>hold.reads.push(()=>release(snapshot))).then(resolve,reject);
    }
    return Promise.resolve(snapshot).then(resolve,reject);
  }
}
export function createClient() {
  return {
    from: table => new Query(table),
    auth:{onAuthStateChange:cb=>queueMicrotask(()=>cb('INITIAL_SESSION',authSession))},
    rpc(name,args={}) {
      if(name==='dispatch_message_alerts' || name==='dispatch_request_alerts') {
        return {abortSignal:()=>result(fixture.events || [])};
      }
      if(name==='dispatch_communicate_unread') return {abortSignal:()=>result(fixture.unreadCommunicate||0)};
      if(name==='record_shift_presence') fixture.presenceVisits++;
      if(name==='tracker_session') return result(fixture.account);
      if(name==='tracker_profile') return result({...fixture.account,email:'synthetic@example.invalid'});
      if(name==='current_shift_roster') return result([]);
      if(name==='staff_directory' || name==='tracker_role_requests') return result([]);
      if(name==='account_status') return result({roles:[role],patrol_post_id:fixture.patrolPost});
      if(name==='dispatch_messenger') {
        if (args.p_action === 'flags') return result({direct:false,files:false});
        if (args.p_action === 'jobs' && scenario === 'records') return result(fixture.jobs.filter(job => job.in_recent_requests));
        return result([]);
      }
      if(name==='save_dispatch_profile') fixture.patrolPost=args.p_post_id;
      if(name==='officer_request_action') {
        fixture.officerMutations++;
        if(fixture.rejectRequest) return Promise.resolve({error:{message:'Synthetic rejection'}});
      }
      if(name==='update_dispatch_slot' && args.p_role==='supervisor'){
        fixture.supervisorMutations.push(args.p_operation);
        const job=fixture.jobs.find(row=>row.id===args.p_id);
        if(args.p_operation==='claim') {
          job.supervisor=id;
          job.supervisor_session=fixture.account.session_id;
          job.status='In progress';
        } else if(args.p_operation==='finish') job.status='Complete';
      }
      if(name==='tracker_lift_block'){
        fixture.adminMutations.push([name,args.p_id]);
        fixture.blocks=fixture.blocks.filter(block=>block.id!==args.p_id);
      }
      if(name==='delete_unfinished_job'){
        fixture.adminMutations.push([name,args.p_id]);
        if(!fixture.keepDeletedJob) fixture.jobs=fixture.jobs.filter(job=>job.id!==args.p_id);
      }
      return result(null);
    }
  };
}
`;
const files=new Set(['index.html','shift-roster-demo.html','app.js','theme.js','style.css','workspace.css','messenger.js','notifications.js','notification-extras.js','shift-alerts.js','manifest.webmanifest']);
const ext={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.webmanifest':'application/manifest+json'};
const server=http.createServer((req,res)=>{
  const file=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html';
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'");
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Type',ext[path.extname(file)]||'text/plain');
  if(file==='mock.js') return res.end(mock);
  if(file==='config.js') return res.end("export const supabaseUrl='http://127.0.0.1', supabasePublishableKey='fixture', trackerGatewayUrl='http://127.0.0.1', dispatchPushPublicKey='';");
  if(!files.has(file) && !/^icons\/[a-z0-9-]+\.png$/.test(file)){res.statusCode=404;return res.end();}
  let data=fs.readFileSync(path.join(root,file));
  if(file==='app.js'){
    data=data.toString().replace(/https:\/\/esm\.sh\/[^']+/,'./mock.js');
    data+='\nwindow.mockRefresh = refresh; window.mockBusy = () => busy; window.mockEnabled = type => alerts.enabled(profile,type);\n';
  }
  res.end(data);
});
let next = 0;
async function socket(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve,reject) => {ws.onopen=resolve;ws.onerror=reject;});
  const pending = new Map(), errors=[];
  ws.onmessage = ({data}) => {
    const event=JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails);
    if (!pending.has(event.id)) return;
    const {resolve,reject}=pending.get(event.id);
    pending.delete(event.id);
    event.error ? reject(Error(event.error.message)) : resolve(event.result);
  };
  function send(method,params={}) {
    const id=++next;
    return new Promise((resolve,reject) => {
      const timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout " + method + " " + JSON.stringify(params)));},4000); pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
      ws.send(JSON.stringify({id,method,params}));
    });
  }
  return {send,errors,close:()=>ws.close()};
}
let browser, debug, base;
const tabs = [];
async function tab(role,width,height,mobile=false) {
  const target=await fetch(debug+'/json/new?about:blank',{method:'PUT'}).then(r=>r.json());
  const c=await socket(target.webSocketDebuggerUrl);
  tabs.push(c);
  await c.send('Runtime.enable');
  await c.send('Page.enable');
  await c.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile});
  const run = async expression => {
    const r=await c.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});
    if(r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const wait = async (expression, label=expression) => {
    for(let i=0;i<140;i++) {
      if(await run(expression)) return;
      await delay(50);
    }
    const state=await run("JSON.stringify({focus:document.activeElement?.id||document.activeElement?.tagName, screen:document.querySelector('#workspace')?.dataset.screen, dialog:document.querySelector('#actionDialog')?.open,busy:window.mockBusy?.(),mutations:window.fixture?.adminMutations})");
    throw Error('Timed out: '+label+' '+state+' '+JSON.stringify(c.errors));
  };
  const click = selector => run('document.querySelector('+JSON.stringify(selector)+').click()');
  const demo = role.endsWith('.html');
  await c.send('Page.navigate',{url:base+(demo?'/'+role:'/?role='+role)});
  if (demo) {
    await wait("document.querySelector('body.dispatch-demo h1')");
    return {...c,run,wait,click};
  }
  const ready=role==='anonymous' ? '#login:not([hidden])' : role==='admin' || role==='supervisor' ? '#records .activity-table' : '#records .item';
  await wait("typeof mockRefresh === 'function' && document.querySelector("+JSON.stringify(ready)+")");
  return {...c,run,wait,click};
}

async function press(t,key,shift=false) {
  const code=key==='Tab'?9:27;
  const params={key,code:key,windowsVirtualKeyCode:code,modifiers:shift?8:0};
  await t.send('Input.dispatchKeyEvent',{type:'rawKeyDown',...params});
  await t.send('Input.dispatchKeyEvent',{type:'keyUp',...params});
}
async function main(){
  assert(fs.existsSync(edge),'Point DISPATCH_TEST_EDGE at an already installed Microsoft Edge executable.');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  base='http://127.0.0.1:'+server.address().port;
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-ui-edge-'));
  browser=spawn(edge,['--headless=new','--disable-gpu','--disable-background-networking','--disable-component-update',
    '--disable-sync','--disable-extensions','--no-first-run','--no-default-browser-check',
    '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+profile,
    'about:blank'],{stdio:'ignore',windowsHide:true});
  const portFile=path.join(profile,'DevToolsActivePort');
  for(let i=0;i<100&&!fs.existsSync(portFile);i++) await delay(100);
  debug='http://127.0.0.1:'+fs.readFileSync(portFile,'utf8').split('\n')[0];

  const driver=await tab('driver',390,844,true);
  await driver.send('Page.bringToFront');
  await driver.run("window.originalAction=document.querySelector('#records [data-queue-action=claim]'); originalAction.focus(); fixture.jobs.unshift(fixture.newJob({id:2,title:'New synthetic request'}))");
  // Wait for the real five-second poll rather than calling refresh for this case.
  await driver.wait("document.querySelector('#records [data-job-id=\"2\"]')", 'periodic request update');
  assert(await driver.run("originalAction.isConnected && originalAction===document.activeElement"));
  await driver.run("fixture.jobs.find(j=>j.id===1).notes='Changed synthetic note';mockRefresh()");
  assert(await driver.run("document.activeElement.dataset.queueAction==='claim' && document.activeElement.closest('article').dataset.jobId==='1'"));
  await driver.run("fixture.jobs=fixture.jobs.filter(j=>j.id!==1);mockRefresh()");
  assert(await driver.run("document.activeElement===document.querySelector('#records > h3')"));
  await driver.run("fixture.jobs.push(fixture.newJob({id:3,driver:fixture.account.id,driver_session:fixture.account.session_id,status:'In progress'}));mockRefresh()");
  await driver.run("document.querySelector('#active [data-queue-action=finish]').focus()");
  await driver.click('#active [data-queue-action=finish]');
  await driver.wait("document.querySelector('#actionDialog').open");
  await driver.run("fixture.jobs.find(j=>j.id===3).notes='New synthetic detail during dialog';mockRefresh()");
  await driver.click('#dialogCancel');
  await driver.wait("document.activeElement.dataset.queueAction==='finish' && document.activeElement.closest('article').dataset.jobId==='3'");
  console.log('PASS queue polling preserves focus, including dismissal after the opener changes');

  const officer=await tab('post',1440,900);
  await officer.send('Page.bringToFront');
  async function openRevoke() {
    await officer.run("window.originalHelp=document.querySelector('#records [data-queue-action=officer-help]'); originalHelp.focus()");
    await officer.click('#records [data-queue-action=officer-help]');
    await officer.click('#records [data-queue-action=revoke]');
    await officer.wait("document.querySelector('#actionDialog').open && document.querySelector('#dialogTitle').textContent==='Revoke this request?'");
  }

  await openRevoke();
  await officer.run("fixture.jobs[0].notes='Changed during confirmation';mockRefresh()");
  assert(await officer.run("!originalHelp.isConnected"));
  await officer.click('#dialogCancel');
  await officer.wait("document.activeElement===document.querySelector('#records [data-queue-action=officer-help]')");

  await openRevoke();
  await officer.run("fixture.jobs[0].kind='activity';mockRefresh()");
  assert(await officer.run("!originalHelp.isConnected && !document.querySelector('#records [data-queue-action=officer-help]')"));
  await press(officer,'Escape');
  await officer.wait("document.activeElement===document.querySelector('#records [data-job-id]')");

  await officer.run("fixture.jobs[0].kind='request';mockRefresh()");
  await openRevoke();
  await officer.run("fixture.jobs[0].status='Complete';mockRefresh()");
  assert(await officer.run("!originalHelp.isConnected && !document.querySelector('#records [data-job-id]')"));
  await officer.click('#dialogCancel');
  await officer.wait("document.activeElement===document.querySelector('#records > h3')");
  assert.equal(await officer.run('fixture.officerMutations'),0);
  console.log('PASS Officer revoke cancellation restores replaced help, surviving card or queue heading without a write');

  await officer.run("fixture.jobs=[fixture.newJob()]; fixture.rejectRequest=true; mockRefresh()");
  await officer.click('#notificationControls input[value=messages]');
  await officer.wait("mockEnabled('messages')");
  for(const rejected of [true,false]){
    await officer.run('fixture.rejectRequest='+rejected);
    await officer.click('#records [data-queue-action=officer-help]');
    await officer.click('#records [data-queue-action=supervisor-support]');
    await officer.wait('!mockBusy()');
    assert.equal(await officer.run('shiftDialog.open'),!rejected);
  }
  await officer.click('#shiftNo');
  await officer.run("window.realNow=Date.now;Date.now=()=>realNow()+901000;fixture.rejectRequest=false");
  await officer.run("for(const name of ['title','location']) {const sel=entry.elements[name];sel.value=name==='title'?'Synthetic escort':'Synthetic Building A';sel.dispatchEvent(new Event('change',{bubbles:true}))}");
  assert.deepEqual(await officer.run("[entry.elements.title.value,entry.elements.location.value,entry.checkValidity(),submitJob.disabled]"),['Synthetic escort','Synthetic Building A',true,false]);
  await officer.click('#submitJob');
  await officer.wait("shiftDialog.open || document.querySelector('#officerLocationDialog')?.open");
  if(!await officer.run('shiftDialog.open')) await officer.click('#officerLocationDialog [value=yes]');
  await officer.wait('shiftDialog.open');
  await officer.click('#shiftYes');
  await officer.run("fixture.events=[{event_id:'synthetic',occurred_at:new Date(Date.now()).toISOString()}];mockRefresh()");
  await officer.wait('!dispatchAlert.hidden && !dispatchAlertMessages.hidden');
  await officer.click('#shiftAction');
  await officer.wait('dispatchAlert.hidden');
  await officer.run("fixture.events=[{event_id:'after-stop',occurred_at:new Date(Date.now()).toISOString()}];mockRefresh()");
  assert(await officer.run('dispatchAlert.hidden && !shiftDialog.open'));
  console.log('PASS rejected and accepted officer escalations, request form after cooldown, visible Communicate delivery and stop');
  const admin=await tab('admin',1440,900);
  await admin.send('Page.bringToFront');
  async function openConfirmation(selector) {
    await admin.run('document.querySelector('+JSON.stringify(selector)+').focus()');
    await admin.click(selector);
    await admin.wait("document.querySelector('#actionDialog').open");
  }
  async function closeConfirmation(button) {
    await admin.run("window.confirmationClosed = new Promise(resolve => document.querySelector('#actionDialog').addEventListener('close', resolve, {once:true})).then(() => true); true");
    await admin.click(button);
    await admin.run('confirmationClosed');
  }
  async function cancelConfirmation(selector) {
    await openConfirmation(selector);
    await closeConfirmation('#dialogCancel');
    await admin.wait('document.activeElement===document.querySelector('+JSON.stringify(selector)+')');
  }
  async function acceptConfirmation(selector, target, mutationCount) {
    await openConfirmation(selector);
    await closeConfirmation('#dialogSubmit');
    await admin.wait("!mockBusy() && fixture.adminMutations.length==="+mutationCount+
      " && !document.querySelector('#actionDialog').open && document.activeElement===document.querySelector("+JSON.stringify(target)+")");
  }

  async function overlapConfirmation(selector, table, mutationCount, beforeNewer, afterNewer) {
    await openConfirmation(selector);
    await admin.run("fixture.holdReads={table:"+JSON.stringify(table)+",afterMutation:"+mutationCount+",reads:[]}");
    await closeConfirmation('#dialogSubmit');
    await admin.wait('fixture.holdReads.reads.length===1');
    await admin.run('window.newerRefresh=mockRefresh(); true');
    await admin.wait('fixture.holdReads.reads.length===2');
    await admin.run('fixture.holdReads.reads[0]()');
    await admin.wait('!mockBusy() && document.activeElement===document.querySelector('+JSON.stringify(beforeNewer)+')');
    await admin.run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await admin.run('fixture.holdReads.reads[1](); newerRefresh');
    await admin.wait('document.activeElement===document.querySelector('+JSON.stringify(afterNewer)+')',
      'focus after overlapping '+table+' refresh');
    await admin.run('fixture.holdReads=null');
  }

  await admin.click('[data-page=audit]');
  await admin.wait("document.querySelector('#lift-block-11')");
  await cancelConfirmation('#lift-block-11');
  assert.deepEqual(await admin.run('fixture.adminMutations'),[]);
  await acceptConfirmation('#lift-block-11','#activeBlocks h2',1);
  assert(await admin.run("!document.querySelector('#lift-block-11')"));
  assert.deepEqual(await admin.run('fixture.adminMutations'),[['tracker_lift_block',11]]);
  console.log('PASS Lift block cancel preserves the opener; confirmed removal focuses Active blocks');

  await admin.click('[data-page=options]');
  await admin.wait("document.querySelector('[data-option-id=\"4\"]')");
  await admin.click('[data-option-id="4"]');
  await cancelConfirmation('#removeOption');
  await openConfirmation('#removeOption');
  assert(await admin.run("window.rapidClose=new Promise(resolve=>document.querySelector('#actionDialog').addEventListener('close',()=>resolve(true),{once:true})); document.querySelector('#dialogCancel').click(); document.querySelector('#removeOption').click(); !document.querySelector('#actionDialog').open"));
  await admin.run('rapidClose');
  await admin.wait("document.activeElement===document.querySelector('#removeOption')");
  assert.deepEqual(await admin.run('fixture.adminMutations'),[['tracker_lift_block',11]]);
  await acceptConfirmation('#removeOption','#optionEditor input[name=label]',2);
  assert(await admin.run("document.querySelector('#removeOption').hidden && !document.querySelector('[data-option-id=\"4\"]')"));
  assert.deepEqual(await admin.run('fixture.adminMutations'),[['tracker_lift_block',11],['removeOption',4]]);
  console.log('PASS option removal cancel and attempted rapid reopen preserve the opener; confirmed reset focuses the new option field');

  await admin.click('[data-page=details]');
  await admin.wait("document.querySelector('#records .activity-table [data-delete-job=\"1\"]')");
  const deleteJob='#records .activity-table [data-delete-job="1"]';
  await cancelConfirmation(deleteJob);
  assert.deepEqual(await admin.run('fixture.adminMutations'),[['tracker_lift_block',11],['removeOption',4]]);
  await admin.run('fixture.keepDeletedJob=true');
  await acceptConfirmation(deleteJob,deleteJob,3);
  await admin.run('fixture.keepDeletedJob=false');
  await acceptConfirmation(deleteJob,'#records h2',4);
  assert(await admin.run("!document.querySelector('#records [data-delete-job=\"1\"]')"));
  assert.deepEqual(await admin.run('fixture.adminMutations'),[
    ['tracker_lift_block',11],['removeOption',4],['delete_unfinished_job',1],['delete_unfinished_job',1]
  ]);
  console.log('PASS delete cancel, confirmed mounted opener, and disappearing job row');

  await admin.run("fixture.blocks.push({id:12,ip:'192.0.2.12',reason:'Synthetic overlap',created_at:new Date().toISOString()})");
  await admin.click('[data-page=audit]');
  await admin.wait("document.querySelector('#lift-block-12')");
  await overlapConfirmation('#lift-block-12','tracker_blocks',5,'#lift-block-12','#activeBlocks h2');
  assert(await admin.run("!document.querySelector('#lift-block-12')"));
  console.log('PASS deferred overlapping Lift refresh moves focus from the mounted opener to Active blocks');

  await admin.run("fixture.jobs.push(fixture.newJob({id:7, title:'Overlapping synthetic job'}))");
  await admin.click('[data-page=details]');
  await admin.wait("document.querySelector('#records .activity-table [data-delete-job=\"7\"]')");
  await overlapConfirmation('#records .activity-table [data-delete-job="7"]','jobs',6,'#records .activity-table [data-delete-job="7"]','#records h2');
  assert(await admin.run("!document.querySelector('#records [data-delete-job=\"7\"]')"));
  console.log('PASS deferred overlapping delete refresh moves focus from the mounted opener to Open jobs');

  await admin.click('[data-page=options]');
  await admin.wait("document.querySelector('[data-option-id=\"5\"]')");
  await admin.click('[data-option-id="5"]');
  await overlapConfirmation('#removeOption','job_options',7,'#optionEditor input[name=label]','#optionEditor input[name=label]');
  assert(await admin.run("!document.querySelector('[data-option-id=\"5\"]')"));
  console.log('PASS deferred overlapping Configuration refresh retains focus in the reset editor');

  for(const width of [390,1440]){
    const supervisor=await tab('supervisor',width,900,width===390);
    await supervisor.send('Page.bringToFront');
    await supervisor.wait("document.querySelector('#messengerUnreadBadge').hidden");
    await supervisor.run("fixture.unreadCommunicate=20;mockRefresh()");
    await supervisor.wait("document.querySelector('#messengerUnreadBadge').textContent==='20'");
    await supervisor.run("fixture.unreadCommunicate=21;mockRefresh()");
    await supervisor.wait("document.querySelector('#messengerUnreadBadge').textContent==='20+'");
    assert(await supervisor.run("document.querySelector('#messengerUnreadBadge').classList.contains('pulse') && document.querySelector('#messengerLaunch').getAttribute('aria-label').includes('21 unread')"));
    await supervisor.run("fixture.unreadCommunicate=1;mockRefresh()");
    await supervisor.wait("document.querySelector('#messengerUnreadBadge').textContent==='1'");
    await supervisor.run("fixture.unreadCommunicate=0;mockRefresh()");
    await supervisor.wait("document.querySelector('#messengerUnreadBadge').hidden");
    console.log('PASS Supervisor '+width+'px: actual unread badge, cap, pulse and clearing');
    const claim='#supervisorRequests [data-queue-action=claim]';
    await supervisor.wait("document.querySelector("+JSON.stringify(claim)+")");
    await supervisor.run("fixture.staleClaim=document.querySelector("+JSON.stringify(claim)+"); fixture.jobs[0].supervisor_session='other-synthetic-session';mockRefresh()");
    assert(await supervisor.run("!fixture.staleClaim.isConnected && !document.querySelector("+JSON.stringify(claim)+")"));
    await supervisor.run('fixture.staleClaim.click()');
    assert.deepEqual(await supervisor.run('fixture.supervisorMutations'),[]);
    await supervisor.run("fixture.jobs[0].supervisor_session=null;mockRefresh()");
    await supervisor.run("fixture.staleClaim=document.querySelector("+JSON.stringify(claim)+")");
    await supervisor.click('[data-page=options]');
    await supervisor.wait("document.querySelector('#workspace').dataset.screen==='options'");
    await supervisor.run('fixture.staleClaim.click()');
    assert.deepEqual(await supervisor.run('fixture.supervisorMutations'),[]);
    await supervisor.click('[data-page=details]');
    await supervisor.wait("document.querySelector("+JSON.stringify(claim)+")");
    if(width===390) await supervisor.click('#notificationControls input[value=requests]');
    if(width===390) await supervisor.wait("mockEnabled('requests')");
    await supervisor.click(claim);
    await supervisor.wait("!mockBusy()");
    if(width===390){
      await supervisor.wait("shiftDialog.open");
      await supervisor.click('#shiftNo');
    }
    const finish='#supervisorRequests [data-queue-action=finish]';
    await supervisor.wait("document.querySelector("+JSON.stringify(finish)+") && !mockBusy()");
    await supervisor.click(finish);
    await supervisor.wait("document.querySelector('#actionDialog').open");
    await supervisor.click('#dialogSubmit');
    await supervisor.wait("fixture.supervisorMutations.length===2 && !document.querySelector('#supervisorRequests [data-job-id]')");
    assert.deepEqual(await supervisor.run('fixture.supervisorMutations'),['claim','finish']);
    console.log('PASS Supervisor '+width+'px: same-page replaced Claim and off-page detached Claim issue no mutation; live fixture claim-to-finish passes');
  }

  const patrol=await tab('patrol',1440,900);
  await patrol.send('Page.bringToFront');
  await patrol.click('#notificationControls input[value=requests]');
  await patrol.wait("mockEnabled('requests')");
  await patrol.click('#records [data-queue-action=claim]');
  await patrol.wait("shiftDialog.open");
  await patrol.click('#shiftNo');
  await patrol.run("fixture.deferOptions=new Promise(resolve=>fixture.releaseOptions=resolve);document.querySelector('#patrolBuildingLink').focus()");
  await patrol.click('#patrolBuildingLink');
  assert.equal(await patrol.run('document.activeElement.id'),'closePatrolProfilePicker');
  await patrol.run('fixture.releaseOptions()');
  await patrol.wait("document.activeElement.closest('#patrolProfileBuildings') && document.activeElement.getAttribute('aria-current')==='true'");
  await press(patrol,'Escape');
  assert.equal(await patrol.run('document.activeElement.id'),'patrolBuildingLink');
  await patrol.click('#patrolBuildingLink');
  await patrol.wait("document.querySelectorAll('#patrolProfileBuildings button').length===2");
  await patrol.click('#patrolProfileBuildings button:last-child');
  await patrol.wait("fixture.patrolPost===3 && document.activeElement.id==='screen'");
  console.log('PASS desktop Patrol loading focus, active building, Escape return, and selection');

  await driver.send('Page.bringToFront');
  await driver.click('#messengerLaunch');
  await driver.wait("document.querySelector('.messenger-empty')");
  assert(await driver.run("document.querySelector('main').inert && document.querySelector('#quickActions').inert && document.querySelector('#messenger').getAttribute('aria-modal')==='true'"));
  for(const backwards of [false,true,false,true]){
    await press(driver,'Tab',backwards);
    assert(await driver.run("document.querySelector('#messenger').contains(document.activeElement)"));
  }
  await press(driver,'Escape');
  assert(await driver.run("!document.querySelector('main').inert && !document.querySelector('#quickActions').inert && document.activeElement.id==='messengerLaunch'"));
  await driver.click('#messengerLaunch');
  await driver.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await driver.wait("!document.querySelector('main').inert && !document.querySelector('#messenger').hasAttribute('aria-modal')");
  await driver.click('#messengerMinimize');
  assert.equal(await driver.run('document.activeElement.id'),'messengerLaunch');
  console.log('PASS mobile Messenger Tab containment, Escape and focus return; desktop remains nonmodal');

  for(const width of [320,768]){
    const demo=await tab('shift-roster-demo.html',width,850,true);
    await demo.wait("document.querySelector('#groups').childElementCount>0");
    for(const button of ['#roster-button','#details-button']){
      await demo.click(button);
      assert(await demo.run('document.documentElement.scrollWidth===innerWidth && innerWidth==='+width));
      assert(await demo.run("[...document.querySelectorAll('main input,main select, main section:not([hidden])')].every(e=>{const b=e.getBoundingClientRect();return b.left>=0 && b.right<=innerWidth+1})"));
    }
  }
  console.log('PASS roster demo controls and both views fit at 320px and 768px');
  await driver.send('Page.bringToFront');
  await driver.click('#manageProfile');
  await driver.wait("!profileSettings.hidden");
  await driver.click('#profileSections [data-section=notifications]');
  const captureDir=process.env.DISPATCH_TEST_SCREENSHOTS;
  const capture=async name=>{
    if(!captureDir)return;
    const clip=await driver.run("(()=>{const el=setupHelp.open?setupHelp:shiftDialog.open?shiftDialog:profileNotifications;const {x,y,width,height}=el.getBoundingClientRect();return {x:x+scrollX,y:y+scrollY,width,height,scale:1}})()");
    const {data}=await driver.send('Page.captureScreenshot',{format:'png',clip,captureBeyondViewport:true});
    fs.writeFileSync(path.join(captureDir,name+'.png'),Buffer.from(data,'base64'));
  };
  for(const [width,height,mobile] of [[1440,1200,false],[390,844,true],[320,720,true]]) {
    await driver.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile});
    await driver.run("window.scrollTo(0,0)");
    await capture('notification-settings-'+width);
    assert(await driver.run("profileNotifications.getBoundingClientRect().width>0 && document.documentElement.scrollWidth<=innerWidth"));
    assert(await driver.run("[...profileNotifications.querySelectorAll('input[role=switch]')].every(input=>input.nextElementSibling.classList.contains('notify-switch-track'))"));
    for(const [button,guide] of [['iphoneHelp','iosGuide'],['androidHelp','androidGuide']]) {
      await driver.click('#'+button);
      await driver.wait("setupHelp.open && !document.getElementById('"+guide+"').hidden && [...document.getElementById('"+guide+"').querySelectorAll('img')].every(i=>i.complete&&i.naturalWidth>0)");
      assert(await driver.run("document.getElementById('"+guide+"').querySelectorAll('.guide-steps li').length===6"));
      await capture(guide+'-'+width);
      assert(await driver.run("setupHelp.scrollWidth<=setupHelp.clientWidth+1 && setupHelp.getBoundingClientRect().width<=innerWidth && setupHelp.querySelector('.guide-footer button').getBoundingClientRect().bottom<=innerHeight"));
      await driver.run('setupHelp.querySelector(".guide-content").scrollTop=setupHelp.querySelector(".guide-content").scrollHeight');
      assert(await driver.run('setupHelp.querySelectorAll(".guide-note")[setupHelp.querySelectorAll(".guide-note").length-1].getBoundingClientRect().top < setupHelp.querySelector(".guide-footer").getBoundingClientRect().top'));
      await driver.click('#setupHelp button');
    }
  }
  await driver.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await driver.click('#notificationControls input[value=requests]');
  await driver.wait("mockEnabled('requests')");
  assert(await driver.run("shiftAction.hidden && !shiftDialog.open && deviceAlerts.disabled"));
  await reload(driver, "!profileSettings.hidden && profileSettings.dataset.section === 'notifications'");
  assert(await driver.run("!shiftDialog.open"));
  await driver.click('#home');
  await driver.wait("document.querySelector('#records [data-queue-action=claim]')");
  await driver.run("Date.now=()=>Date.parse('2026-12-25T12:00:00-05:00')");
  await driver.click('#records [data-queue-action=claim]');
  await driver.wait("shiftDialog.open && !shiftYes.disabled");
  await capture('shift-registration');
  for(const width of [320,390,1440]){
    await driver.send('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:width<500});
    assert(await driver.run("shiftDialog.scrollWidth<=shiftDialog.clientWidth && shiftTime.scrollWidth<=shiftTime.clientWidth+1"));
  }
  await driver.click('#shiftBack');
  assert(await driver.run("shiftYes.disabled && shiftName.textContent.includes('3rd')"));
  await driver.click('#shiftNext');
  assert(await driver.run("!shiftYes.disabled && shiftName.textContent.includes('1st')"));
  await driver.click('#shiftYes');
  assert(await driver.run("!shiftDialog.open && shiftStatus.textContent.includes('Shift notifications active') && shiftStatusDetail.textContent.includes('Expires')"));
  await driver.run("Date.now=()=>Date.parse('2026-12-25T14:00:00-05:00')");
  await driver.wait("shiftAction.hidden");
  assert(await driver.run("!shiftDialog.open"));
  await driver.run("fixture.jobs=[fixture.newJob({id:99})];mockRefresh()");
  await driver.click('#records [data-queue-action=claim]');
  await driver.wait("shiftDialog.open && shiftHeading.textContent==='Continue Receiving Notifications?'");
  await capture('shift-renewal');
  await driver.click('#shiftYes');
  await driver.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1200,deviceScaleFactor:1,mobile:false});
  await driver.click('#manageProfile');
  await driver.click('#profileSections [data-section=notifications]');
  await capture('shift-active');
  await driver.click('#shiftAction');
  assert(await driver.run("!shiftDialog.open && shiftAction.hidden && shiftStatus.textContent.includes('inactive')"));
  console.log('PASS notification settings, phone guides, reload, driver claim, shift selection, consent and early stop');
  async function reload(t, target) {
    await t.run('window.beforeReload = true');
    await t.send('Page.reload');
    await t.wait("!window.beforeReload && typeof mockRefresh === 'function' && (" + target + ")");
  }
  const screenIs = screen => "!document.querySelector('#workspace').hidden && document.querySelector('#workspace').dataset.screen===" + JSON.stringify(screen);
  for (const role of ['driver', 'post', 'patrol']) {
    const staff = await tab(role, 390, 844, true);
    await staff.send('Page.bringToFront');
    await staff.wait("!dispatchNavigation.querySelector('[data-target=entry]').disabled");
    await staff.run("entry.elements.notes.value = 'unsaved synthetic draft'");
    await staff.click('#dispatchNavigation [data-target=entry]');
    assert.equal(await staff.run("sessionStorage.getItem('dispatch.navigation.v1:/').includes('unsaved synthetic draft')"), false);
    await reload(staff, "document.activeElement.id === 'formTitle'");
    assert.equal(await staff.run('entry.elements.notes.value'), '');
    await staff.click('#recentMenu');
    await staff.wait(screenIs('recent'));
    await reload(staff, screenIs('recent'));
    await staff.click('#manageProfile');
    await staff.wait("!profileSettings.hidden");
    await staff.click('#profileSections [data-section=signin]');
    await reload(staff, "!profileSettings.hidden && profileSettings.dataset.section === 'signin'");
    assert.equal(await staff.run('fixture.presenceVisits'), 0);
  }
  console.log('PASS Officer, Driver and Patrol reload dashboard sections, Recent requests and Settings without saving drafts');

  const adminNav = await tab('admin', 1440, 900);
  await adminNav.click('#operationsNavigation [data-page=options]');
  await adminNav.click('#optionTabs [data-dashboard=patrol]');
  await reload(adminNav, screenIs('options') + " && optionDashboardSelect.value === 'patrol'");
  await adminNav.click('#operationsNavigation [data-page=roster]');
  await adminNav.wait("document.querySelector('#roster-jump-patrol')");
  await adminNav.click('#roster-jump-patrol');
  await reload(adminNav, "document.activeElement.id === 'roster-heading-patrol'");
  await adminNav.click('#operationsNavigation [data-page=details]');
  await adminNav.click('input[name=activityShift][value=day]');
  await reload(adminNav, screenIs('details') + " && document.querySelector('input[name=activityShift]:checked').value === 'day'");
  for (const page of ['accounts', 'roles', 'audit']) {
    await adminNav.click('#operationsNavigation [data-page=' + page + ']');
    await reload(adminNav, screenIs(page));
  }
  await adminNav.run("sessionStorage.setItem('fixture-reload','downgrade')");
  await reload(adminNav, screenIs('details'));
  assert(await adminNav.run("document.querySelector('[data-page=audit]').hidden"));
  console.log('PASS Admin Configuration, roster, Activity shift, Accounts, Permissions and Audit reload, with Supervisor fallback after downgrade');

  for (const scenario of ['new-session', 'new-account', 'expired', 'blocked', 'invalid', 'unauthorized']) {
    const staff = await tab('supervisor', 1440, 900);
    await staff.click('#operationsNavigation [data-page=roster]');
    await staff.wait(screenIs('roster'));
    if (scenario === 'invalid' || scenario === 'unauthorized') {
      await staff.run(scenario === 'invalid'
        ? "sessionStorage.setItem('dispatch.navigation.v1:/', '{')"
        : "const key = 'dispatch.navigation.v1:/'; const state = JSON.parse(sessionStorage.getItem(key)); state.screen = 'accounts'; sessionStorage.setItem(key, JSON.stringify(state))");
      // Skip pagehide's valid saved state to simulate a corrupted entry at boot.
      await staff.run("Storage.prototype.setItem = () => {}");
    } else {
      await staff.run("sessionStorage.setItem('fixture-reload'," + JSON.stringify(scenario) + ")");
    }
    await reload(staff, scenario === 'expired' ? '!login.hidden' : screenIs('details'));
    if (scenario === 'expired') assert.equal(await staff.run("sessionStorage.getItem('dispatch.navigation.v1:/')"), null);
  }
  const missing = await tab('driver', 390, 844, true);
  await missing.run("fixture.jobs.push(fixture.newJob({id:3,driver:fixture.account.id,driver_session:fixture.account.session_id,status:'In progress'})); mockRefresh()");
  await missing.click('#dispatchNavigation [data-target=active]');
  assert(await missing.run("document.activeElement === active.querySelector('h3')"));
  await reload(missing, screenIs('driver') + " && !dispatchNavigation.querySelector('[data-target=entry]').disabled");
  assert(await missing.run("dispatchNavigation.querySelector('[data-target=active]').hidden && !active.contains(document.activeElement)"));
  console.log('PASS missing section, session change, account change, expiry and storage failures fall back safely');

  const anonymous = await tab('anonymous', 390, 844, true);
  await anonymous.click('#register');
  await anonymous.run("signup.elements.first_name.value = 'Unsaved synthetic name'");
  await reload(anonymous, '!signup.hidden');
  assert.equal(await anonymous.run('signup.elements.first_name.value'), '');
  await anonymous.click('#backLogin');
  await reload(anonymous, '!login.hidden');
  await anonymous.click('a.access-recovery-link');
  await anonymous.wait('!forgotPassword.hidden');
  await reload(anonymous, '!forgotPassword.hidden');
  console.log('PASS signup and forgot-password routes reload without saving drafts');
  const completed = await tab('post', 390, 844, true);
  await completed.send('Page.bringToFront');
  await completed.run("sessionStorage.setItem('fixture-reload','records')");
  await reload(completed, screenIs('post'));
  await completed.click('#messengerLaunch');
  await completed.wait("document.querySelector('.messenger-row')");
  await completed.click('.messenger-row');
  await completed.wait("!document.querySelector('#messengerJobLink').hidden");
  await completed.click('#messengerJobLink');
  const completedFocused = "document.activeElement.matches('.completed-job') && document.activeElement.textContent.includes('Synthetic completed detail')";
  await completed.wait(completedFocused);
  await reload(completed, completedFocused);
  await completed.run("sessionStorage.setItem('fixture-reload','records-denied')");
  await reload(completed, screenIs('recent') + " && notice.textContent.includes('no longer available')");
  assert(await completed.run("!document.querySelector('.completed-job') && JSON.parse(sessionStorage.getItem('dispatch.navigation.v1:/')).job === undefined"));
  await completed.run("sessionStorage.setItem('fixture-reload','records')");
  await reload(completed, screenIs('recent') + " && document.querySelector('.completed-job')");
  await completed.run("document.querySelector('.completed-job').tabIndex = -1; document.querySelector('.completed-job').focus(); sessionStorage.setItem('fixture-reload','records-missing')");
  await reload(completed, screenIs('recent') + " && notice.textContent.includes('no longer available')");
  console.log('PASS completed Messenger link restores the exact authorized record and falls back for missing or unassigned jobs');

  const activity = await tab('admin', 390, 844, true);
  await activity.send('Page.bringToFront');
  await activity.run("sessionStorage.setItem('fixture-reload','records')");
  await reload(activity, screenIs('details') + " && document.querySelector('.activity-record')");
  await activity.run("const date = new Date(); activityDate.value = [date.getFullYear(), date.getMonth()+1, date.getDate()].map(part => String(part).padStart(2,'0')).join('-'); activityDate.dispatchEvent(new Event('change'));");
  await activity.click('input[name=activityShift][value=day]');
  await activity.wait("[...document.querySelectorAll('#records button')].some(button => button.textContent === 'Older history')");
  await activity.run("[...document.querySelectorAll('#records button')].find(button => button.textContent === 'Older history').click()");
  await activity.wait("document.querySelector('[data-activity-record-id=\"200\"]')");
  await activity.click('[data-activity-record-id="200"] summary');
  await reload(activity, "document.querySelector('[data-activity-record-id=\"200\"]')?.open && document.activeElement.matches('[data-activity-record-id=\"200\"] summary')");
  assert(await activity.run("!sessionStorage.getItem('dispatch.navigation.v1:/').includes('Synthetic saved activity detail')"));
  await activity.run("sessionStorage.setItem('fixture-reload','records-missing')");
  await reload(activity, screenIs('details') + " && document.querySelector('.activity-record')");
  assert(await activity.run("!document.querySelector('[data-activity-record-id=\"200\"]') && JSON.parse(sessionStorage.getItem('dispatch.navigation.v1:/')).page === 0"));

  await activity.run("sessionStorage.setItem('fixture-reload','records')");
  await reload(activity, screenIs('details'));
  await activity.click('#operationsNavigation [data-page=audit]');
  await activity.wait("document.querySelector('[data-audit-direction=older]')");
  await activity.click('[data-audit-direction=older]');
  await activity.wait("document.querySelector('[data-audit-direction=newer]')");
  await activity.click('#auditRecords .audit-jump');
  await reload(activity, "document.activeElement?.textContent === 'Active blocks' && document.querySelector('[data-audit-direction=newer]')");
  await activity.click('#operationsNavigation [data-page=options]');
  await activity.click('#optionTabs [data-dashboard=location]');
  await activity.wait("document.querySelector('[data-option-id=\"3\"]')");
  await activity.click('[data-option-id="3"]');
  await activity.run("document.querySelector('#optionManager input[name=label]').value = 'Unsaved synthetic option'");
  await reload(activity, "document.querySelector('#optionManager')?.dataset.editorOpen && document.querySelector('#optionManager input[name=label]').value === 'Synthetic Building B'");
  assert(await activity.run("!sessionStorage.getItem('dispatch.navigation.v1:/').includes('Unsaved synthetic option')"));
  await activity.run("sessionStorage.setItem('fixture-reload','records-missing')");
  await reload(activity, screenIs('options') + " && document.querySelector('#optionList').children.length > 0");
  assert(await activity.run("!document.querySelector('#optionManager').dataset.editorOpen && !document.querySelector('[data-option-id=\"3\"]')"));
  await activity.run("sessionStorage.setItem('fixture-reload','records')");
  await reload(activity, screenIs('options'));
  await activity.click('#operationsNavigation [data-page=audit]');
  await activity.wait("document.querySelector('#auditRecords .audit-jump')");
  await activity.click('#auditRecords .audit-jump');
  await activity.run("sessionStorage.setItem('fixture-reload','downgrade')");
  await reload(activity, screenIs('details'));
  assert(await activity.run("document.querySelector('[data-page=audit]').hidden && !document.activeElement.closest('#auditPanel')"));
  console.log('PASS expanded Activity and history pagination, Audit section and downgrade, and Configuration item and missing-item fallback');
  for(const t of tabs) assert.deepEqual(t.errors,[]);
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(()=>{
  for(const t of tabs)t.close();
  if(browser)browser.kill();
  server.closeAllConnections();
  server.close();
});
