import {readEnvironment,classify} from './install-policy.js';
import {iso} from './site-clock.js';

export function phoneSetup({user,key,rpc,notice,state,selected,changed}){
  const env=globalThis.window?.matchMedia?readEnvironment():{};
  const {platform}=classify(env);
  const kind=platform==='ios'?(env.installed?'iPhone app':'Apple browser'):platform==='android'?'Android phone':
    /Windows/.test(env.userAgent)?'Windows browser':'Computer';
  const permission=()=>globalThis.Notification?.permission||'unsupported';
  const supported=()=>!!(globalThis.isSecureContext&&window.PushManager&&navigator.serviceWorker&&globalThis.Notification);
  const subscription=async()=> (await navigator.serviceWorker?.getRegistration('./'))?.pushManager?.getSubscription();
  let registered=false, version=0;
  const reset=()=>{version++;registered=false;};
  async function remove(){
    reset();
    const person=user();
    const sub=await subscription();
    if(!sub||person!==user())return;
    const {error,data}=await rpc('remove_dispatch_push',{p_endpoint:sub.endpoint,p_session:person.session_id});
    if(error)throw error;
    if(data&&!await sub.unsubscribe()&&await subscription())throw Error('Device removal failed');
  }
  async function check(){
    if(!key||!supported()||permission()!=='granted'){registered=false;return;}
    const v=version;
    const sub=await subscription();
    const result=sub&&await rpc('dispatch_push_preferences',{p_endpoint:sub.endpoint});
    if(v===version)registered=Boolean(result?.data&&!result.error&&Date.parse(result.data.ends)>=state().end);
  }
  async function enroll(replace=false,interactive=true){
    if(!key||!supported()||permission()!=='granted'||!user())return false;
    const v=++version, person=user(),{since,end}=state(),[requests,messages]=selected();
    const valid=()=>v===version&&person===user()&&since===state().since&&end>Date.now()&&!!since;
    if(!valid()||!(requests||messages))return false;
    const reg=await navigator.serviceWorker.register('./notification-worker.js');
    await navigator.serviceWorker.ready;
    if(!valid())return false;
    let sub=await reg.pushManager.getSubscription();
    if(replace&&sub){if(!await sub.unsubscribe())throw Error('Device removal failed');sub=null;}
    if(!sub&&!interactive)return false;
    sub??=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
    if(!valid())return false;
    const {error}=await rpc('save_dispatch_push',{p_subscription:sub.toJSON(),p_session:person.session_id,
      p_requests:requests,p_messages:messages,p_end:iso(end)});
    if(!valid())return false;
    if(error)throw error;
    registered=true;
    await changed(true);
    return true;
  }
  const explain=()=>{
    if(!key)return notice('Not available yet','The server is not set up for closed-app alerts. Keep Dispatch Hub open.',[['OK']]);
    if(platform==='ios'&&!env.installed)return notice('Add Dispatch Hub to your Home Screen','Open Dispatch Hub from its Home Screen icon to set up notifications.',
      [['Show me how',()=>window.open('./install.html','_blank','noopener')],['Keep using the browser']]);
    if(!supported())return notice('This browser cannot do this','Keep the app open to receive alerts.',[['OK']]);
    if(permission()==='denied')return denied();
    if(platform==='android'&&!env.installed)return notice('Install Dispatch Hub first?','You can also use alerts in this browser.',
      [['Install Dispatch Hub',()=>window.open('./install.html','_blank','noopener')],['Continue in this browser',request],['Only while the app is open']]);
    const missing=state().phone&&!registered;
    notice(missing?'Turn alerts on again':'Get alerts when the app is closed',
      'Allow notifications on the next screen. Focus, sound and battery settings may affect alerts. Your check-in stays the same.',
      [[missing?'Turn on again':'Continue',request],['Only while the app is open']]);
  };
  function denied(){
    notice('Notifications are blocked',platform==='ios'?'In Settings, open Notifications → Dispatch Hub and allow notifications.':
      platform==='android'?'In Settings, open Apps → your browser or Dispatch Hub → Notifications. Allow notifications for this site.':
      'Allow notifications for this site in browser settings, then check again.',[['Check again',explain],['Keep using the app']]);
  }
  async function request(){
    const person=user();
    try{
      const answer=permission()==='default'?await Notification.requestPermission():permission();
      if(person!==user())return;
      void changed(false);
      if(answer==='denied')return denied();
      if(answer!=='granted')return notice('No answer yet','You can choose again later.',[['Ask again',request],['Not now']]);
      await finish(false);
    }catch{if(person===user())failed();}
  }
  function failed(){
    notice(navigator.onLine===false?'You are offline':'Registration is taking a while',
      'Closed-app alerts are not confirmed. Alerts in the open app are still available.',[['Try again',explain],['Continue']]);
  }
  async function finish(replace){
    const person=user();
    let dismissed=false,timer;
    const progress=notice('Finishing setup…','Keep this app open until setup finishes.',[['Continue in the app',()=>{dismissed=true;}]]);
    try{
      const ok=await Promise.race([enroll(replace),new Promise((_,reject)=>{timer=setTimeout(reject,15000);})]);
      if(person!==user()||dismissed||!progress?.open)return;
      if(ok)notice('Alerts are on for this shift','This device is registered. Your phone controls sound and delivery.',[['Done']]);
      else failed();
    }catch(error){
      if(person!==user()||dismissed||!progress?.open)return;
      if(error?.message?.includes('existing subscription'))return notice("This device has another sign-in’s alerts",
        'Using this device will replace its old registration.',[['Use this device for my alerts',()=>finish(true)],['Cancel']]);
      failed();
    }finally{clearTimeout(timer);}
  }
  return {kind,permission,check,reset,explain,remove,enroll,registered:()=>registered};
}
