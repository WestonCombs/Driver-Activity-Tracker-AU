// One same-document entry for a secondary page and one for Messages.
// The base entry has no guard, so the browser owns Back from Home.
export function setupBackNavigation(win, {away, messagesOpen, closeMessages, home}) {
  const h=win.history;
  let consuming=false, handling=false;
  const depth=()=>Number(h.state?.dispatchDepth)||0;
  function sync(){
    if(consuming||handling)return;
    const desired=Number(away())+Number(messagesOpen());
    const current=depth();
    if(current>desired){
      consuming=true;
      h.go(desired-current);
      return;
    }
    for(let i=current+1;i<=desired;i++)h.pushState({...h.state,dispatchDepth:i},'');
  }
  win.addEventListener('popstate',async()=>{
    if(consuming){consuming=false;sync();return;}
    handling=true;
    try{
      if(messagesOpen())closeMessages();
      else if(away())await home();
    }finally{handling=false;sync();}
  });
  return sync;
}
