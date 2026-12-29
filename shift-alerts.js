import {canReceive} from './notifications.js';

const hour = 3600000;
const timeZone='America/Indiana/Indianapolis';
const clock=new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'numeric',day:'numeric',hour:'numeric',hourCycle:'h23'});
function wallHour(t) {
  const parts=Object.fromEntries(clock.formatToParts(t).map(part=>[part.type,Number(part.value)]));
  return Date.UTC(parts.year,parts.month-1,parts.day,parts.hour);
}
// Site boundaries are whole hours and never occur during the DST transition.
function instant(wall) {
  const estimate=wall+5*hour;
  return estimate+wall-wallHour(estimate);
}
export function periods(now) {
  const base=Math.floor((wallHour(now)/hour-6)/8)*8+6;
  return [-1,0,1].map(offset=>{
    const start=(base+8*offset)*hour;
    const from=instant(start),until=instant(start+8*hour);
    const index=[6,14,22].indexOf(new Date(start).getUTCHours());
    return {start:+from,end:+until,label:['Morning Shift','Afternoon Shift','Night Shift'][index],name:['1st Shift','2nd Shift','3rd Shift'][index],
      time:['6:00 AM – 2:00 PM','2:00 PM – 10:00 PM','10:00 PM – 6:00 AM'][index],
      eligible:now>=+from-hour && now<+until};
  });
}
export function shouldAsk(state,now,requestOrClaim,enabled) {
  return Boolean(requestOrClaim && enabled && !(state.end>now) && !(state.pause>now));
}

