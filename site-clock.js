const hour = 3600000;
export const timeZone='America/Indiana/Indianapolis';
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
export function periods(now=Date.now()) {
  const base=Math.floor((wallHour(now)/hour-6)/8)*8+6;
  return [-1,0,1].map(offset=>{
    const start=(base+8*offset)*hour;
    const from=instant(start),until=instant(start+8*hour);
    const index=[6,14,22].indexOf(new Date(start).getUTCHours());
    return {start:+from,end:+until,label:['1st shift','2nd shift','3rd shift'][index],name:['1st Shift','2nd Shift','3rd Shift'][index],
      time:['6 AM to 2 PM','2 PM to 10 PM','10 PM to 6 AM'][index],
      eligible:now>=+from-hour && now<+until};
  });
}

export const et=t=>new Date(t).toLocaleTimeString('en-US',{timeZone,hour:'numeric',minute:'2-digit'}).replace(':00 ',' ');
export const iso=t=>new Date(t).toISOString();
export const describe=p=>p.label+', '+p.time+' ET';
export function expiry(t){
  const day=x=>new Date(x).toLocaleDateString('en-US',{timeZone,weekday:'short',month:'short',day:'numeric'});
  return (day(t)===day(Date.now())?'today':'tomorrow, '+day(t)+',')+' at '+et(t)+' ET';
}
