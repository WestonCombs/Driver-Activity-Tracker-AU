import {canReceive} from './notifications.js';
import {periods,et,iso,describe,expiry,timeZone} from './site-clock.js';
import {phoneSetup} from './shift-phone.js';
import {statusText,token,line} from './roster-status.js';
export {periods};
export function shouldAsk(state,now,requestOrClaim) {
  return Boolean(requestOrClaim && !(state.end>now) && !(state.pause>now));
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

export function shiftAlerts(get,user,alerts,rpc,key,context=()=>({})){
  const dialog=get('shiftDialog'),result=get('shiftResult'),opt=get('shiftOptOut');
  const types=['requests','messages'],boxes=[get('shiftRequests'),get('shiftMessages')];
  const action='Receive Notifications for Shift';
  const id=()=>user()?'dispatch-shift:'+user().id+':'+user().session_id:'';
  const state=()=>{try{return JSON.parse(localStorage.getItem(id()))||{};}catch{return {};}};
  const selected=()=>types.map(t=>!!user()&&canReceive(user(),t)&&!!alerts.enabled(user(),t));
  const active=()=>{const s=state();return s.since>0&&s.since<=Date.now()&&s.end>Date.now()?s.since:0;};
  const current=()=>state().end>Date.now()?periods(state().end-1)[1]:periods()[1];
  const text=(name,value)=>{if(get(name).textContent!==value)get(name).textContent=value;};
  const open=d=>{if(!d.open)d.showModal();};
  const reports=new Map(),pendingReads=new Map();
  let loaded,last,lastPermission,manual,options,index,role,account,saving=false,jobResult,stopShift,reportNumber=0;
  function notice(title,body,buttons=[['Done']],error=false){
    text('resultHeading',title);
    text('resultText',body);
    get('resultText').setAttribute('role',error?'alert':'status');
    const actions=get('resultActions');
    actions.replaceChildren();
    buttons.forEach(([label,fn],i)=>{
      const b=document.createElement('button');
      b.textContent=label;b.type='button';if(i)b.className='secondary';
      b.onclick=()=>{result.close();fn?.();};
      actions.append(b);
    });
    open(result);
    get('resultHeading').focus();
    return result;
  }
  const phone=phoneSetup({user,key,rpc,notice,state,selected,changed:async registered=>{
    if(registered&&active())save({...state(),phone:true});
    await sync();
  }});
  function save(value){
    localStorage.setItem(id(),JSON.stringify(value));
    if(!active())alerts.reset(user());
    render();
  }
  const here=p=>reports.get(p.start)?.devices?.find(d=>d.here);
  function attendance(p){
    return reports.get(p.start)?.attendance?.[context().role];
  }
  async function own(p){
    const who=id(),ticket=Symbol();
    pendingReads.set(p.start,ticket);
    try{
      const {data,error}=await rpc('my_shift_status',{p_start:iso(p.start)});
      if(!error&&data&&who===id()&&pendingReads.get(p.start)===ticket){
        reports.set(p.start,data);
        render();
        if(dialog.open&&!saving&&options[index].start===p.start)show();
      }
    }catch{/* Retain last known attendance. */}
  }
  async function report(signedOut=false){
    const s=state(),who=id(),seq=++reportNumber;
    if(!user()||!s.consent||s.end<=Date.now()||(!signedOut&&globalThis.document?.hidden))return;
    const p=current(),[requests,messages]=selected();
    const {data,error}=await rpc('report_shift_alerts',{p_start:iso(p.start),p_requests:!!active()&&requests,
      p_messages:!!active()&&messages,p_sound:!!get('notificationSound').checked,p_permission:phone.permission(),
      p_kind:phone.kind,p_consent:iso(s.consent),p_signed_out:signedOut});
    if(error)throw error;
    if(seq!==reportNumber||who!==id()||s.consent!==state().consent)return;
    if(data?.stopped_at&&Date.parse(data.stopped_at)>=s.consent&&active()){
      phone.reset();
      save({...s,since:0,pause:s.end,phone:false});
    }
    return data;
  }
  async function sync(){
    if(!user()||loaded!==id()||globalThis.document?.hidden)return;
    try{await report();}catch{text('deviceStatus','Could not refresh alert status. Check your connection.');}
    if(!user())return;
    await own(current());
  }
  function render(){
    if(!user())return;
    const c=context(),p=current(),s=state(),on=!!active(),manager=['admin','supervisor'].includes(user().role);
    const next=periods()[2],check=attendance(p),lastShift=periods()[0];
    get('shiftMenu').hidden=!manager;
    get('shiftCard').hidden=!c.work;
    if(c.work){
      const missing=c.role==='patrol'&&!c.post;
      const ended=!check&&s.end===lastShift.end&&s.since;
      text('cardTitle',check?'Checked in for '+p.label:ended?'Your '+lastShift.label+' alerts have stopped':'Not checked in for this shift');
      text('cardDetail',check?((check.post?check.post+'. ':'')+(on?'Alerts stop '+expiry(p.end)+'.':'Alerts are off.')):
        (ended?'Staying on? Check in for ':'')+describe(p)+(missing?'. Choose a building before you check in.':''));
      text('checkShift',check?'Change':action);
      get('checkShift').disabled=missing;
      get('selectPost').hidden=!missing;
      get('nextShift').hidden=!check||!next.eligible||p.start===next.start;
      text('nextShift','Check in for '+next.label);
      const code=reports.get(p.start)?.alert_status;
      const badge=get('ownStatus');
      if(badge.replaceChildren&&badge.dataset.code!==(check&&code||'')){
        badge.dataset.code=check&&code||'';
        badge.replaceChildren(...(check&&code?[token(code)]:[]));
      }
    }
    get('shiftStatusCard').dataset.active=String(on);
    text('shiftStatus',on?'Shift alerts are on':'Shift alerts are off');
    text('shiftStatusDetail',on?describe(p)+'. Alerts stop '+expiry(p.end)+'.':'Choose a shift and the alerts you want.');
    text('shiftAction',on?'Turn off alerts':action);
    get('shiftAction').hidden=false;
    get('shiftAction').disabled=false;
    const unavailable=user().role==='admin'&&user().managerControls===false;
    for(const input of get('notificationControls').querySelectorAll('input')){
      input.parentElement.hidden=!canReceive(user(),input.value)&&!(input.value==='requests'&&unavailable);
      if(unavailable&&input.value==='requests')input.disabled=true;
    }
    text('requestAlertHelp',requestHint());
    const blocked=phone.permission()==='denied';
    const device=get('deviceAlerts');
    device.checked=on&&phone.registered()&&!blocked;
    device.disabled=!on||!key||blocked;
    get('phoneHelp').hidden=!blocked||!key||!on;
    text('deviceStatus',!key?'Not available yet. The server is not set up for this.':!on?'Turn this on after you check in.':blocked?'Blocked in your phone settings.':
      device.checked?'Registered until '+et(p.end)+' ET.':s.phone?'Turn alerts on again.':'Your device asks for permission next.');
    const other=get('otherDevices'),devices=reports.get(p.start)?.devices?.filter(d=>!d.here)||[];
    if(other.replaceChildren&&other.dataset.list!==JSON.stringify(devices)){
      other.dataset.list=JSON.stringify(devices);
      other.replaceChildren();
      if(devices.length)other.append(Object.assign(document.createElement('h3'),{textContent:'Your other devices'}));
      for(const d of devices){
        const row=line(d.kind,statusText(d.status));
        if(!d.signed_out&&d.status!=='off'){
          const b=Object.assign(document.createElement('button'),{type:'button',className:'secondary',textContent:'Turn off'});
          b.onclick=()=>notice('Turn off alerts on '+d.kind+'?',describe(p),[['Turn off',()=>stop(p,d.id)],['Cancel']]);
          row.append(b);
        }
        other.append(row);
      }
    }
  }
  function requestHint(){
    return user().role==='supervisor'?'Supervisor requests, plus incident and observation reports.':
      user().role==='admin'?'Driver and Patrol requests, only while manager job controls are on.'+(user().managerControls===false?' They are off now.':''):
      'New requests in the '+(context().role==='driver'?'Driver':'Patrol')+' queue.';
  }
  function show(){
    const p=options[index],c=context(),check=attendance(p),working=manual&&role;
    const any=boxes.some(b=>!b.disabled&&b.checked),early=p.start>Date.now(),renew=!manual&&state().end===options[1].start&&state().since;
    const missing=working&&role!=='driver'&&(!c.post||c.invalid);
    dialog.dataset.renew=String(!!renew);
    get('shiftBack').hidden=get('shiftNext').hidden=!!renew;
    get('shiftBack').disabled=index===0||saving;
    get('shiftNext').disabled=index===2||saving;
    text('shiftHeading',manual?action:renew?'Keep alerts on for this shift?':'Get alerts for this shift?');
    text('shiftQuestion',manual?'':jobResult);
    text('shiftName',p.label);
    text('shiftTime',p.time+' ET');
    text('shiftExpiry',!p.eligible?(p.end<=Date.now()?'This shift has ended.':'Registration opens at '+et(p.start-3600000)+' ET.'):
      (early&&working?'You join the roster at '+et(p.start)+' ET. '+(any?'Alerts start now and end ':'Check-in ends '):working?(any?'Check-in and alerts end ':'Check-in ends '):'Alerts end ')+expiry(p.end)+'.');
    const hints=[];
    if(early&&p.eligible&&options[1].end>Date.now())hints.push(options[1].label+' ends at '+et(p.start)+' ET. Use the arrow if you are still finishing it.');
    if(missing)hints.push('Choose your work location before you check in.');
    if(check&&working)hints.push('You checked in at '+et(check.checked_in_at)+' ET'+(here(p)?'. You are listed once on Shift Roster.':' on another device. Your check-in stays as it is.'));
    const clock={hour:'numeric',minute:'2-digit'};
    const now=new Date();
    if(now.toLocaleTimeString('en-US',clock)!==now.toLocaleTimeString('en-US',{...clock,timeZone}))
      hints.push('Shifts use Eastern Time (Indiana). Your device shows '+new Date().toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'})+'. Site time is '+et(Date.now())+'.');
    text('shiftHint',hints.join(' '));
    get('chooseLocation').hidden=!missing;
    text('chooseLocation',role==='patrol'?'Choose building':'Choose location');
    text('requestHint',requestHint());
    get('offerRequests').hidden=!canReceive(user(),'requests')&&user().role!=='admin';
    get('offerSound').hidden=get('openHint').hidden=!manual;
    get('shiftPhone').disabled=!any||!key;
    if(!any)get('shiftPhone').checked=false;
    get('shiftSound').disabled=!any||!!get('notificationSound').disabled;
    text('phoneHint',!key?'Not available yet. The server is not set up for this.':!any?'Choose an alert type first.':phone.registered()?'Registered on this device.':'Your phone asks for permission next.');
    text('reachTitle',/iPhone|Android/.test(phone.kind)?'How alerts reach this phone':'How alerts reach this device');
    text('typeHint',!manual&&!any?'Choose at least one type to turn on alerts.':!manual?'You will get: '+boxes.map((b,i)=>b.checked?['Job requests','Job messages and driver updates'][i]:'').filter(Boolean).join(', ')+'.':'');
    text('presenceHint',working?'Checking in puts you on Shift Roster. Supervisors and admins see that you are here and your alert status.':
      manual?'Shift Roster lists Drivers, Patrol and Officers, so this turns on alerts without adding you to it.'+(user().role==='admin'?' Admins do not get incident or observation report alerts.':''):'');
    text('shiftYes',saving?'Saving…':!working?'Turn on alerts':check?(here(p)?'Save changes':'Turn on alerts here'):any?'Check in with alerts':'Check in without alerts');
    get('shiftYes').disabled=saving||!p.eligible||!!missing||(!working&&!any);
    text('shiftNo',manual?'Cancel':'Not now');
    get('shiftNo').disabled=saving;
  }


  function ask(isManual=false,which,success='Your request was sent.'){
    if(!user()||dialog.open||opt.open||result.open||saving)return;
    if(!isManual&&!shouldAsk(state(),Date.now(),true))return;
    const c=context();
    manual=isManual;account=id();jobResult=success;
    role=manual&&c.work?c.role:null;
    if(manual&&!role&&!['admin','supervisor'].includes(user().role)){
      if(!c.role||!['post','driver','patrol'].includes(c.role))return notice('Open your work screen','Choose your working role and assignment first.');
      role=c.role;
    }
    options=periods();
    index=which??(!manual&&state().end===options[1].start&&state().since?1:options[2].eligible?2:1);
    const facts=get('shiftFacts');
    facts.replaceChildren?.();
    if(manual&&facts.append){
      facts.append(line('Name',user().name),line('Working as',role?c.label:user().role==='admin'?'Admin':'Supervisor'));
      if(role==='post'||role==='patrol')facts.append(line(role==='post'?'Location':'Building',c.place||'Not chosen'));
    }
    boxes.forEach((b,i)=>{b.disabled=!canReceive(user(),types[i]);b.checked=selected()[i];b.onchange=show;});
    get('shiftSound').checked=get('notificationSound').checked;
    get('shiftPhone').checked=!!key&&phone.registered();
    text('shiftSaving','');
    show();open(dialog);
    if(manual)void own(options[index]);
  }
  get('shiftBack').onclick=()=>{index--;show();void own(options[index]);};
  get('shiftNext').onclick=()=>{index++;show();void own(options[index]);};
  get('chooseLocation').onclick=()=>{dialog.close();context().choose();};
  get('selectPost').onclick=()=>context().choose();
  get('shiftMenu').onclick=()=>{get('accountMenu').open=false;ask(true);};
  get('checkShift').onclick=()=>ask(true,attendance(current())&&current().start===periods()[1].start?1:undefined);
  get('nextShift').onclick=()=>ask(true,2);
  get('shiftNo').onclick=()=>{
    if(saving)return;
    if(!manual&&account===id()&&!active())try{save({...state(),pause:Date.now()+900000});}catch{}
    dialog.close();
  };
  dialog.oncancel=e=>{e.preventDefault();get('shiftNo').onclick();};
  async function submit(retry){
    if(saving||!user()||account!==id()||(!dialog.open&&!retry))return;
    const p=options[index],c=context(),person=user(),working=manual&&role;
    if(Date.now()>=p.end||Date.now()<p.start-3600000){
      dialog.close();return notice('This shift has ended','Choose a current shift.',[['Check in for '+periods()[1].label,()=>ask(true,1)],['Close']]);
    }
    const chosen=boxes.map(b=>!b.disabled&&b.checked),any=chosen.some(Boolean);
    if((!working&&!any)||working&&(role!==c.role||role!=='driver'&&(!c.post||c.invalid)))return;
    const wantPhone=any&&key&&get('shiftPhone').checked;
    saving=true;
    show();
    text('shiftSaving',working?'Checking you in…':'Saving alerts…');
    let checked=!working,ok=false,phoneFailed=false;
    try{
      if(working){
        pendingReads.delete(p.start);
        try{
          const existing=attendance(p);
          if(existing&&(existing.post||'')===(c.place||''))checked=true;
          else{
            const {data,error}=await rpc('check_in_shift',{p_role:role,p_start:iso(p.start),p_post:c.post??null,p_building:c.building||''});
            if(person!==user())return;
            if(!error&&data){
              checked=true;
              const record=reports.get(p.start)||{};
              record.attendance={...record.attendance,[role]:data};
              reports.set(p.start,record);
            }
          }
        }catch{/* Alert consent can still succeed. */}
      }
      if(person!==user())return;
      try{
        for(const [i,type] of types.entries()){
          if(selected()[i]!==chosen[i]&&!await alerts.set(person,type,chosen[i]))throw Error();
          if(person!==user())return;
        }
        if(manual&&any&&!get('shiftSound').disabled){
          get('notificationSound').checked=get('shiftSound').checked;
          get('notificationSound').onchange?.();
        }
        const consent=Date.now();
        save({consent,since:any?consent:0,end:p.end,pause:any?0:p.end,phone:!!wantPhone&&phone.registered()});
        const saved=await report();
        if(person!==user())return;
        if(!saved||any&&!active())throw Error('Status not confirmed');
        ok=true;
        if(phone.registered()){
          try{if(wantPhone)phoneFailed=!await phone.enroll(false,false);else await phone.remove();}
          catch{phoneFailed=true;}
        }
      }catch{/* Show an independent retry below. */}
      if(person!==user())return;
      dialog.close();
      void own(p);
      const again=()=>{open(dialog);void submit(true);};
      if(!ok){
        const title=!manual?jobResult+' Alerts could not be turned on.':working&&checked?'Checked in. Alerts need a retry':active()?'Could not confirm alerts':'Nothing was saved';
        return notice(title,'Check your connection and try again. You can keep using Dispatch Hub.',[[working&&checked?'Try alerts again':'Try again',again],[!manual?'Dismiss':checked?'Continue without alerts':'Cancel']],true);
      }
      if(!checked)return notice(any?'Alerts are on. Check-in failed':'Check-in failed','Check your assignment and connection.',[['Try check-in again',again],['Close']],true);
      if(phoneFailed)return notice(working?'Checked in. One part is not on':'Could not confirm closed-app settings','Check closed-app alerts in Settings.',[['Try again',wantPhone?phone.explain:again],['Done']],true);
      if(wantPhone&&!phone.registered())return phone.explain();
      if(manual)notice(working?'You are checked in':'Alerts are on for this shift',any?describe(p)+'. Alerts stop '+expiry(p.end)+'.':'You chose no alerts. You can turn them on any time from your shift card.');
    }finally{saving=false;text('shiftSaving','');}
  }
  get('shiftYes').onclick=()=>submit(false);
  function warning(retry){
    notice('Could not confirm','Alerts are off in the app, but the server did not confirm that closed-app alerts stopped on this phone. To be sure, block Dispatch Hub in your phone’s notification settings.',[['Try again',retry],['Close']],true);
  }
  async function stop(p,target){
    const local=target==='here'||target===null;
    let device=target;
    if(target==='here')device=here(p)?.id;
    const person=user();
    try{
      if(local&&current().start===p.start){
        save({...state(),since:0,pause:p.end,phone:false});
        if(!device&&target==='here')device=(await report())?.id;
      }
      if(user()!==person)return;
      if(device===undefined)throw Error();
      const {error}=await rpc('stop_shift_alerts',{p_start:iso(p.start),p_device:device});
      if(error)throw error;
      if(local)phone.reset();
      await own(p);
      notice('Alerts turned off','Your shift attendance has not changed.');
    }catch{
      if(local)warning(()=>stop(p,target));
      else notice('Could not confirm','Check your connection and try again.',[['Try again',()=>stop(p,target)],['Close']],true);
    }
  }
  get('shiftAction').onclick=()=>{
    if(!active())return ask(true);
    stopShift=current();
    get('stopHere').checked=true;
    text('shiftOptOutTime',describe(stopShift)+'. You stay checked in on Shift Roster, and your alert status there updates to match.');
    open(opt);
  };
  get('shiftOptOutConfirm').onclick=()=>{
    opt.close();
    if(active()&&stopShift?.start===current().start)void stop(stopShift,get('stopAll').checked?null:'here');
  };
  get('phoneHelp').onclick=phone.explain;
  get('deviceAlerts').onchange=async()=>{
    const enable=get('deviceAlerts').checked;
    render();
    if(!active()||!key)return;
    if(enable)return phone.explain();
    await disableBackground();
  };
  async function disableBackground(){
    const who=id();
    try{
      await phone.remove();
      if(id()===who){save({...state(),phone:false});await sync();}
    }catch{
      if(id()===who)notice('Could not confirm','Closed-app alerts may still arrive. Block notifications in device settings to stop them.',[['Try again',disableBackground],['Close']],true);
    }
  }
  async function preferences(){
    if(!user()||!active()||saving)return;
    if(!selected().some(Boolean))return stop(current(),'here');
    try{
      if(phone.registered())await phone.enroll(false,false);
      await sync();
    }catch{notice('Changes not saved','Your earlier closed-app choices may still be in effect. Check your connection and try again.',[['Try again',preferences],['Close']],true);}
  }
  get('notificationControls').addEventListener?.('preferencesaved',preferences);
  get('notificationSound').addEventListener?.('change',()=>void sync());
  async function turnOff(){
    if(!user())return;
    const who=id(),person=user();
    const outcomes=await Promise.allSettled([report(true),phone.remove()]);
    if(id()!==who)return;
    try{localStorage.removeItem(who);}catch{}
    alerts.reset(person);
    if(outcomes.some(x=>x.status==='rejected'))throw Error('Unconfirmed removal');
  }
  function confirmLogout(failed=false){
    if(!failed&&!active()&&!phone.registered())return true;
    return new Promise(resolve=>{
      notice(failed?'Could not confirm':'Sign out?',failed?'Closed-app alerts may still arrive. Block notifications in device settings before handing over this device.':'Alerts on this device will stop. You stay listed on Shift Roster.',[[failed?'Sign out anyway':'Sign out',()=>resolve(true)],['Cancel']]);
      result.addEventListener('close',()=>resolve(false),{once:true});
    });
  }
  function tick(){
    if(!user()||loaded!==id())return;
    const now=Date.now(),p=periods(now);
    const key=JSON.stringify([state(),!!active(),selected(),p[1].start,p[2].eligible,phone.permission(),context().role,user().managerControls]);
    if(key===last)return;
    if(last&&!active()){alerts.reset(user());phone.reset();}
    if(last&&active()&&!saving&&phone.permission()!==lastPermission)queueMicrotask(resume);
    lastPermission=phone.permission();
    last=key;
    render();
    if(opt.open&&(!active()||stopShift.start!==current().start))opt.close();
    if(dialog.open&&!saving){
      if(account!==id()||!manual&&!shouldAsk(state(),now,true))dialog.close();
      else if(now>=options[index].end){
        dialog.close();
        if(manual)notice('This shift has ended','Choose the current shift.',[['Check in for '+p[1].label,()=>ask(true,1)],['Close']]);
      }else{
        options[2].eligible=now>=options[2].start-3600000;
        show();
      }
    }
  }
  async function resume(){
    if(!user()||loaded!==id()||globalThis.document?.hidden||saving)return;
    tick();
    try{if(active())await phone.check();else phone.reset();}catch{phone.reset();}
    render();await sync();
  }
  if(globalThis.navigator?.permissions?.query){
    navigator.permissions.query({name:'notifications'}).then(status=>{status.onchange=resume;}).catch(()=>{});
  }
  setInterval(tick,1000);
  setInterval(resume,180000);
  globalThis.document?.addEventListener('visibilitychange',resume);
  globalThis.window?.addEventListener?.('focus',resume);
  globalThis.window?.addEventListener?.('storage',event=>{
    if(!saving&&(!event.key||event.key===id()||event.key==='dispatch-alert-sound:'+user()?.id))void resume();
  });
  return {active,render,turnOff,confirmLogout,updateAssignment:()=>own(current()),requestOrClaim:success=>ask(false,undefined,success),
    reset(){loaded=last=null;reports.clear();pendingReads.clear();phone.reset();for(const d of [opt,dialog,result])if(d.open)d.close();get('shiftCard').hidden=get('shiftMenu').hidden=true;},
    async load(){
      if(loaded===id()){render();return;}
      loaded=id();
      await alerts.render();
      await resume();
    }};
}
