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
  const setup=get('setupHelp'), setupTitle=get('setupTitle'), setupTrigger=get('deviceSetupHelp');
  const optOut=get('shiftOptOut'), walkthrough=get('deviceWalkthrough');
  const types=['requests','messages'];
  const selected=()=>types.map(type=>!!user() && alerts.enabled(user(),type));
  const any=()=>selected().some(Boolean);
  const id=()=> 'dispatch-shift:'+user().id+':'+user().session_id;
  const pref=()=> 'dispatch-device:'+user().id;
  function state() {
    try {return JSON.parse(localStorage.getItem(id())) || {};} catch {return {};}
  }
  function active() {const s=state(); return s.since>0 && s.since<=Date.now() && s.end>Date.now()?s.since:0;}
  const endTime=t=>new Date(t).toLocaleTimeString('en-US',{timeZone,hour:'numeric',minute:'2-digit'});
  const day=new Intl.DateTimeFormat('en-US',{timeZone,dateStyle:'short'});
  const expiry=t=>(day.format(t)===day.format(Date.now())?'today':'tomorrow')+' at '+endTime(t);
  const format=t=>new Date(t).toLocaleString('en-US',{timeZone,weekday:'short',hour:'numeric',minute:'2-digit'});
  let loaded, index, options, previous, availabilityMessage, optOutShift, sequence=Promise.resolve();
  let walkthroughVisit, walkthroughPage, devicePermissionAttempt;
  const walkthroughSlides=[get('deviceSlide1'),get('deviceSlide2'),get('deviceSlide3')];
  const allowDevice=get('deviceSetupAllow');
  function render() {
    if (!user()) return;
    const on=active();
    get('shiftStatusCard').dataset.active=String(Boolean(on));
    get('shiftStatus').textContent=on?'Shift notifications active':'Notifications are currently disabled.';
    get('shiftStatusDetail').textContent=on?'Expires '+expiry(state().end):
      'Enable notifications for each shift. They stop at the end of your shift.';
    get('shiftAction').hidden=!on;
    for (const input of get('notificationControls').querySelectorAll('input'))
      input.parentElement.hidden=!canReceive(user(),input.value);
    try {device.checked=localStorage.getItem(pref())==='yes';} catch {device.checked=false;}
    const deviceUnsupported=!key || !window.PushManager || !navigator.serviceWorker || !window.Notification;
    device.disabled=deviceUnsupported;
    const message=!deviceUnsupported && Notification.permission==='denied'
      ? 'Notification permission is blocked. Allow it in your browser or device settings.' : '';
    if(message || status.textContent===availabilityMessage) status.textContent=message;
    availabilityMessage=message;
  }
  function sync() {
    if(!key || !navigator.serviceWorker || !user()) return;
    const account=id();
    sequence=sequence.then(async()=>{
      if(!user() || account!==id()) return;
      const [requests,messages]=selected();
      const enable=active() && !device.disabled && device.checked && (requests||messages) && Notification.permission==='granted';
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
      if(!user() || account!==id() || !active() || !device.checked) return;
      const result=await rpc('save_dispatch_push',{p_subscription:sub.toJSON(),p_session:user().session_id,
        p_requests:requests,p_messages:messages,p_end:new Date(state().end).toISOString()});
      if(result.error) {await remove(sub);throw result.error;}
      status.textContent='';
    }).catch(()=>{status.textContent='Could not confirm device alerts. Check your connection and retry. To stop alerts, block them in browser settings.';});
  }
  async function turnOff() {
    if(!user() || !navigator.serviceWorker) return;
    const account=id();
    await sequence;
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
    sync();
    return true;
  }
  function show() {
    const item=options[index];
    get('shiftName').textContent=dialog.dataset.renew==='true'?item.label:item.name+' · '+item.label;
    get('shiftTime').textContent=item.time;
    get('shiftExpiry').textContent=item.eligible?'Notifications will expire at '+endTime(item.end)+'.':
      item.end<=Date.now()?'This shift has ended.':'Registration opens '+format(item.start-hour)+'.';
    get('shiftYes').disabled=!item.eligible;
    get('shiftBack').disabled=index===0;
    get('shiftNext').disabled=index===2;
  }
  function ask() {
    if(!user() || dialog.open || optOut.open || walkthrough.open) return;
    const now=Date.now(),s=state();
    if(!shouldAsk(s,now,true,any())) return;
    options=periods(now);
    const renew=s.since>0 && s.since<s.end && s.end===options[1].start;
    dialog.dataset.renew=String(renew);
    get('shiftBack').hidden=get('shiftNext').hidden=renew;
    index=!renew && options[2].eligible?2:1;
    get('shiftHeading').textContent=renew?'Continue Receiving Notifications?':'Enable Shift Notifications?';
    get('shiftQuestion').textContent=renew
      ? 'Your previous shift has ended. Would you like notifications only until the end of the next shift?'
      : 'Would you like to receive notifications only until the end of this shift?';
    show();
    dialog.showModal();
  }
  get('shiftBack').onclick=()=>{index--;show();};
  get('shiftNext').onclick=()=>{index++;show();};
  get('shiftYes').onclick=()=>{
    const now=Date.now(),item=options[index];
    if(!dialog.open || !any() || !shouldAsk(state(),now,true,true) || !item.eligible || now>=options[1].end || now<item.start-hour || now>=item.end) {dialog.close();render();return;}
    save({since:now,end:item.end});
  };
  get('shiftNo').onclick=()=>save({...state(),pause:Date.now()+900000});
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
  function saveDevicePreference(enabled, requested) {
    try {
      localStorage.setItem(pref(),enabled?'yes':'no');
      status.textContent=requested&&!enabled?'Allow notifications in browser settings to use device alerts.':'';
      render();
      sync();
    } catch {
      render();
      status.textContent='Unable to save device notification settings.';
    }
  }
  function showWalkthroughPage(page) {
    walkthroughPage=page;
    const last=page===walkthroughSlides.length-1;
    for(const [index,slide] of walkthroughSlides.entries()) slide.hidden=index!==page;
    const heading=get('deviceSlideTitle'+(page+1));
    walkthrough.setAttribute('aria-labelledby',heading.id);
    walkthrough.dataset.page=String(page);
    get('deviceWalkthroughBack').disabled=page===0;
    get('deviceWalkthroughNext').hidden=last;
    get('deviceWalkthroughSetup').hidden=!last;
    walkthrough.querySelector('.walkthrough-content').scrollTop=0;
    heading.focus({preventScroll:true});
  }
  function startWalkthrough(opener, account) {
    if(walkthrough.open) return;
    walkthroughVisit={opener,account};
    walkthrough.showModal();
    showWalkthroughPage(0);
  }
  device.onchange=()=>{
    if(!user() || device.disabled) return;
    if(devicePermissionAttempt) {render();return;}
    if(!device.checked) {
      saveDevicePreference(false,false);
      return;
    }
    render();
    startWalkthrough(device,id());
  };
  get('deviceWalkthroughBack').onclick=()=>{
    if(walkthrough.open && walkthroughPage>0) showWalkthroughPage(walkthroughPage-1);
  };
  get('deviceWalkthroughNext').onclick=()=>{
    if(walkthrough.open && walkthroughPage<walkthroughSlides.length-1) showWalkthroughPage(walkthroughPage+1);
  };
  get('deviceWalkthroughClose').onclick=()=>walkthrough.close();
  get('deviceWalkthroughSetup').onclick=()=>{
    if(walkthrough.open && walkthroughPage===walkthroughSlides.length-1) {
      showSetupGuide(undefined,get('deviceWalkthroughSetup'));
    }
  };
  get('deviceWalkthroughHelp').onclick=()=>{
    if(walkthrough.open) {
      setup.close();
      return;
    }
    setup.close();
    startWalkthrough(setupTrigger);
  };
  walkthrough.onclose=()=>{
    if(walkthrough.open) return;
    const opener=walkthroughVisit?.opener;
    walkthroughVisit=undefined;
    if(user() && !devicePermissionAttempt && opener?.getClientRects().length && !opener.disabled) opener.focus();
  };
  allowDevice.onclick=async()=>{
    const account=walkthroughVisit?.account;
    if(!setup.open || get('setupChoices').hidden || get('deviceSetupPermission').hidden ||
      !walkthrough.open || walkthroughPage!==walkthroughSlides.length-1 || !account ||
      !user() || account!==id() || device.disabled || devicePermissionAttempt) return;
    const attempt=devicePermissionAttempt={account};
    setup.close();
    walkthrough.close();
    render();
    try {
      const granted=await Notification.requestPermission()==='granted';
      if(devicePermissionAttempt!==attempt || !user() || account!==id()) return;
      devicePermissionAttempt=undefined;
      saveDevicePreference(granted,true);
    } catch {
      if(devicePermissionAttempt!==attempt || !user() || account!==id()) return;
      devicePermissionAttempt=undefined;
      render();
      status.textContent='Unable to save device notification settings.';
    }
    if(device.getClientRects().length && !device.disabled) device.focus();
  };
  let setupOpener;
  function showSetupGuide(platform, opener=setupTrigger) {
    setupTitle.textContent=platform==='iphone'?'iPhone / iPad Setup':platform==='android'?'Android Setup':'Device Notification Setup';
    get('setupChoices').hidden=Boolean(platform);
    get('setupIntroduction').hidden=walkthrough.open;
    get('walkthroughSetupIntroduction').hidden=!walkthrough.open;
    get('deviceWalkthroughHelp').hidden=walkthrough.open;
    get('deviceSetupPermission').hidden=Boolean(platform) || !walkthrough.open || !walkthroughVisit?.account || device.disabled;
    get('iosGuide').hidden=platform!=='iphone';
    get('androidGuide').hidden=platform!=='android';
    get('setupBack').hidden=!platform;
    if(!setup.open) {
      setupOpener=opener;
      get('androidOtherBrowsers').open=false;
      setup.showModal();
    }
    setup.querySelector('.guide-content').scrollTop=0;
    setupTitle.focus({preventScroll:true});
  }
  setupTrigger.onclick=()=>showSetupGuide();
  get('iphoneHelp').onclick=()=>showSetupGuide('iphone');
  get('androidHelp').onclick=()=>showSetupGuide('android');
  get('setupBack').onclick=()=>showSetupGuide();
  setup.onclose=()=>{
    const target=setupOpener?.getClientRects().length?setupOpener:setupTrigger;
    if(user() && !devicePermissionAttempt && target.getClientRects().length && (!walkthrough.open || walkthrough.contains(target))) target.focus();
  };
  function tick() {
    if(!user() || loaded!==id()) return;
    if(active()) {
      const detail='Expires '+expiry(state().end);
      if(get('shiftStatusDetail').textContent!==detail) get('shiftStatusDetail').textContent=detail;
    }
    const current=JSON.stringify([active(),...selected()]);
    if(current!==previous) {
      if(previous && !active()) alerts.reset(user());
      previous=current;
      render();
      if(active() && !any()) save({}); else sync();
      if(!any()) dialog.close();
    }
    if(optOut.open && !sameActiveShift()) optOut.close();
    if(dialog.open) {
      const now=Date.now();
      if(!shouldAsk(state(),now,true,any()) || now>=options[1].end) dialog.close();
    }
  }
  setInterval(tick,1000);
  return {active,render,turnOff,showSetupGuide,requestOrClaim:ask,reset(){
      loaded=previous=null;
      optOutShift=walkthroughVisit=devicePermissionAttempt=undefined;
      walkthrough.close(); optOut.close(); dialog.close(); setup.close();
      status.textContent='';
    },
    async load(){
      if(loaded===id()) return;
      const account=loaded=id();
      await alerts.render();
      if(!user() || loaded!==account) return;
      tick();
    }};
}
