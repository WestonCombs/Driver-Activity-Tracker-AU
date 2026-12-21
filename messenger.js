export function setupMessenger(rpc, openCompletedJob) {
  const get = name => document.getElementById('messenger' + name);
  const panel = document.getElementById('messenger');
  const content = get('Content');
  const status = get('Status');
  const jobs = get('Jobs');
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
  function minimize() {
    panel.hidden = true;
    get('Launch').hidden = !profile;
    ++revision;
  }
  function showRows(items) {
    clearContent();
    for (const item of items) {
      const row = make('button','','messenger-row');
      row.type = 'button';
      const details = make('span','');
      details.append(make('strong',item.title),make('small',item.subtitle));
      row.append(make('span',item.job ? '▣' : item.title.slice(0,1),'messenger-avatar'),details);
      row.onclick = () => {
        thread = item;
        searching = false;
        file = null;
        get('Text').value = drafts.get(key(item)) || '';
        render();
      };
      content.append(row);
    }
    if (!items.length) content.append(make('p','No conversations found.'));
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
    clearContent();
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
      get('Filters').hidden = !inbox;
      get('Back').hidden = inbox;
      get('New').hidden = !inbox || !flags.direct;
      get('SearchLabel').hidden = !searching;
      const title = thread?.title || (searching ? 'New message' : 'Messages');
      const linked = Boolean(thread?.job && thread.completed);
      get('Title').textContent = title;
      get('Title').hidden = linked;
      get('JobLink').textContent = title;
      get('JobLink').hidden = !linked;
      get('Participants').hidden = !thread?.job || !thread.participants?.length;
      get('Participants').textContent = thread?.participants?.join(', ') || '';
      get('Compose').hidden = !thread || Boolean(thread.completed);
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
          ...history.map(job=>({id:job.id,job:true,title:job.title,completed:job.status==='Complete',
            completedAt:job.completed_at || job.created_at, participants:job.participants,
            subtitle:job.completed_at ? 'Finished ' + time(job.completed_at) : '● Active'}))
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
        if (thread.job && !messages.length) {
          status.textContent = 'No communications were made during this job.';
        }
        if (file && flags.files) status.textContent = 'Attached ' + file.name;
      }
    } catch (error) {
      if (revision === current) status.textContent = error.message;
    }
  }
  get('Launch').onclick = () => {
    panel.hidden = false;
    get('Launch').hidden = true;
    render();
  };
  get('Minimize').onclick = minimize;
  get('Back').onclick = () => { thread=null; searching=false; file=null; render(); };
  get('New').onclick = () => { searching=true; get('Search').value=''; render(); };
  get('Search').oninput = showSearch;
  get('JobLink').onclick = () => {
    if (!thread?.job || !thread.completed) return;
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
      await call(current.job?'job_send':'send',{p_target:String(current.id),p_body:body,p_attachment:attachment});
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
    if (event.changedTouches[0].clientY-swipe>55) minimize();
  });
  return account => {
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
  };
}
