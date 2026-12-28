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
  globals(t,{setInterval:()=>0,localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},isSecureContext:true,window:{PushManager:{},Notification:{}},Notification:{get permission(){return permission;},async requestPermission(){prompts++;return permission=permission==='denied'?'denied':'granted';}},
    navigator:{serviceWorker:{ready:Promise.resolve(registration),async register(){registers++;return registration;},async getRegistration(){return registration;}}}});
  const rpc=async (name,args)=>{
    calls.push([name,args]);
    if(name==='save_dispatch_push') return {data:null};
    if(name==='remove_dispatch_push') return {data:true};
    assert.fail(name);
  };
  for(const id of ['shiftDialog','shiftOptOut','shiftStatusCard','notificationControls','deviceWalkthrough','setupHelp']) Object.assign(get(id),{
    dataset:{},querySelectorAll:()=>[],querySelector:()=>({scrollTop:0}),setAttribute(){},showModal(){this.open=true;},close(){this.open=false;}
  });
  for(const id of ['shiftStatus','deviceAlerts','deviceSlideTitle1','deviceSlideTitle2','deviceSlideTitle3','setupTitle']) {
    Object.assign(get(id),{id,focus(){},getClientRects:()=>[{}]});
  }
  const alerts={enabled:(_,type)=>type==='messages',render:async()=>{},reset(){}};
  const push=shiftAlerts(get,()=>user,alerts,rpc,publicKey);
  return {get,push,calls,store,counts:()=>({registers,subscribes,prompts}),setPermission:p=>permission=p};
}

const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('unconfigured device delivery is disabled and never prompts',async t=>{
  const f=pushFixture(t,''); await f.push.load();
  assert.deepEqual(f.counts(),{registers:0,subscribes:0,prompts:0});
  assert(f.get('deviceAlerts').disabled); assert.equal(f.calls.length,0);
});

test('confirmed opt-out stops delivery for one shift and the next shift needs fresh consent',async t=>{
  let now=Date.parse('2026-12-25T10:00:00-05:00');
  t.mock.method(Date,'now',()=>now);
  const f=pushFixture(t); await f.push.load();
  const device=f.get('deviceAlerts');
  device.checked=true;
  device.onchange();
  assert(f.get('deviceWalkthrough').open);
  assert.equal(device.checked,false);
  await f.get('deviceSetupAllow').onclick();
  assert.equal(f.counts().prompts,0);
  f.get('deviceWalkthroughNext').onclick();
  f.get('deviceWalkthroughNext').onclick();
  f.get('deviceWalkthroughSetup').onclick();
  await f.get('deviceSetupAllow').onclick();
  await flush();
  assert.deepEqual(f.counts(),{registers:0,subscribes:0,prompts:1});
  f.push.requestOrClaim(); f.get('shiftYes').onclick(); await flush();
  assert.deepEqual(f.counts(),{registers:1,subscribes:1,prompts:1});
  const shifts=periods(Date.now());
  assert.deepEqual(f.calls.map(([name,args])=>[name,args.p_requests,args.p_messages,args.p_end]),
    [['save_dispatch_push',false,true,new Date(shifts[2].eligible?shifts[2].end:shifts[1].end).toISOString()]]);
  const end=shifts[1].end;
  const key='dispatch-shift:fixture:fixture-session';
  f.get('shiftAction').onclick();
  assert(f.get('shiftOptOut').open);
  assert.equal(f.get('shiftOptOutTime').textContent,'Morning Shift · 6:00 AM – 2:00 PM Eastern time');
  assert(f.push.active());
  f.get('shiftOptOut').close();
  f.get('shiftOptOutConfirm').onclick(); await flush();
  assert(f.push.active());
  assert.equal(f.calls.length,1);

  f.get('shiftAction').onclick();
  f.get('shiftOptOutConfirm').onclick(); await flush();
  assert.equal(f.calls.at(-1)[0],'remove_dispatch_push');
  assert.equal(f.push.active(),0);
  assert.equal(JSON.parse(f.store.get(key)).pause,end);
  assert.equal(f.store.get('dispatch-device:fixture'),'yes');

  now+=20*60000;
  f.push.requestOrClaim();
  assert(!f.get('shiftDialog').open);
  now=end+1;
  assert.equal(f.push.active(),0);
  f.push.requestOrClaim();
  assert(f.get('shiftDialog').open);
  assert.equal(f.calls.length,2);
  f.get('shiftYes').onclick(); await flush();
  assert.equal(f.calls.at(-1)[0],'save_dispatch_push');
  assert(f.push.active());
});

