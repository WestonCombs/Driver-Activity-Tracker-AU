import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {canReceive} from '../notifications.js';
import {setupUnreadBadge, setupAlertSound} from '../notification-extras.js';
import {shiftAlerts, periods} from '../shift-alerts.js';
import {runPushCycle, safeEndpoint} from '../push-sender/sender.mjs';

function globals(t, values) {
  for (const [key,value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>previous ? Object.defineProperty(globalThis,key,previous) : delete globalThis[key]);
  }
}
function nodes() {
  const map = new Map();
  return id => {
    if (!map.has(id)) {
      const classes = new Set();
      map.set(id,{hidden:true,checked:false,disabled:false,textContent:'',attrs:{},classList:classes,
        setAttribute(name,value){this.attrs[name]=value;}});
      classes.remove = classes.delete.bind(classes);
    }
    return map.get(id);
  };
}

test('supervisor can opt into requests and conversations; officer only conversations', ()=>{
  const supervisor={role:'supervisor',roles:['supervisor','post','driver','patrol']};
  assert.equal(canReceive(supervisor,'requests'),true);
  assert.equal(canReceive(supervisor,'messages'),true);
  assert.equal(canReceive({role:'post',roles:['post']},'requests'),false);
  assert.equal(canReceive({role:'post',roles:['post']},'messages'),true);
});

test('unread badge uses actual count, caps above 20, pulses only on increases and resets account state', ()=>{
  const get=nodes(), badge=setupUnreadBadge(get), element=get('messengerUnreadBadge');
  badge.set(0); assert.equal(element.hidden,true);
  badge.set(20); assert.equal(element.textContent,'20'); assert(element.classList.has('pulse'));
  element.classList.delete('pulse'); badge.set(20); assert(!element.classList.has('pulse'));
  badge.set(21); assert.equal(element.textContent,'20+'); assert(element.classList.has('pulse'));
  assert.match(get('messengerLaunch').attrs['aria-label'],/21 unread/);
  element.classList.delete('pulse'); badge.set(1); assert.equal(element.textContent,'1'); assert(!element.classList.has('pulse'));
  badge.set(0); assert(element.hidden);
  badge.set('junk'); assert(element.hidden);
  badge.reset(); badge.set(4); assert(!element.classList.has('pulse'));
});

test('in-app sound defaults off, unlocks after opt-in, and stops immediately after opt-out or account switch', t=>{
  const get=nodes(), store=new Map(); let starts=0;
  const user={id:'synthetic'}, other={id:'another'}; let active=user;
  const gain={gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}};
  class AudioContext {
    state='running'; currentTime=1; destination={};
    createOscillator(){return {frequency:{},connect(){return gain;},start(){starts++;},stop(){}};}
    createGain(){return gain;}
  }
  globals(t,{window:{AudioContext,addEventListener(){}},localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}});
  const sound=setupAlertSound({get,currentUser:()=>active});
  sound.render(); sound.play(user); assert.equal(starts,0);
  get('notificationSound').checked=true; get('notificationSound').onchange(); sound.play(user); assert.equal(starts,1);
  active=other; sound.play(user); assert.equal(starts,1);
  active=user; get('notificationSound').checked=false; get('notificationSound').onchange(); sound.play(user); assert.equal(starts,1);
});

