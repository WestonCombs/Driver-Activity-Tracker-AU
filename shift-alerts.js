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
    return {start:+from,end:+until,name:['1st Shift','2nd Shift','3rd Shift'][index],
      time:['6 AM – 2 PM','2 PM – 10 PM','10 PM – 6 AM'][index],
      eligible:now>=+from-hour && now<+until};
  });
}
export function shouldAsk(state,now,job,enabled) {
  if (!enabled || state.end>now || state.pause>now) return false;
  return job || !state.end || state.end<periods(now)[1].start;
}
export function shiftAlerts(get,user,alerts,rpc,key) {
  const dialog=get('shiftDialog'), device=get('deviceAlerts'), status=get('deviceStatus');
  const types=['requests','messages'];
  const selected=()=>types.map(type=>!!user() && alerts.enabled(user(),type));
  const any=()=>selected().some(Boolean);
  const id=()=> 'dispatch-shift:'+user().id+':'+user().session_id;
  const pref=()=> 'dispatch-device:'+user().id;
  function state() {
    try {return JSON.parse(localStorage.getItem(id())) || {};} catch {return {};}
  }
  function active() {const s=state(); return s.since>0 && s.since<=Date.now() && s.end>Date.now()?s.since:0;}
  const format=t=>new Date(t).toLocaleString('en-US',{timeZone,weekday:'short',hour:'numeric',minute:'2-digit'});
  let loaded, index, options, previous, sequence=Promise.resolve();
  function render() {
    if (!user()) return;
    const on=active();
    get('shiftStatusCard').dataset.active=String(Boolean(on));
    get('shiftStatus').textContent=on?'Shift notifications active':'Notifications inactive';
    get('shiftStatusDetail').textContent=on?'Expires '+format(state().end)+'.':
      'Notifications are only provided until the end of your selected shift. Enable them separately for each shift.';
    get('shiftAction').hidden=!any();
    get('shiftAction').textContent=on?'Turn Off Notifications':'Enable for this shift';
    for (const input of get('notificationControls').querySelectorAll('input'))
      input.parentElement.hidden=!canReceive(user(),input.value);
    try {device.checked=localStorage.getItem(pref())==='yes';} catch {device.checked=false;}
    device.disabled=!key || !window.PushManager || !navigator.serviceWorker || !window.Notification;
    if(device.disabled) status.textContent=key?'Device notifications unavailable here. See setup below.':'Device notifications are not configured yet.';
  }
  function sync() {
    if(!key || !navigator.serviceWorker || !user()) return;
    const account=id();
    sequence=sequence.then(async()=>{
      if(!user() || account!==id()) return;
      const [requests,messages]=selected();
      const enable=active() && device.checked && (requests||messages) && Notification.permission==='granted';
      let reg=await navigator.serviceWorker.getRegistration('./');
      if(enable) {
        await navigator.serviceWorker.register('./notification-worker.js');
        reg=await navigator.serviceWorker.ready;
      }
      if(!reg?.pushManager) return;
      let sub=await reg.pushManager.getSubscription();
      if(!user() || account!==id()) return;
      if(!enable) {
        if(sub) await remove(sub);
        return;
      }
      sub??=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
      if(!user() || account!==id() || !active()) return;
      const result=await rpc('save_dispatch_push',{p_subscription:sub.toJSON(),p_session:user().session_id,
        p_requests:requests,p_messages:messages,p_end:new Date(state().end).toISOString()});
      if(result.error) {await remove(sub);throw result.error;}
      status.textContent='';
    }).catch(()=>{status.textContent='Could not confirm device alerts. Check your connection and retry. To stop alerts, block them in browser settings.';});
  }
  async function remove(sub) {
    const result=await Promise.allSettled([sub.unsubscribe(),rpc('remove_dispatch_push',
      {p_session:user().session_id,p_endpoint:sub.endpoint})]);
    if(result[0].value!==true && !result[1].value?.data) throw Error();
  }
  function save(value) {
    try {localStorage.setItem(id(),JSON.stringify(value));}
    catch {get('shiftExpiry').textContent=status.textContent='Could not save your choice. Check browser storage.';return;}
    dialog.close();
    render();
    sync();
  }
  function show() {
    const item=options[index];
    get('shiftName').textContent=item.name;
    get('shiftTime').textContent=item.time;
    get('shiftExpiry').textContent=item.eligible?'Notifications stop '+format(item.end)+'.':
      item.end<=Date.now()?'This shift has ended.':'Registration opens '+format(item.start-hour)+'.';
    get('shiftYes').disabled=!item.eligible;
    get('shiftBack').disabled=index===0;
    get('shiftNext').disabled=index===2;
  }
  function ask(job=false,manual=false) {
    if(!user() || !any() || dialog.open || active()) return;
    const now=Date.now(),s=state();
    if(!manual && !shouldAsk(s,now,job,true)) return;
    options=periods(now);
    const renew=job && s.end===options[1].start;
    index=!renew && options[2].eligible?2:1;
    get('shiftHeading').textContent=renew?'Continue Receiving Notifications?':'Enable Shift Notifications?';
    get('shiftQuestion').textContent=(renew?'Your previous shift ended. ':'')+
      'Would you like notifications only until the end of your selected shift?';
    show();
    dialog.showModal();
  }
  get('shiftBack').onclick=()=>{index--;show();};
  get('shiftNext').onclick=()=>{index++;show();};
  get('shiftYes').onclick=()=>{
    const now=Date.now(),item=options[index];
    if(!any() || now<item.start-hour || now>=item.end) {dialog.close();render();return;}
    save({since:now,end:item.end});
  };
  get('shiftNo').onclick=()=>save({...state(),pause:Date.now()+900000});
  dialog.oncancel=e=>{e.preventDefault();get('shiftNo').click();};
  get('shiftAction').onclick=()=>active()?save({pause:Date.now()+900000}):ask(false,true);
  device.onchange=async()=>{
    const account=id();
    try {
      const yes=device.checked && await Notification.requestPermission()==='granted';
      if(!user() || account!==id()) return;
      status.textContent=device.checked&&!yes?'Allow notifications in browser settings to use device alerts.':'';
      localStorage.setItem(pref(),yes?'yes':'no');
      render();sync();
    } catch {render();status.textContent='Unable to save device notification settings.';}
  };
  for(const ios of [true,false]) get(ios?'iphoneHelp':'androidHelp').onclick=()=>{
    get('setupTitle').textContent=ios?'iPhone Notification Setup':'Android Notification Setup';
    get('setupDeviceIcon').classList.toggle('notify-android',!ios);
    get('iosGuide').hidden=!ios;
    get('androidGuide').hidden=ios;
    get('setupHelp').showModal();
  };
  function tick() {
    if(!user() || loaded!==id()) return;
    const current=JSON.stringify([active(),...selected()]);
    if(current!==previous) {
      if(previous && !active()) alerts.reset(user());
      previous=current;
      render();
      if(active() && !any()) save({}); else sync();
      if(!any()) dialog.close();
    }
    if(dialog.open) {
      const item=options[index], now=Date.now();
      if(active() || (item.eligible && now>=item.end)) dialog.close();
      else if(!item.eligible && now>=item.start-hour && now<item.end) {item.eligible=true;show();}
    }
  }
  setInterval(tick,1000);
  return {active,render,job:()=>ask(true),reset(){loaded=previous=null;dialog.close();get('setupHelp').close();status.textContent='';},
    async load(){
      if(loaded===id()) return;
      const account=loaded=id();
      await alerts.render();
      if(!user() || loaded!==account) return;
      tick();ask();
    }};
}
