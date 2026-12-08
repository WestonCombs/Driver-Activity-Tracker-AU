import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { supabaseUrl, supabasePublishableKey } from './config.js';

const posts = ['Paulding South 1','Paulding South 2','Tillman 1','Tillman 2','Paulding North','ACR1','ACR2','ADC2 POST','ADC3 POST'];
const buildings = {
  'ADC2 POST': ['SSNR','Sec Storage','Se','Sw','Ne','Nw','Firewatch','Building rover'],
  'ADC3 POST': ['SSNR','Sec Storage','Se','Sw','Ne','Firewatch','Building rover']
};
const services = ['Break relief','Restroom relief','Supply delivery','Supervisor assistance','Incident assistance','Other'];
const activities = ['Relief at a post','Taking a break','Traveling to offsite location','Traveling to get gas','Reporting an observation','Reporting an incident','Other'];
const views = { post: 'ACO / Post', driver: 'Relief / Rover Driver', operations: 'Operations' };
const get = id => document.getElementById(id);
const entry = get('entry');
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const say = message => { get('notice').textContent = message; };
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
let client, profile, busy = false, generation = 0, previousRows = '';

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function options(select, values) {
  select.replaceChildren(new Option('Choose…', ''), ...values.map(value => new Option(value)));
}

function syncLocation() {
  const show = profile?.role === 'post' || title.value === 'Relief at a post';
  get('locationLabel').hidden = !show;
  location.required = show;
  if (!show) location.value = '';
  const choices = buildings[location.value];
  options(building, choices || []);
  get('buildingLabel').hidden = !choices;
  building.required = Boolean(choices);
}

function badge(job) {
  return node('span', job.status, 'tag ' + job.status.toLowerCase().replace(' ', '-'));
}

function details(job) {
  const el = node('details');
  el.append(node('summary', 'Details'));
  el.append(node('small', (job.kind === 'request' ? 'Request' : 'Activity') + ' #' + job.id + ' · ' + job.requester));
  el.append(node('small', 'Submitted / started ' + format(job.created_at)));
  if (job.claimed_at && job.kind === 'request') el.append(node('small', 'Claimed ' + format(job.claimed_at)));
  if (job.completed_at) {
    const minutes = Math.floor((new Date(job.completed_at) - new Date(job.claimed_at || job.created_at)) / 60000);
    el.append(node('small', 'Completed ' + format(job.completed_at) + ' · ' + minutes + ' min'));
  }
  if (job.notes) el.append(node('p', job.notes));
  return el;
}

function item(job, action, handler, disabled = false) {
  const el = node('article', '', 'item');
  el.append(badge(job), node('p', job.title), node('p', [where(job), job.driver_name || job.requester].filter(Boolean).join(' · '), 'muted'), details(job));
  if (action) {
    const button = node('button', action);
    button.disabled = disabled;
    button.onclick = handler;
    el.append(button);
  }
  return el;
}

function sheet(jobs, historyPage, hasNext) {
  const table = node('table');
  const head = table.createTHead().insertRow();
  for (const label of ['Service / Location', 'Driver', 'Status']) {
    const th = node('th', label);
    th.scope = 'col';
    head.append(th);
  }
  const body = table.createTBody();
  for (const job of jobs) {
    const row = body.insertRow();
    const service = row.insertCell();
    service.append(node('strong', job.title));
    if (where(job)) service.append(node('small', where(job)));
    service.append(details(job));
    row.insertCell().textContent = job.driver_name || 'Unassigned';
    row.insertCell().append(badge(job));
  }
  const wrap = node('div', '', 'sheet');
  wrap.append(table);
  if (!jobs.length) wrap.append(node('p', 'No records on this page.'));
  const paging = node('div', '', 'toolbar');
  if (historyPage > 0) {
    const newer = node('button', 'Newer history', 'secondary');
    newer.onclick = () => { page--; refresh(); };
    paging.append(newer);
  }
  if (hasNext) {
    const older = node('button', 'Older history', 'secondary');
    older.onclick = () => { page++; refresh(); };
    paging.append(older);
  }
  wrap.append(paging);
  return wrap;
}