function pushFixture(t, publicKey='fixture-only') {
  const get=nodes(), calls=[];
  const user={id:'fixture',session_id:'fixture-session',role:'supervisor',roles:['supervisor']};
  let subscription, permission='default', registers=0, subscribes=0, prompts=0;
  const sub={endpoint:'https://fcm.googleapis.com/fcm/send/synthetic',toJSON(){return {endpoint:this.endpoint,keys:{p256dh:'synthetic',auth:'synthetic'}};},async unsubscribe(){subscription=null;return true;}};
  const registration={pushManager:{async getSubscription(){return subscription;},async subscribe(options){assert.equal(options.userVisibleOnly,true);subscribes++;return subscription=sub;}}};
  const store=new Map();
  globals(t,{document:{createElement:()=>({}),addEventListener(){}},setInterval:()=>0,localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},isSecureContext:true,window:{PushManager:{},Notification:{}},Notification:{get permission(){return permission;},async requestPermission(){prompts++;return permission=permission==='denied'?'denied':'granted';}},
    navigator:{serviceWorker:{ready:Promise.resolve(registration),async register(){registers++;return registration;},async getRegistration(){return registration;}}}});
  const rpc=async (name,args)=>{
    if(['my_shift_status','report_shift_alerts','stop_shift_alerts'].includes(name))return {data:{id:'device',devices:[]}};
    calls.push([name,args]);
    if(name==='save_dispatch_push') return {data:null};
    if(name==='remove_dispatch_push') return {data:true};
    assert.fail(name);
  };
  for(const id of ['shiftDialog','shiftStatusCard','notificationControls']) Object.assign(get(id),{
    dataset:{},querySelectorAll:()=>[],showModal(){this.open=true;},close(){this.open=false;}
  });
  const alerts={enabled:(_,type)=>type==='messages',render:async()=>{},reset(){}};
  Object.assign(get('shiftResult'),{showModal(){this.open=true;},close(){this.open=false;}});
  get('resultHeading').focus=()=>{};
  Object.assign(get('resultActions'),{replaceChildren(){this.buttons=[];},append(b){this.buttons.push(b);}});
  const push=shiftAlerts(get,()=>user,alerts,rpc,publicKey);
  return {get,push,calls,counts:()=>({registers,subscribes,prompts}),setPermission:p=>permission=p};
}

const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('unconfigured device delivery is disabled and never prompts',async t=>{
  const f=pushFixture(t,''); await f.push.load();
  assert.deepEqual(f.counts(),{registers:0,subscribes:0,prompts:0});
  assert(f.get('deviceAlerts').disabled); assert.equal(f.calls.length,0);
});

test('permission alone never enrolls, shift approval saves types and expiry, stop unsubscribes',async t=>{
  const f=pushFixture(t); await f.push.load();
  f.push.requestOrClaim();
  f.get('shiftPhone').checked=true;
  await f.get('shiftYes').onclick();
  assert.deepEqual(f.counts(),{registers:0,subscribes:0,prompts:0});
  assert.equal(f.get('resultHeading').textContent,'Get alerts when the app is closed');
  f.get('resultActions').buttons[0].onclick();await flush();
  assert.deepEqual(f.counts(),{registers:1,subscribes:1,prompts:1});
  const shifts=periods(Date.now());
  assert.deepEqual(f.calls.map(([name,args])=>[name,args.p_requests,args.p_messages,args.p_end]),
    [['save_dispatch_push',false,true,new Date(shifts[2].eligible?shifts[2].end:shifts[1].end).toISOString()]]);
  await f.push.turnOff();
  assert.equal(f.calls.at(-1)[0],'remove_dispatch_push');
});

test('permission denied cannot create a subscription even with active consent',async t=>{
  const f=pushFixture(t); await f.push.load(); f.setPermission('denied');
  f.get('deviceAlerts').checked=true; await f.get('deviceAlerts').onchange();
  f.push.requestOrClaim(); f.get('shiftPhone').checked=true;await f.get('shiftYes').onclick(); await flush();
  assert.equal(f.get('resultHeading').textContent,'Notifications are blocked');
  assert.equal(f.counts().subscribes,0); assert.equal(f.calls.length,0);
});

