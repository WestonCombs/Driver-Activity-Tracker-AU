import test from 'node:test';
import assert from 'node:assert/strict';
import {periods,shouldAsk,isShiftTrigger,shiftAlerts} from '../shift-alerts.js';
const time=stamp=>Date.parse('2026-12-25T'+stamp+':00-05:00');
test('registration opens one hour early and stops exactly at the boundary',()=>{
  assert.equal(periods(time('04:59'))[2].eligible,false);
  assert.equal(periods(time('05:00'))[2].eligible,true);
  assert.equal(periods(time('13:59'))[1].end,time('14:00'));
  assert.equal(periods(time('14:00'))[0].eligible,false);
  assert.equal(periods(time('21:00'))[2].eligible,true);
});
test('only a submission or claim triggers automatic initial consent or renewal; cooldown lasts fifteen minutes',()=>{
  const end=time('14:00'),pause=end+900000;
  assert.equal(shouldAsk({},end,false,true),false);
  assert.equal(shouldAsk({},end,true,true),true);
  assert.equal(shouldAsk({end:time('06:00')},end,false,true),false);
  assert.equal(shouldAsk({},end,true,false),true);
  assert.equal(shouldAsk({end},end-1,true,true),false);
  assert.equal(shouldAsk({end},end,false,true),false);
  assert.equal(shouldAsk({end},end,true,true),true);
  assert.equal(shouldAsk({end,pause},pause-1,true,true),false);
  assert.equal(shouldAsk({end,pause},pause,true,true),true);
});
test('classifies only dispatch request submissions and claims, excluding ordinary activities, statements or revocations',()=>{
  const cases=[
    ['create_job',{p_view:'post'},true], ['create_job',{p_view:'post',isStatement:true},false],
    ['create_job',{p_view:'driver'},false], ['create_job',{p_view:'patrol'},false],
    ['start_supervisor_activity',{},false], ['start_transport',{p_driver:false,p_patrol:false,p_cover:true},false],
    ['start_transport',{p_driver:true,p_patrol:false},true], ['start_transport',{p_driver:false,p_patrol:true},true],
    ['request_driver_assistance',{},true], ['request_supervisor_support',{p_role:'driver'},true],
    ['officer_request_action',{p_action:'supervisor'},true], ['officer_request_action',{p_action:'revoke'},false],
    ['update_dispatch_slot',{p_operation:'claim',p_role:'driver'},true],
    ['update_dispatch_slot',{p_operation:'claim',p_role:'supervisor'},true],
    ['update_dispatch_slot',{p_operation:'drop'},false], ['send_dispatch_message',{},false],
    ['record_shift_presence',{},false]
  ];
  for(const [name,args,expected] of cases) assert.equal(isShiftTrigger(name,args),expected,name+JSON.stringify(args));
});
test('loading, polling, and shift expiry never open a consent dialog; successful requests and claims do',async t=>{
  const nodes=new Map(), storage=new Map();
  const get=id=>{
    if(!nodes.has(id)) nodes.set(id,{open:false,focus(){},setAttribute(){},replaceChildren(){},append(){},dataset:{},querySelectorAll:()=>[],showModal(){this.open=true;},close(){this.open=false;}});
    return nodes.get(id);
  };
  const user={id:'fixture',session_id:'fixture-session',role:'driver',roles:['driver']};
  const alerts={enabled:(_,type)=>type==='requests',render:async()=>{},reset:()=>{}};
  let tick, now=time('12:00');
  const originalNow=Date.now;
  Date.now=()=>now;
  t.after(()=>{Date.now=originalNow;});
  const globals={localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
    document:{createElement:()=>({append(){}}),addEventListener(){}},setInterval:(fn,ms)=>{if(ms===1000)tick=fn;return 0;}};
  for(const [name,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
  }
  const ui=shiftAlerts(get,()=>user,alerts,async name=>{assert.notEqual(name,'check_in_shift');return {data:{devices:[],id:'test'}};},'');
  await ui.load(); tick(); assert.equal(get('shiftDialog').open,false);
  ui.requestOrClaim(); assert.equal(get('shiftDialog').open,true);
  await get('shiftYes').onclick(); assert(ui.active()); assert(!get('shiftDialog').open);
  now=time('14:00'); tick(); assert(!ui.active()); assert(!get('shiftDialog').open);
  ui.reset(); await ui.load(); assert(!get('shiftDialog').open);
  ui.requestOrClaim(); assert(get('shiftDialog').open); assert.equal(get('shiftHeading').textContent,'Keep alerts on for this shift?');
  get('shiftNo').onclick(); ui.requestOrClaim(); assert(!get('shiftDialog').open);

  now+=899999; ui.requestOrClaim(); assert(!get('shiftDialog').open);
  now++; tick(); assert(!get('shiftDialog').open);
  ui.requestOrClaim(); assert(get('shiftDialog').open);
  await get('shiftYes').onclick(); assert(ui.active());
  get('shiftAction').onclick();assert(ui.active());
  get('shiftOptOutConfirm').onclick();assert(!ui.active());
  await new Promise(resolve=>setImmediate(resolve));
  get('shiftResult').close();
  now=time('21:00');ui.requestOrClaim();assert(!get('shiftDialog').open);
  now=time('22:00');alerts.enabled=()=>false;
  ui.requestOrClaim();assert(get('shiftDialog').open);assert(get('shiftYes').disabled);
  assert(!get('shiftMessages').checked&&!get('shiftRequests').checked);
});
test('overnight uses Eastern time across daylight saving transitions',()=>{
  for(const [date,hours] of [['2026-03-08',7],['2026-11-01',9]]) {
    const shift=periods(Date.parse(date+'T07:30Z'))[1];
    assert.equal(shift.name,'3rd Shift');
    assert.equal(shift.end-shift.start,hours*3600000);
  }
});

test('supervisors can start shift alerts from settings before claiming work',async t=>{
  const nodes=new Map(), storage=new Map();
  const get=id=>{
    if(!nodes.has(id)) nodes.set(id,{open:false,focus(){},setAttribute(){},replaceChildren(){},append(){},dataset:{},querySelectorAll:()=>[],showModal(){this.open=true;},close(){this.open=false;}});
    return nodes.get(id);
  };
  const user={id:'fixture',session_id:'fixture-session',role:'supervisor',roles:['supervisor']};
  const alerts={enabled:(_,type)=>type==='requests',render:async()=>{},reset:()=>{}};
  let tick, now=time('12:00');
  const originalNow=Date.now;
  Date.now=()=>now;
  t.after(()=>{Date.now=originalNow;});
  const globals={localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
    document:{createElement:()=>({append(){}}),addEventListener(){}},setInterval:(fn,ms)=>{if(ms===1000)tick=fn;return 0;}};
  for(const [name,value] of Object.entries(globals)){
    const old=Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{value,configurable:true});
    t.after(()=>old?Object.defineProperty(globalThis,name,old):delete globalThis[name]);
  }
  const ui=shiftAlerts(get,()=>user,alerts,async name=>{assert.notEqual(name,'check_in_shift');return {data:{devices:[],id:'test'}};},'');
  await ui.load(); tick(); assert.equal(get('shiftDialog').open,false);

  assert.equal(get('shiftAction').hidden,false);
  assert.equal(get('shiftAction').disabled,false);
  get('shiftAction').onclick();
  assert(get('shiftDialog').open);
  await get('shiftYes').onclick();
  assert(ui.active());
  assert.equal(get('shiftAction').textContent,'Turn off alerts');
});
