// A conversation sits above the inbox. Back from the inbox always goes home.
// The base entry has no guard, so the browser owns Back from Home.
export function setupBackNavigation(win, {away, messageDepth, showInbox, closeMessages, home}) {
  const h=win.history;
  let consuming=false, handling=false;
  const depth=()=>Number(h.state?.dispatchDepth)||0;
  function sync(){
    if(consuming||handling)return;
    const desired=messageDepth()||Number(away());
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
      if(messageDepth()===2)showInbox();
      else {
        if(messageDepth()===1)closeMessages();
        if(away())await home();
      }
    }finally{handling=false;sync();}
  });
  return sync;
}