// A transport activity alone (even with a coverage note) is not a dispatch request.
// Match the server's request-kind classification and exclude statements.
export function isShiftTrigger(name,args={}) {
  return name==='update_dispatch_slot' && args.p_operation==='claim' ||
    name==='create_job' && args.p_view==='post' && !args.isStatement ||
    name==='start_transport' && (args.p_driver===true || args.p_patrol===true) ||
    name==='request_driver_assistance' || name==='request_supervisor_support' ||
    name==='officer_request_action' && args.p_action==='supervisor';
}
export function shiftAlerts(get,user,alerts,rpc,key) {
  const dialog=get('shiftDialog'), device=get('deviceAlerts'), status=get('deviceStatus');
  const optOut=get('shiftOptOut');
  const types=['requests','messages'];
  const selected=()=>types.map(type=>!!user() && alerts.enabled(user(),type));
  const any=()=>selected().some(Boolean);
  const id=()=> 'dispatch-shift:'+user().id+':'+user().session_id;
  const pref=()=> 'dispatch-device:'+user().id;
  function state() {
    try {return JSON.parse(localStorage.getItem(id())) || {};} catch {return {};}
  }
  function active() {if (!user()) return 0; const s=state(); return s.since>0 && s.since<=Date.now() && s.end>Date.now()?s.since:0;}
  const endTime=t=>new Date(t).toLocaleTimeString('en-US',{timeZone,hour:'numeric',minute:'2-digit'});
  const day=new Intl.DateTimeFormat('en-US',{timeZone,dateStyle:'short'});
  const expiry=t=>(day.format(t)===day.format(Date.now())?'today':'tomorrow')+' at '+endTime(t);
  const format=t=>new Date(t).toLocaleString('en-US',{timeZone,weekday:'short',hour:'numeric',minute:'2-digit'});
  let offeredTo, loaded, index, options, previous, optOutShift;
  function render() {
    if (!user()) return;
    const on=active();
    get('shiftStatusCard').dataset.active=String(Boolean(on));
    get('shiftStatus').textContent=on?'Shift alerts are on':'Shift alerts are off';
    get('shiftStatusDetail').textContent=on?'Expires '+expiry(state().end):
      'You are asked each shift, after you claim or send a request.';
    get('shiftAction').hidden=!on;
    for (const input of get('notificationControls').querySelectorAll('input'))
      input.parentElement.hidden=!canReceive(user(),input.value);
    try {device.checked=localStorage.getItem(pref())==='yes';} catch {device.checked=false;}
    // Compatibility release: retain the device preference and permit revocation.
    // The existing four-argument API cannot enforce a shift expiration.
    device.disabled=!device.checked;
    status.textContent=device.checked
      ? 'Background delivery is unconfirmed. Uncheck to turn it off. You cannot re-enable it here yet.'
      : 'New background alerts are unavailable. Keep Dispatch Hub open for shift alerts.';
  }
  function revoke() {
    turnOff().catch(()=>{status.textContent='Could not confirm removal. Block alerts in browser settings to stop them on this device.';});
  }
  async function turnOff() {
    if(!user() || !navigator.serviceWorker) return;
    const account=id();
    const reg=await navigator.serviceWorker.getRegistration('./');
    const sub=await reg?.pushManager?.getSubscription();
    if(sub && user() && id()===account) await remove(sub);
  }
  async function remove(sub) {
    const result=await Promise.allSettled([sub.unsubscribe(),rpc('remove_dispatch_push',
      {p_session:user().session_id,p_endpoint:sub.endpoint})]);
    if(result[0].value!==true && !result[1].value?.data) throw Error();
  }
  function save(value) {
    try {localStorage.setItem(id(),JSON.stringify(value));}
    catch {get('shiftExpiry').textContent=status.textContent='Could not save your choice. Check browser storage.';return false;}
    dialog.close();
    if(!active()) alerts.reset(user());
    previous=JSON.stringify([active(),...selected()]);
    render();
    if (!active()) revoke();
    return true;
  }
  function show() {
    const item=options[index];
    get('shiftName').textContent=item.name.toLowerCase();
    get('shiftTime').textContent=item.time.replaceAll(':00','').replace(' – ',' to ')+' ET';
    get('shiftExpiry').textContent=item.eligible?'Alerts stop at '+endTime(item.end)+'.':
      item.end<=Date.now()?'This shift has ended.':'Registration opens '+format(item.start-hour)+'.';
    get('shiftYes').disabled=!item.eligible;
    get('shiftBack').disabled=index===0;
    get('shiftNext').disabled=index===2;
  }
  function ask() {
    if(!user() || dialog.open || optOut.open) return;
    const now=Date.now(),s=state();
    if(!shouldAsk(s,now,true,any())) return;
    offeredTo=id();
    options=periods(now);
    const renew=s.since>0 && s.since<s.end && s.end===options[1].start;
    dialog.dataset.renew=String(renew);
    get('shiftBack').hidden=get('shiftNext').hidden=renew;
    index=!renew && options[2].eligible?2:1;
    get('shiftHeading').textContent=renew?'Keep alerts on for this shift?':'Get alerts for this shift?';
    get('shiftQuestion').textContent=renew
      ? 'Your last shift has ended, so its alerts stopped.'
      : 'Alerts run until the end of the shift you choose, then stop on their own.';
    show();
    dialog.showModal();
  }
  get('shiftBack').onclick=()=>{index--;show();};
  get('shiftNext').onclick=()=>{index++;show();};
  get('shiftYes').onclick=()=>{
    const now=Date.now(),item=options[index];
    if(!dialog.open || !user() || offeredTo!==id() || !any() || !shouldAsk(state(),now,true,true) || !item.eligible || now>=options[1].end || now<item.start-hour || now>=item.end) {dialog.close();render();return;}
    save({since:now,end:item.end});
  };
  get('shiftNo').onclick=()=>{
    if (!dialog.open || !user() || offeredTo!==id() || active()) return dialog.close();
    save({...state(),pause:Date.now()+900000});
  };
  dialog.oncancel=e=>{e.preventDefault();get('shiftNo').click();};
  function sameActiveShift() {
    if(!optOutShift || !user() || id()!==optOutShift.account || !active()) return false;
    const {since,end}=state();
    return since===optOutShift.since && end===optOutShift.end;
  }
  get('shiftAction').onclick=()=>{
    if(!user() || !active() || optOut.open) return;
    const {since,end}=state();
    const shift=periods(end-1)[1];
    if(shift.end!==end) return;
    optOutShift={account:id(),since,end};
    get('shiftOptOutTime').textContent=shift.label+' · '+shift.time+' Eastern time';
    optOut.showModal();
  };
  get('shiftOptOutConfirm').onclick=()=>{
    if(!optOut.open) return;
    const end=sameActiveShift()?optOutShift.end:0;
    optOut.close();
    if(end && save({pause:end})) get('shiftStatus').focus();
  };
  device.onchange=async()=>{
    if(!user() || device.checked) return render();
    const account=id();
    device.disabled=true;
    try {
      localStorage.setItem(pref(),'no');
      render();
      await turnOff();
    } catch {
      if(user() && id()===account) {
        render();
        status.textContent='Could not confirm removal. Block alerts in browser settings to stop them on this device.';
      }
    }
  };
  function tick() {
    if(!user() || loaded!==id()) return;
    if(active()) {
      const detail='Expires '+expiry(state().end);
      if(get('shiftStatusDetail').textContent!==detail) get('shiftStatusDetail').textContent=detail;
    }
    const current=JSON.stringify([active(),...selected()]);
    if(current!==previous) {
      const prior=previous && JSON.parse(previous);
      if(previous && !active()) alerts.reset(user());
      previous=current;
      render();
      if(active() && !any()) save({});
      else if(prior && ((prior[0] && !active()) || selected().some((on,i)=>prior[i+1] && !on))) revoke();
      if(!any()) dialog.close();
    }
    if(optOut.open && !sameActiveShift()) optOut.close();
    if(dialog.open) {
      const now=Date.now();
      if(offeredTo!==id() || !shouldAsk(state(),now,true,any()) || now>=options[1].end) dialog.close();
      else if (!options[2].eligible && now>=options[2].start-hour) {
        options[2].eligible=true;
        show();
      }
    }
  }
  setInterval(tick,1000);
  return {active,render,turnOff,requestOrClaim:ask,reset(){loaded=previous=null;optOutShift=undefined;optOut.close();dialog.close();status.textContent='';},
    async load(){
      if(loaded===id()) return;
      const account=loaded=id();
      await alerts.render();
      if(!user() || loaded!==account) return;
      tick();
    }};
}
