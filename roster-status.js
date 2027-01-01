import {periods,et,iso,describe} from './site-clock.js';

const states={
  all:['✔','All on','One device is registered for every applicable alert type.'],
  some:['◐','Some on','The app was open recently or a device has partial coverage.'],
  unsure:['?','Unconfirmed','No current device information confirms active alerts.'],
  blocked:['⊖','Blocked','Notification permission was denied and the app has not been open recently.'],
  off:['⊘','Off','Alerts are off for this shift.'],
  ended:['◷','Ended','Last shift’s alerts ended. No device has reported for this shift.'],
  none:['◌','No status','No device has reported for this shift.']
};
const reasons={signed_out:'This device signed out. Its settings are no longer current.',building:'Patrol requests need a building assignment.'};
export const statusText=code=>states[code]?.[1]||'Checking…';
const el=(tag,text='')=>Object.assign(document.createElement(tag),{textContent:text});
export function line(title,value){
  const row=el('div');
  row.className='shift-line';
  row.append(el('span',title),el('strong',value));
  return row;
}
export function token(code){
  const result=el('span');
  result.className='alert-token '+code;
  const icon=el('b',states[code]?.[0]||'…');
  icon.setAttribute('aria-hidden','true');
  result.append(icon,statusText(code));
  return result;
}
export function rosterStatus(get,rpc,key,roles){
  const dialog=get('personAlerts'),facts=get('personFacts'),progress=get('personProgress'),body=get('personDevices');
  const refresh=get('personRefresh'),close=get('personClose');
  get('pushUnavailable').hidden=Boolean(key);
  for(const [code,[,,reason]] of Object.entries(states)){
    const row=el('p');
    row.append(token(code),reason);
    get('statusKey').append(row);
  }
  let current,sequence=0,loaded,people=[];
  const listed=p=>p.checked_in_at?'Checked in '+et(p.checked_in_at):p.listed_since?'Listed since '+et(p.listed_since):'Listed automatically';
  function details(p){
    facts.replaceChildren(line('Role',roles[p.role]),line('Assignment',p.post||'—'),line('Shift',describe(current.shift)),line('On roster',listed(p)));
  }
  function unavailable(message,back=false){
    sequence++;
    progress.textContent=message;
    body.replaceChildren();
    refresh.hidden=true;
    close.textContent=back?'Back to roster':'Close';
    close.focus();
  }
  async function load(){
    const {person:p,shift}=current,request=++sequence;
    progress.textContent='Loading alert status…';
    refresh.disabled=true;
    try{
      const {data,error}=await rpc('shift_alert_summary',{p_staff:p.staff_id,p_start:iso(shift.start)});
      if(request!==sequence||!dialog.open)return;
      if(error?.message?.includes('Manager access'))return unavailable('Only supervisors and admins can see alert status.');
      if(error?.message?.includes('No longer listed')||Date.now()>=shift.end)return unavailable(p.name+' is no longer listed for this shift.',true);
      if(error||!data)throw Error();
      details(data);
      const code=data.alert_status;
      const sentence=reasons[data.reason]||states[code]?.[2];
      body.replaceChildren(token(code),el('p',sentence),line('Alerts end',code==='off'||code==='none'||code==='ended'?'—':et(shift.end)+' ET'));
      const names={};
      const word=v=>v==null?'Not for this role':v?'On':'Off';
      if(data.devices.length)body.append(el('h3','Devices this shift'));
      for(const d of data.devices){
        const number=names[d.kind]=(names[d.kind]||0)+1;
        body.append(el('h3',d.kind+(number>1?' '+number:'')),line('Last checked',et(d.checked_at)+' ET'),
          line('Job requests',word(d.requests)),line('Job conversations',word(d.messages)),
          line('While the app is open',d.ready?'Ready':d.status==='off'?'Off':'Unknown'),
          line('Minimized, locked or closed',d.signed_out?'Signed out':d.permission==='denied'?'Blocked':!key?'Not set up':d.registered?'Registered':'Not registered'),
          line('Phone permission',({granted:'Allowed',denied:'Denied',default:'Not asked'})[d.permission]||'Unknown'),
          line('Sound in the app',word(d.sound)));
      }
      loaded=et(Date.now());
      progress.textContent='';
      refresh.textContent='Refresh';
    }catch{
      if(request!==sequence)return;
      progress.textContent=loaded?'Could not refresh. Showing status from '+loaded+' ET.':'Could not load alert status. This says nothing about whether alerts are on.';
      refresh.textContent='Try again';
    }finally{if(request===sequence)refresh.disabled=false;}
  }
  refresh.onclick=load;
  close.onclick=()=>dialog.close();
  dialog.onclose=()=>{
    sequence++;
    if(current)(get(current.id)||get('roster-heading-'+current.person.role))?.focus();
    current=null;
    body.replaceChildren();
  };
  return {
    update(rows){
      people=rows;
      if(current&&dialog.open&&(!rows.some(p=>p.staff_id===current.person.staff_id)||Date.now()>=current.shift.end))
        unavailable(current.person.name+' is no longer listed for this shift.',true);
    },
    append(host,p){
      if(!p.staff_id){host.append(el('span','Status unavailable'));return;}
      const btn=el('button');
      btn.type='button';
      btn.id='roster-status-'+p.staff_id;
      btn.className='alert-chip';
      btn.setAttribute('aria-haspopup','dialog');
      btn.setAttribute('aria-label',p.name+', alerts: '+statusText(p.alert_status)+'. Open details');
      btn.append(token(p.alert_status));
      btn.onclick=()=>{
        current={person:p,id:btn.id,shift:periods()[1]};
        loaded=null;
        get('personHeading').textContent=p.name;
        close.textContent='Close';
        refresh.hidden=false;
        refresh.textContent='Refresh';
        details(p);
        dialog.showModal();
        get('personHeading').focus();
        load();
      };
      host.append(btn);
      if(people.filter(x=>x.name===p.name).length>1)host.append(el('small',listed(p)));
    }
  };
}