let page = 0;
async function refresh() {
  if (!profile) return;
  const current = ++generation;
  const currentProfile = profile;
  const [open, finished] = await Promise.all([
    client.from('jobs').select('*').neq('status','Complete').order('created_at'),
    client.from('jobs').select('*').eq('status','Complete').order('id',{ascending:false}).range(page * 30, page * 30 + 30)
  ]);
  if (generation !== current || profile !== currentProfile) return;
  if (open.error || finished.error) { say('Could not refresh. Check your connection.'); return; }
  const jobs = [...open.data, ...finished.data.slice(0,30)];
  const key = JSON.stringify([page, jobs, finished.data.length]);
  if (key === previousRows) return;
  previousRows = key;
  const records = get('records');
  const active = get('active');
  active.replaceChildren();
  if (profile.role === 'operations') {
    records.replaceChildren(sheet(jobs, page, finished.data.length > 30));
    return;
  }
  const mine = profile.role === 'driver' && jobs.find(job => job.status === 'In progress' && job.driver === profile.id);
  get('submitJob').disabled = Boolean(mine);
  if (mine) active.append(item(mine, 'Mark finished', () => {
    if (window.confirm('Are you sure you want to finish this item?')) mutate('finish_job', {p_id: mine.id});
  }));
  records.replaceChildren(node('h3', profile.role === 'post' ? 'Your requests' : 'Request queue and recent work'));
  const visible = jobs.filter(job => job !== mine);
  for (const job of visible) {
    const claim = profile.role === 'driver' && job.status === 'Pending';
    records.append(item(job, claim ? 'Claim request' : '', () => mutate('claim_job', {p_id: job.id}), Boolean(mine)));
  }
  if (!visible.length) records.append(node('p', 'No items yet.', 'muted'));
}

async function mutate(name, args) {
  if (busy) return false;
  busy = true;
  try {
    const {error} = await client.rpc(name, args);
    say(error ? error.message : 'Saved.');
    await refresh();
    return !error;
  } finally { busy = false; }
}

async function showSession(session) {
  const current = ++generation;
  profile = null;
  previousRows = '';
  page = 0;
  get('workspace').hidden = true;
  get('login').hidden = Boolean(session);
  get('identity').textContent = 'Staff sign-in';
  entry.reset();
  if (!session) return;
  get('workspace').hidden = false;
  get('view').textContent = 'Checking account…';
  entry.hidden = true;
  get('active').replaceChildren();
  get('records').replaceChildren();
  const {data, error} = await client.from('staff').select('id,name,role').eq('id',session.user.id).maybeSingle();
  if (current !== generation) return;
  if (error || !data) {
    get('view').textContent = 'Staff access unavailable';
    say(error ? error.message : 'Ask your administrator to assign this account a staff role.');
    return;
  }
  profile = data;
  say('');
  get('identity').textContent = profile.name;
  get('view').textContent = views[profile.role];
  if (profile.role !== 'operations') {
    const post = profile.role === 'post';
    get('formTitle').textContent = post ? 'New service request' : 'Start your own activity';
    get('titleLabel').textContent = post ? 'Service needed' : 'Action';
    get('submitJob').textContent = post ? 'Send request' : 'Start activity';
    options(title, post ? services : activities);
    options(location, posts);
    syncLocation();
    entry.hidden = false;
  }
  await refresh();
}

if (!supabaseUrl || !supabasePublishableKey) {
  say('Setup required. Add your Supabase project URL and publishable key in config.js.');
} else {
  client = createClient(supabaseUrl, supabasePublishableKey);
  get('login').onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const {error} = await client.auth.signInWithPassword({email: fields.get('email'), password: fields.get('password')});
    if (error) say(error.message);
    else form.reset();
  };
  get('logout').onclick = async () => {
    const {error} = await client.auth.signOut();
    say(error ? error.message : 'Signed out.');
  };
  title.onchange = location.onchange = syncLocation;
  entry.onsubmit = async event => {
    event.preventDefault();
    if (await mutate('create_job', {p_title:title.value,p_location:location.value,p_building:building.value,p_notes:notes.value.trim()})) {
      entry.reset();
      syncLocation();
    }
  };
  client.auth.onAuthStateChange((event, session) => {
    if (['INITIAL_SESSION','SIGNED_IN','SIGNED_OUT'].includes(event)) setTimeout(() => {
      if (event !== 'SIGNED_IN' || profile?.id !== session?.user.id) showSession(session);
    }, 0);
  });
  setInterval(() => { if (!document.hidden && !busy) refresh(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !busy) refresh(); });
}