const delivery={expires:Date.now()+3600000,endpoint:'https://fcm.googleapis.com/fcm/send/synthetic',user_id:'11111111-1111-1111-1111-111111111111',keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}};
test('sender rechecks eligibility, groups notifications, skips unsafe endpoints, and removes expired subscriptions',async()=>{
  const calls=[], sent=[];
  const claimed=[{subscription_id:1,kind:'messages',event_id:'read'}, {subscription_id:1,kind:'messages',event_id:'fresh'},
    {subscription_id:2,kind:'requests',event_id:'revoked'}, {subscription_id:3,kind:'requests',event_id:'unsafe'},
    {subscription_id:4,kind:'requests',event_id:'expired'}];
  const rpc=async (name,args)=>{
    calls.push([name,args]);
    if(name==='claim_dispatch_push') return claimed;
    if(name==='expire_dispatch_push') return null;
    if(['read','revoked'].includes(args.p_event)) return null;
    if(args.p_event==='unsafe') return {...delivery,endpoint:'https://127.0.0.1/private'};
    if(args.p_event==='expired') return {...delivery,endpoint:'https://fcm.googleapis.com/fcm/send/expired'};
    return delivery;
  };
  const result=await runPushCycle({rpc,send:async(sub,data,options)=>{
    assert.equal(options.TTL,60); sent.push([sub,JSON.parse(data)]);
    if(sub.endpoint.endsWith('expired')) throw Object.assign(new Error('synthetic expired'),{statusCode:410});
  }});
  assert.deepEqual(result,{claimed:5,sent:1,skipped:3,expired:1,failed:0});
  assert.equal(sent.length,2); assert.deepEqual(Object.keys(sent[0][1]).sort(),['expires','tag','type']);
  assert.equal(calls.at(-1)[0],'expire_dispatch_push');
  for(const url of ['http://fcm.googleapis.com/fcm/send/1','https://fcm.googleapis.com.evil.invalid/x','https://user@fcm.googleapis.com/x','https://fcm.googleapis.com:8080/x','https://localhost/x']) assert.equal(safeEndpoint(url),false);
});

test('worker falls back for older payloads and reopens app when closed',async()=>{
  const handlers={},shown=[],opened=[];
  const self={addEventListener:(name,fn)=>handlers[name]=fn, registration:{scope:'https://synthetic.invalid/app/',showNotification:async(...args)=>shown.push(args)},
    clients:{matchAll:async()=>[],openWindow:async url=>opened.push(url)}};
  vm.runInNewContext(await readFile(new URL('../notification-worker.js',import.meta.url),'utf8'),{self,URL});
  let done;
  const push=data=>{handlers.push({data:{json:()=>data},waitUntil:p=>done=p});return done;};
  await push({expires:Date.now()-1,type:'messages',tag:'dispatch-messages:'+delivery.user_id});
  assert.equal(shown.length,0);
  await push({expires:delivery.expires,type:'messages',tag:'dispatch-messages:'+delivery.user_id,text:'private content'});
  assert.equal(shown.length,1); assert.equal(shown[0][1].body,'There is new activity in a job conversation.');
  await push({type:'unknown',tag:'x'}); assert.equal(shown.length,1);
  await push({expires:delivery.expires,type:'requests',report:true,tag:'dispatch-requests:'+delivery.user_id,text:'do not display'});
  assert.equal(shown[1][1].body,'A new report is available in the activity log.');
  assert.deepEqual({...shown[1][1].data},{category:'reports'});
  handlers.notificationclick({notification:{data:shown[0][1].data,close(){}},waitUntil:p=>done=p}); await done;
  assert.deepEqual(opened,['https://synthetic.invalid/app/?alert=messages']);
});