test('a confirmation left open past the shift boundary cannot stop a new shift',async t=>{
  let now=Date.parse('2026-12-25T13:55:00-05:00');
  t.mock.method(Date,'now',()=>now);
  const f=pushFixture(t); await f.push.load();
  const current=periods(now)[1];
  const key='dispatch-shift:fixture:fixture-session';
  f.store.set(key,JSON.stringify({since:now,end:current.end}));
  f.get('shiftAction').onclick();
  now=current.end+1;
  const replacement=JSON.stringify({since:now,end:periods(now)[1].end});
  f.store.set(key,replacement);
  f.get('shiftOptOutConfirm').onclick();
  assert(!f.get('shiftOptOut').open);
  assert.equal(f.store.get(key),replacement);
  assert(f.push.active());
});

test('permission denied cannot create a subscription even with active consent',async t=>{
  const f=pushFixture(t); await f.push.load(); f.setPermission('denied');
  f.push.render();
  assert.match(f.get('deviceStatus').textContent,/permission is blocked/);
  f.setPermission('default'); f.push.render();
  assert.equal(f.get('deviceStatus').textContent,'');
  f.setPermission('denied');
  f.get('deviceAlerts').checked=true;
  f.get('deviceAlerts').onchange();
  f.get('deviceWalkthroughNext').onclick();
  f.get('deviceWalkthroughNext').onclick();
  f.get('deviceWalkthroughSetup').onclick();
  await f.get('deviceSetupAllow').onclick();
  f.push.requestOrClaim(); f.get('shiftYes').onclick(); await flush();
  assert.equal(f.counts().subscribes,0); assert.equal(f.calls.length,0);
});

test('a permission answer after session reset cannot enable device alerts',async t=>{
  const f=pushFixture(t); await f.push.load();
  let answer;
  t.mock.method(Notification,'requestPermission',()=>new Promise(resolve=>{answer=resolve;}));
  f.get('deviceAlerts').checked=true;
  f.get('deviceAlerts').onchange();
  f.get('deviceWalkthroughNext').onclick();
  f.get('deviceWalkthroughNext').onclick();
  f.get('deviceWalkthroughSetup').onclick();
  const confirmation=f.get('deviceSetupAllow').onclick();
  f.push.reset();
  answer('granted');
  await confirmation;
  assert.equal(f.store.get('dispatch-device:fixture'),undefined);
  assert.equal(f.calls.length,0);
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
  assert.deepEqual(result,{claimed:5,sent:1,skipped:2,expired:1,failed:0});
  assert.equal(sent.length,2); assert.deepEqual(Object.keys(sent[0][1]).sort(),['expires','tag','type']);
  assert.equal(calls.at(-1)[0],'expire_dispatch_push');
  for(const url of ['http://fcm.googleapis.com/fcm/send/1','https://fcm.googleapis.com.evil.invalid/x','https://user@fcm.googleapis.com/x','https://fcm.googleapis.com:8080/x','https://localhost/x']) assert.equal(safeEndpoint(url),false);
});

test('worker uses only generic known payload types and reopens app when closed',async()=>{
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
  handlers.notificationclick({notification:{close(){}},waitUntil:p=>done=p}); await done;
  assert.deepEqual(opened,['https://synthetic.invalid/app/index.html']);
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
