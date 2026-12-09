import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { supabaseUrl, supabasePublishableKey } from './config.js';

const views = { post: 'Officer', driver: 'Driver', operations: 'Operator' };
const get = id => document.getElementById(id);
const entry = get('entry');
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const say = message => { get('notice').textContent = message; };
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
let client, profile, busy = false, generation = 0, previousRows = '';
let viewRole, catalog = [], catalogKey = '', operatorMultiUserControls = false;
const previewUser = get('previewUser');
const editor = get('optionEditor');
const fields = editor.elements;
const choicesFor = category => catalog.filter(option => option.category === category);
const canWork = () => Boolean(profile && viewRole !== 'operations' &&
  (profile.role !== 'operations' || operatorMultiUserControls));

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function options(select, values) {
  const previous = select.value;
  select.replaceChildren(new Option('Choose…', ''), ...values.map(value => new Option(value)));
  if (values.includes(previous)) select.value = previous;
}

function syncLocation() {
  const action = choicesFor('action').find(option => option.label === title.value);
  const show = viewRole === 'post' || Boolean(action?.requires_location);
  get('locationLabel').hidden = !show;
  location.required = show;
  if (!show) location.value = '';
  const places = choicesFor('location').find(option => option.label === location.value)?.buildings || [];
  options(building, places);
  get('buildingLabel').hidden = places.length === 0;
  building.required = places.length > 0;
}

function syncEntryOptions() {
  options(title, choicesFor(viewRole === 'post' ? 'service' : 'action').map(option => option.label));
  options(location, choicesFor('location').map(option => option.label));
  syncLocation();
}

function selectedOption() {
  return catalog.find(option => String(option.id) === fields.option.value && option.category === fields.category.value);
}

function syncEditorFields() {
  const option = selectedOption();
  fields.label.value = option?.label ?? '';
  fields.requiresLocation.checked = option?.requires_location ?? false;
  fields.buildings.value = option?.buildings.join('\n') ?? '';
  get('requiresLocationLabel').hidden = fields.category.value !== 'action';
  get('buildingsLabel').hidden = fields.category.value !== 'location';
  get('saveOption').textContent = option ? 'Save changes' : 'Add option';
  get('removeOption').hidden = !option;
}

function syncEditorOptions(reset = false) {
  const previous = fields.option.value;
  const choices = choicesFor(fields.category.value);
  fields.option.replaceChildren(new Option('Add a new option', ''), ...choices.map(option => new Option(option.label, option.id)));
  if (!reset && choices.some(option => String(option.id) === previous)) fields.option.value = previous;
  if (reset || fields.option.value !== previous) syncEditorFields();
}