test('migration contains protected push RPCs, supervisor recipient/escallation and unbounded unread count',async()=>{
  const sql=await readFile(new URL('../supabase/supervisor-and-background-alerts.sql',import.meta.url),'utf8');
  assert.match(sql,/a\.role='supervisor' and j\.dispatch_role='supervisor' and j\.supervisor is null/);
  assert.match(sql,/coalesce\(j\.supervisor_requested_at,j\.created_at\)/);
  assert.match(sql,/p_user=j\.supervisor/);
  assert.match(sql,/c\.sent_from_communicate and not c\.private/);
  assert.match(sql,/c\.id>coalesce\(r\.through_id,0\)/);
  assert.match(sql,/messages','-infinity'::timestamptz/);
  assert.match(sql,/grant execute on function public\.claim_dispatch_push\(\).*to service_role/);
  assert.match(sql,/on conflict do nothing/);
  assert.match(sql,/'comment_id',c\.id/);
});
test('report push is distinct from requests and contains no report details',async()=>{
  const packets=[];
  const rpc=async name=>name==='claim_dispatch_push'
    ? ['1:123','report:2','report:3'].map(event_id=>({subscription_id:1,kind:'requests',event_id})) : delivery;
  await runPushCycle({rpc,send:async(_,data)=>packets.push(JSON.parse(data))});
  assert.equal(packets.length,3);
  assert.equal(packets[1].report,true);
  assert.equal(packets[1].event_id,undefined);
  const sql=await readFile(new URL('../supabase/report-alerts.sql',import.meta.url),'utf8');
  assert.match(sql,/p_type='requests' and a.role='supervisor' and j.is_statement/);
  assert.match(sql,/j.created_at between p_after and now\(\)/);
});

test('radio alerts preserve each job on one phone and only forward display fields',async()=>{
  const packets=[],handlers={},shown=[];
  const self={addEventListener:(n,cb)=>handlers[n]=cb,registration:{showNotification:async(...args)=>shown.push(args)}};
  vm.runInNewContext(await readFile(new URL('../notification-worker.js',import.meta.url),'utf8'),{self,URL});
  await runPushCycle({rpc:async(name,args)=>name==='claim_dispatch_push'?
    ['12','13'].map(id=>({subscription_id:1,kind:'requests',event_id:id+':123'})):
    {...delivery,radio:{job:args.p_event.split(':')[0],title:'🚗 DRIVER REQUEST',body:'BREAK RELIEF | NORTH GATE',notes:'excluded'}},
    send:async(_,data)=>packets.push(JSON.parse(data))});
  assert.equal(packets.length,2);
  for(const packet of packets){
    assert.equal(packet.radio.notes,undefined);
    let done;handlers.push({data:{json:()=>packet},waitUntil:p=>done=p});await done;
  }
  assert.equal(shown[0][0],'🚗 DRIVER REQUEST');
  assert.equal(shown[0][1].body,'BREAK RELIEF | NORTH GATE');
  assert.notEqual(shown[0][1].tag,shown[1][1].tag);
});

test('message taps carry the exact job across warm and cold starts, with independent driver transitions',async()=>{
  const handlers={},shown=[],opened=[],posted=[];
  let windows=[];
  const self={addEventListener:(n,cb)=>handlers[n]=cb,registration:{scope:'https://synthetic.invalid/app/',showNotification:async(...args)=>shown.push(args)},
    clients:{matchAll:async()=>windows,openWindow:async url=>opened.push(url)}};
  vm.runInNewContext(await readFile(new URL('../notification-worker.js',import.meta.url),'utf8'),{self,URL});
  const fire=async(name,event)=>{let pending;handlers[name]({...event,waitUntil:p=>pending=p});await pending;};
  await runPushCycle({
    rpc:async(name,args)=>name==='claim_dispatch_push'?
      ['88','driver:100','driver:101'].map(event_id=>({subscription_id:1,kind:'messages',event_id})):
      {...delivery,radio:{job:'39',title:args.p_event,body:'BREAK RELIEF | ACR1'}},
    send:async(_,data)=>fire('push',{data:{json:()=>JSON.parse(data)}})
  });
  assert.equal(new Set(shown.map(([,n])=>n.tag)).size,3);
  assert.equal(shown.filter(([,n])=>n.data.category==='assignment').length,2);
  const notification=shown.find(([t])=>t==='88')[1];
  assert(notification.renotify);
  const tap=()=>fire('notificationclick',{notification:{...notification,close(){}}});
  await tap();
  assert.equal(opened[0],'https://synthetic.invalid/app/?alert=messages&job=39');
  windows=[{url:'https://synthetic.invalid/app/',focus:async()=>{},postMessage:m=>posted.push({...m})}];
  await tap();
  assert.deepEqual(posted,[{alert:'messages',job:'39'}]);
});
