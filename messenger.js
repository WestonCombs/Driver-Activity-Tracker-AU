export function setupMessenger(rpc, openCompletedJob, onRead = () => {}, onToggle = () => {}) {
  const get = name => document.getElementById('messenger' + name);
  const panel = document.getElementById('messenger');
  const content = get('Content');
  const status = get('Status');
  const jobs = get('Jobs');
  const launch = get('Launch');
  const viewport = window.visualViewport;
  const compact = matchMedia('(max-width: 780px)');
  const background = [document.querySelector('main'), document.getElementById('quickActions')].filter(Boolean);
  const originalInert = new Map();
  let profile, thread, file, searching, people = [], flags = {}, revision = 0;
  let drafts = new Map();
  let sending = false;
  const urls = new Set();
  function clearContent() {
    content.replaceChildren();
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  }
  function objectUrl(blob) {
    const url = URL.createObjectURL(blob);
    urls.add(url);
    return url;
  }
  const key = item => (item.job ? 'job:' : 'contact:') + item.id;
  const time = value => value ? new Date(value).toLocaleString() : '';
  const make = (tag, text, className) => {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  async function call(action, args = {}) {
    const {data,error} = await rpc('dispatch_messenger',{p_action:action,...args});
    if (error) throw new Error(error.message);
    return data;
  }
  const name = person => {
    const full = person?.profile?.full || person?.name || 'Staff member';
    const nickname = person?.profile?.nickname;
    return nickname && nickname !== full ? full + ' (' + nickname + ')' : full;
  };
  function fitViewport() {
    if (panel.hidden || !viewport) return;
    panel.style.setProperty('--messenger-visible-height', viewport.height + 'px');
    const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
    panel.style.setProperty('--messenger-keyboard-inset', inset + 'px');
  }
  viewport?.addEventListener('resize', fitViewport);
  viewport?.addEventListener('scroll', fitViewport);

  function syncModal() {
    if (compact.matches && !panel.hidden) {
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      for (const element of background) {
        if (!originalInert.has(element)) originalInert.set(element, element.inert);
        element.inert = true;
      }
      if (!panel.contains(document.activeElement)) get('Minimize').focus();
    } else {
      panel.removeAttribute('role');
      panel.removeAttribute('aria-modal');
      for (const [element, inert] of originalInert) element.inert = inert;
      originalInert.clear();
    }
  }
  compact.addEventListener('change', syncModal);

  function minimize(restoreFocus = false) {
    const wasOpen=!panel.hidden;
    panel.hidden = true;
    if(wasOpen) onToggle(false);
    syncModal();
    launch.hidden = !profile;
    ++revision;
    if (restoreFocus && profile) launch.focus();
  }
  function otherParticipants(job) {
    // dispatch_messenger returns nicknames in role order, once per account.
    const seen = new Set();
    const slots = [[job.creator, job.requester], [job.driver, job.driver_name],
      [job.patrol, job.patrol_name], [job.supervisor, job.supervisor_name]]
      .filter(([id, saved]) => {
        if (!id) return Boolean(saved);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    const labels = job.participants?.length === slots.length ? job.participants : null;
    return slots.flatMap(([id, saved], i) => {
      const label = (labels?.[i] || saved)?.trim();
      return label && id !== profile.id ? [label] : [];
    });
  }
  function jobItem(job) {
    const participants = otherParticipants(job);
    const completed = job.status === 'Complete';
    const deleted = Boolean(job.deleted_at);
    const label = deleted
      ? 'Deleted by ' + (job.deleted_by_role === 'admin' ? 'Admin' : 'Supervisor') + ' (' + job.deleted_by_name + ')'
      : job.revoked_at ? 'Revoked' : job.is_statement ? 'Reported' : completed ? 'Finished' : job.status;
    return {id: job.id, job: true, title: job.title, completed,
      inRecentRequests: job.in_recent_requests, completedAt: job.completed_at || job.created_at,
      participants,
      jobState: deleted ? 'deleted' : job.revoked_at ? '' : completed ? 'complete'
        : job.status === 'In progress' ? 'in-progress' : '',
      subtitle: [label, participants.join(', '), job.completed_at && time(job.completed_at)].filter(Boolean).join(' · ')};
  }
  function selectThread(item) {
    thread=item;
    onToggle();
    searching=false;
    file=null;
    get('Text').value=drafts.get(key(item))||'';
    get('Minimize').focus();
    return render();
  }
  let countRevision=0;
  async function refreshCounts(){
    if(panel.hidden||thread||searching||!profile)return;
    const rows=[...content.querySelectorAll('[data-inbox-job]')];
    if(!rows.length)return;
    const seq=++countRevision, current=revision;
    try {
      const counts=await call('unread_jobs');
      if(current!==revision||seq!==countRevision)return;
      if(!counts||Array.isArray(counts))throw Error();
      for(const row of rows){
        const n=Number(counts[row.dataset.inboxJob])||0;
        const badge=row.querySelector('.unread-messages');
        badge.hidden=!n;
        badge.textContent=n?String(n):'';
        badge.setAttribute('aria-label',n+' unread '+(n===1?'message':'messages'));
      }
      if(status.dataset.countError){status.textContent='';delete status.dataset.countError;}
    } catch {
      if(current===revision && seq===countRevision && !status.textContent){
        status.dataset.countError='true';
        status.textContent='Unread counts unavailable. Retrying…';
      }
    }
  }
  function showRows(items) {
    clearContent();
    for (const item of items) {
      const row = make('button','','messenger-row');
      row.type = 'button';
      const details = make('span','');
      details.append(make('strong',item.title),make('small',item.subtitle));
      const avatar = make('span', item.job ? '▣' : item.title.slice(0, 1), 'messenger-avatar');
      if (item.jobState) avatar.classList.add('messenger-job-' + item.jobState);
      avatar.setAttribute('aria-hidden', 'true');
      row.append(avatar, details);
      if(item.job){
        row.dataset.inboxJob=String(item.id);
        const badge=make('span','','unread-messages');
        badge.hidden=true;
        row.append(badge);
      }
      row.onclick = () => selectThread(item);
      content.append(row);
    }
    void refreshCounts();
    if (!items.length) content.append(make('p', searching ? 'No staff match your search.' : 'No conversations yet.', 'messenger-empty'));
  }
  function showSearch() {
    const query = get('Search').value.trim().toLowerCase();
    showRows(people.filter(person => name(person).toLowerCase().includes(query))
      .map(person => ({id:person.id,title:name(person),subtitle:''})));
  }
  async function render() {
    const current = ++revision;
    if (panel.hidden || !profile) return;
    status.textContent = '';
    delete status.dataset.countError;
    clearContent();
    content.setAttribute('aria-busy', 'true');
    try {
      flags = await call('flags');
      if (revision !== current) return;
      if (!flags.direct) {
        if (thread && !thread.job) thread = null;
        searching = false;
        jobs.checked = true;
      }
      jobs.disabled = !flags.direct;
      const inbox = !thread && !searching;
      get('Filters').hidden = !inbox || !flags.direct;
      content.setAttribute('aria-label', inbox ? 'Conversations' : searching ? 'Staff results' : 'Message history');
      content.classList.toggle('messenger-history', Boolean(thread));
      get('Back').hidden = inbox;
      get('New').hidden = !inbox || !flags.direct;
      get('SearchLabel').hidden = !searching;
      const title = thread?.title || (searching ? 'New message' : 'Messages');
      const linked = Boolean(thread?.job && thread.completed && thread.inRecentRequests);
      get('Title').textContent = title;
      get('Title').hidden = linked;
      get('JobLink').textContent = title;
      get('JobLink').hidden = !linked;
      get('Participants').hidden = !thread?.job || !thread.participants?.length;
      get('Participants').textContent = thread?.participants?.join(', ') || '';
      get('Compose').hidden = !thread;
      get('Plus').hidden = !flags.files;
      if (searching || (inbox && flags.direct)) {
        people = await call('people');
        if (revision !== current) return;
      }
      if (searching) {
        showSearch();
      } else if (inbox) {
        const [direct, history] = await Promise.all([flags.direct ? call('inbox') : [], jobs.checked ? call('jobs') : []]);
        if (revision !== current) return;
        showRows([
          ...direct.map(item => ({id:item.peer,title:name(people.find(person=>person.id===item.peer)),subtitle:item.body || 'Attachment'})),
          ...history.map(jobItem)
        ]);
      } else {
        const target = {p_target:String(thread.id)};
        const [chat, attachments, transport] = await Promise.all([
          call(thread.job?'job_log':'thread',target),
          thread.job ? call('job_files',target) : [],
          thread.job ? rpc('transport_notes',{p_id:thread.id}) : {data:[]}
        ]);
        if (revision !== current) return;
        if (transport.error) throw new Error(transport.error.message);
        const messages = [...chat,...attachments,...(transport.data||[])].sort(
          (a,b)=>new Date(a.created_at)-new Date(b.created_at));
        for (const message of messages) {
          const mine = message.mine || message.sender === profile.id;
          const bubble = make('article','','messenger-bubble'+(mine?' messenger-mine':''));
          const author = mine ? 'You' : message.author || (message.audience ? 'Supervisor' : thread.job
            ? 'Job participant' : thread.title);
          bubble.append(make('small',author+' · '+time(message.created_at)),make('p',message.body));
          if (message.attachment) {
            const {name,data,type} = message.attachment;
            const bytes = Uint8Array.from(atob(data), char=>char.charCodeAt(0));
            const url = objectUrl(new Blob([bytes],{type:'application/octet-stream'}));
            const link = make('a',name);
            link.href = url;
            link.download = name;
            bubble.append(link);
            if (/^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm))$/.test(type)) {
              const media = make(type.startsWith('image/')?'img':'video','');
              media.src = objectUrl(new Blob([bytes],{type}));
              media.alt = name;
              media.controls = true;
              bubble.append(media);
            }
          }
          content.append(bubble);
        }
        content.scrollTop = content.scrollHeight;
        if (thread.job && !document.hidden && revision === current) {
          const through = chat.reduce((latest, item) => Math.max(latest, Number(item.comment_id) || 0), 0);
          if (through) {
            const {error} = await rpc('read_job_messages', {p_id:thread.id, p_through:through});
            if (!error && revision === current) onRead(thread.id);
          }
        }
        if (!messages.length) {
          content.append(make('p', thread.job ? 'No messages for this job.' : 'No messages yet.', 'messenger-empty'));
        }
        if (file && flags.files) status.textContent = 'Attached ' + file.name;
      }
    } catch (error) {
      if (revision === current) status.textContent = error.message;
    } finally {
      if (revision === current) content.removeAttribute('aria-busy');
    }
  }
  function reveal(){
    const wasHidden=panel.hidden;
    panel.hidden = false;
    launch.hidden = true;
    syncModal();
    fitViewport();
    get('Minimize').focus();
    if(wasHidden)onToggle(true);
  }
  launch.onclick=()=>{reveal();render();};
  async function openJob(id){
    if(!profile||!/^\d+$/.test(String(id)))return;
    reveal();
    const current=++revision;
    clearContent();
    get('Compose').hidden=true;
    status.textContent='Opening conversation…';
    try{
      const history=await call('jobs');
      if(current!==revision)return;
      const job=history.find(j=>String(j.id)===String(id));
      if(job)return selectThread(jobItem(job));
    }catch{if(current!==revision)return;}
    thread=null;searching=false;file=null;jobs.checked=true;onToggle();
    await render();
    if(current+1===revision)status.textContent='This conversation is unavailable.';
  }
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden&&!panel.hidden&&thread?.job&&!sending)void render();
  });
  get('Minimize').onclick = () => minimize(true);
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      minimize(true);
    } else if (event.key === 'Tab' && compact.matches) {
      const controls = [...panel.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')]
        .filter(element => element.tabIndex >= 0 && !element.matches(':disabled') &&
          element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
      const boundary = event.shiftKey ? controls[0] : controls.at(-1);
      if (document.activeElement === boundary) {
        event.preventDefault();
        (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
    }
  });
  function inbox(){
    thread = null;
    searching = false;
    file = null;
    get('Minimize').focus();
    onToggle();
    return render();
  }
  get('Back').onclick = inbox;
  get('New').onclick = () => {
    searching = true;
    onToggle();
    const search = get('Search');
    search.value = '';
    get('SearchLabel').hidden = false;
    search.focus();
    render();
  };
  get('Search').oninput = showSearch;
  get('JobLink').onclick = () => {
    if (!thread?.job || !thread.completed || !thread.inRecentRequests) return;
    minimize();
    openCompletedJob(thread);
  };
  jobs.onchange = render;
  get('Text').oninput = () => { if (thread) drafts.set(key(thread),get('Text').value); };
  get('Plus').onclick = () => get('File').click();
  get('File').onchange = () => {
    const selected = get('File').files[0];
    get('File').value = '';
    if (!flags.files || !thread || !selected) return;
    if (selected.size>512*1024) { status.textContent='Choose a file up to 512 KB.'; return; }
    file = selected;
    status.textContent = 'Attached '+file.name;
  };
  get('Compose').onsubmit = async event => {
    event.preventDefault();
    if (sending || !thread || (!thread.job && !flags.direct)) return;
    const current = thread, actor = profile;
    const body = get('Text').value.trim();
    const selected = flags.files ? file : null;
    if (!body && !selected) return;
    sending = true;
    try {
      const attachment = selected ? {
        name:selected.name,type:selected.type,
        data:btoa(Array.from(new Uint8Array(await selected.arrayBuffer()),byte=>String.fromCharCode(byte)).join(''))
      } : null;
      if (profile !== actor) return;
      if(current.job&&!attachment){
        const {error}=await rpc('send_dispatch_message',{p_id:current.id,p_body:body,p_private:false});
        if(error)throw new Error(error.message);
      }else{
        await call(current.job?'job_send':'send',{p_target:String(current.id),p_body:body,p_attachment:attachment});
      }
      if (profile !== actor) return;
      drafts.delete(key(current));
      if (thread===current) {
        get('Text').value='';
        file=null;
        render();
      }
    } catch (error) {
      if (profile === actor && thread === current) status.textContent=error.message;
    } finally { sending=false; }
  };
  let swipe;
  get('Bar').addEventListener('touchstart',event=>{ swipe=event.touches[0].clientY; },{passive:true});
  get('Bar').addEventListener('touchend',event=>{
    if (event.changedTouches[0].clientY-swipe>55) minimize(true);
  });
  function reset(account) {
    profile=account;
    thread=null;
    flags={};
    people=[];
    file=null;
    searching=false;
    drafts=new Map();
    jobs.checked=true;
    get('Text').value='';
    clearContent();
    minimize();
  }
  return {reset,openJob,refreshCounts,close:()=>minimize(true),
    depth:()=>panel.hidden?0:thread||searching?2:1,
    showInbox:()=>{jobs.checked=true;reveal();return inbox();}
  };
}