async function showView(role) {
  viewRole = role;
  ++generation;
  previousRows = '';
  page = 0;
  previewUser.value = role;
  get('view').textContent = views[role];
  get('active').replaceChildren();
  get('records').replaceChildren();
  get('optionManager').hidden = role !== 'operations';
  entry.hidden = role === 'operations';
  entry.reset();
  const post = role === 'post';
  get('formTitle').textContent = post ? 'New service request' : 'Start your own activity';
  get('titleLabel').textContent = post ? 'Service needed' : 'Action';
  get('submitJob').textContent = post ? 'Send request' : 'Start activity';
  get('submitJob').disabled = true;
  get('previewStatus').hidden = profile.role !== 'operations' || role === 'operations' || operatorMultiUserControls;
  if (role === 'operations') syncEditorOptions(true);
  else syncEntryOptions();
  await refresh();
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
function jobsForView(query) {
  if (viewRole === 'post') return query.eq('creator', profile.id);
  if (viewRole === 'driver') return query.or('driver.eq.' + profile.id + ',status.eq.Pending');
  return query;
}

async function refresh() {
  if (!profile) return;
  const current = ++generation;
  const currentProfile = profile;
  const [open, finished, available, controls] = await Promise.all([
    jobsForView(client.from('jobs').select('*')).neq('status','Complete').order('created_at'),
    jobsForView(client.from('jobs').select('*')).eq('status','Complete').order('id',{ascending:false}).range(page * 30, page * 30 + 30),
    client.from('job_options').select('id,category,label,requires_location,buildings').order('id'),
    profile.role === 'operations' ? client.rpc('operator_controls_enabled') : { data: false }
  ]);
  if (generation !== current || profile !== currentProfile) return;
  operatorMultiUserControls = controls.data === true;
  get('previewStatus').hidden = profile.role !== 'operations' || viewRole === 'operations' || operatorMultiUserControls;
  if (available.error || controls.error) say('Could not load dropdown options or preview settings.');
  if (!available.error) {
    const nextCatalog = JSON.stringify(available.data);
    if (nextCatalog !== catalogKey) {
      catalog = available.data;
      catalogKey = nextCatalog;
      if (viewRole === 'operations') syncEditorOptions();
      else syncEntryOptions();
    }
  }
  if (open.error || finished.error) {
    if (!canWork()) {
      get('submitJob').disabled = true;
      for (const button of get('active').querySelectorAll('button')) button.disabled = true;
      for (const button of get('records').querySelectorAll('.item button')) button.disabled = true;
      previousRows = '';
    }
    say('Could not refresh jobs. Check your connection.');
    return;
  }
  const jobs = [...open.data, ...finished.data.slice(0,30)];
  const key = JSON.stringify([page, jobs, finished.data.length, canWork()]);
  if (key === previousRows) return;
  previousRows = key;
  const records = get('records');
  const active = get('active');
  active.replaceChildren();
  if (viewRole === 'operations') {
    records.replaceChildren(sheet(jobs, page, finished.data.length > 30));
    return;
  }
  const mine = viewRole === 'driver' && jobs.find(job => job.status === 'In progress' && job.driver === profile.id);
  get('submitJob').disabled = !canWork() || Boolean(mine);
  if (mine) active.append(item(mine, 'Mark finished', () => {
    if (window.confirm('Are you sure you want to finish this item?')) mutate('finish_job', {p_id: mine.id});
  }, !canWork()));
  records.replaceChildren(node('h3', viewRole === 'post' ? 'Your requests' : 'Request queue and recent work'));
  const visible = jobs.filter(job => job !== mine);
  for (const job of visible) {
    const claim = viewRole === 'driver' && job.status === 'Pending';
    records.append(item(job, claim ? 'Claim request' : '', () => mutate('claim_job', {p_id: job.id}), !canWork() || Boolean(mine)));
  }
  if (!visible.length) records.append(node('p', 'No items yet.', 'muted'));
}

async function save(operation) {
  if (busy) return false;
  busy = true;
  try {
    const {error} = await operation();
    say(error ? error.message : 'Saved.');
    await refresh();
    return !error;
  } finally { busy = false; }
}

function mutate(name, args) {
  if (!canWork()) return false;
  return save(() => client.rpc(name, args));
}

async function showSession(session) {
  const current = ++generation;
  profile = null;
  viewRole = null;
  catalog = [];
  catalogKey = '';
  operatorMultiUserControls = false;
  previousRows = '';
  page = 0;
  get('workspace').hidden = true;
  get('login').hidden = Boolean(session);
  get('previewLabel').hidden = true;
  get('previewStatus').hidden = true;
  get('optionManager').hidden = true;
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
  get('previewLabel').hidden = profile.role !== 'operations';
  await showView(profile.role);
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
  previewUser.onchange = () => {
    if (profile?.role === 'operations' && Object.hasOwn(views, previewUser.value)) showView(previewUser.value);
  };
  fields.category.onchange = () => syncEditorOptions(true);
  fields.option.onchange = syncEditorFields;
  editor.onsubmit = async event => {
    event.preventDefault();
    if (profile?.role !== 'operations' || viewRole !== 'operations') return;
    const existing = selectedOption();
    const category = fields.category.value;
    const label = fields.label.value.trim();
    const buildings = category === 'location'
      ? [...new Set(fields.buildings.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))]
      : [];
    if (!label) { say('Enter an option label.'); return; }
    if (buildings.some(value => Array.from(value).length > 80)) {
      say('Building locations must be 80 characters or fewer.');
      return;
    }
    const values = { category, label, buildings, requires_location: category === 'action' && fields.requiresLocation.checked };
    const saved = await save(() => existing
      ? client.from('job_options').update(values).eq('id', existing.id).select('id').single()
      : client.from('job_options').insert(values));
    if (saved && viewRole === 'operations' && fields.category.value === category &&
      fields.option.value === (existing ? String(existing.id) : '')) syncEditorFields();
  };
  get('removeOption').onclick = async () => {
    if (profile?.role !== 'operations' || viewRole !== 'operations') return;
    const existing = selectedOption();
    if (existing && window.confirm('Remove "' + existing.label + '" from the dropdown?')) {
      await save(() => client.from('job_options').delete().eq('id', existing.id).select('id').single());
    }
  };
  title.onchange = syncLocation;
  location.onchange = () => {
    building.value = '';
    syncLocation();
  };
  entry.onsubmit = async event => {
    event.preventDefault();
    const role = viewRole;
    const person = profile;
    if (get('submitJob').disabled) return;
    const saved = await mutate('create_job', {
      p_title: title.value, p_location: location.value, p_building: building.value,
      p_notes: notes.value.trim(), p_view: role
    });
    if (saved && profile === person && viewRole === role) {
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
