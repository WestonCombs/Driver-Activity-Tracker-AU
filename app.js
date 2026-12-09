import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { supabaseUrl, supabasePublishableKey } from './config.js';

const views = { post: 'Officer', driver: 'Driver', operations: 'Operator' };
const screens = { post: 'Service Requests', driver: 'Driver Activity', glance: 'At a Glance',
  details: 'More Details', options: 'Manage dropdown options' };
const statuses = { Pending: 'pending', 'In progress': 'in-progress', Complete: 'complete' };
const activityColumns = ['ID', 'Type', 'Requested by', 'Location', 'Service / Action',
  'Assigned to', 'Status', 'Requested / Started', 'Claimed', 'Completed', 'Duration', 'Notes'];
const newestFirst = (a, b) => new Date(b.created_at) - new Date(a.created_at) || b.id - a.id;
const originalOptions = [
  ...['Relief at a post', 'Taking a break', 'Traveling to offsite location', 'Traveling to get gas',
    'Reporting an observation', 'Reporting an incident', 'Other'].map((label, index) =>
    ({ category: 'action', label, requires_location: index === 0 })),
  ...['Break relief', 'Restroom relief', 'Supply delivery', 'Supervisor assistance',
    'Incident assistance', 'Other'].map(label => ({ category: 'service', label })),
  ...['Paulding South 1', 'Paulding South 2', 'Tillman 1', 'Tillman 2', 'Paulding North',
    'ACR1', 'ACR2'].map(label => ({ category: 'location', label })),
  { category: 'location', label: 'ADC2 POST',
    buildings: ['SSNR', 'Sec Storage', 'Se', 'Sw', 'Ne', 'Nw', 'Firewatch', 'Building rover'] },
  { category: 'location', label: 'ADC3 POST',
    buildings: ['SSNR', 'Sec Storage', 'Se', 'Sw', 'Ne', 'Firewatch', 'Building rover'] }
];
const get = id => document.getElementById(id);
const entry = get('entry');
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const say = message => { get('notice').textContent = message; };
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
const duration = job => Math.floor((new Date(job.completed_at) - new Date(job.claimed_at || job.created_at)) / 60000) + ' min';
let client, profile, busy = false, generation = 0, previousRows = '';
let viewRole, screen, catalog = [], catalogKey = '', operatorMultiUserControls = false;
let catalogState;
const accountMenu = get('accountMenu');
const menuButton = accountMenu.querySelector('summary');
const optionManager = get('optionManager');
const previewUser = get('previewUser');
const editor = get('optionEditor');
const exportButton = get('exportExcel');
const fields = editor.elements;
const choicesFor = category => catalog.filter(option => option.category === category);
const canWork = () => Boolean(profile && viewRole !== 'operations' &&
  (catalogState === 'shared' || catalogState === 'legacy') &&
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

async function showView(role, nextScreen = role === 'operations' ? 'glance' : role) {
  viewRole = role;
  screen = nextScreen;
  ++generation;
  previousRows = '';
  page = 0;
  previewUser.value = role;
  const preview = profile.role === 'operations' && role !== 'operations';
  const operator = role === 'operations';
  get('roleLabel').textContent = '[' + (preview ? 'previewing ' : '') + views[role] + ']';
  get('roleLabel').hidden = false;
  get('screen').textContent = screens[screen];
  get('home').hidden = !operator;
  get('exitPreview').textContent = preview ? 'Exit ' + views[role] + ' Preview' : '';
  get('exitPreview').hidden = !preview;
  for (const id of ['previewLabel', 'glanceMenu', 'manageOptions']) get(id).hidden = !operator;
  get('active').replaceChildren();
  get('records').replaceChildren();
  optionManager.hidden = screen !== 'options';
  get('moreDetails').hidden = screen !== 'glance';
  exportButton.hidden = screen !== 'details';
  entry.hidden = operator;
  entry.reset();
  const post = role === 'post';
  get('formTitle').textContent = post ? 'New service request' : 'Start your own activity';
  get('titleLabel').textContent = post ? 'Service needed' : 'Action';
  get('submitJob').textContent = post ? 'Send request' : 'Start activity';
  get('submitJob').disabled = true;
  get('previewStatus').hidden = profile.role !== 'operations' || role === 'operations' || operatorMultiUserControls;
  if (role !== 'operations') syncEntryOptions();
  else if (screen === 'options' && catalogState === 'shared') syncEditorOptions(true);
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
    el.append(node('small', 'Completed ' + format(job.completed_at) + ' · ' + duration(job)));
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

function activityTable(labels, className) {
  const table = node('table', '', className);
  const head = table.createTHead().insertRow();
  for (const label of labels) {
    const th = node('th', label);
    th.scope = 'col';
    head.append(th);
  }
  return table;
}

function sheet(jobs, historyPage, hasNext) {
  const table = activityTable(['Service / Location', 'Driver', 'Status'], 'compact-table');
  const body = table.createTBody();
  for (const job of jobs) {
    const row = body.insertRow();
    const service = row.insertCell();
    service.append(node('strong', job.title));
    if (where(job)) service.append(node('small', where(job)));
    row.insertCell().textContent = job.driver_name || 'Unassigned';
    row.insertCell().append(badge(job));
  }
  const wrap = node('div', '', 'sheet');
  wrap.append(table);
  if (!jobs.length) wrap.append(node('p', 'No records on this page.'));
  appendPaging(wrap, historyPage, hasNext);
  return wrap;
}

function appendPaging(wrap, historyPage, hasNext) {
  if (!historyPage && !hasNext) return;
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
}

function activityValues(job) {
  const request = job.kind === 'request';
  return [(request ? 'REQ-' : 'ACT-') + String(job.id).padStart(3, '0'),
    request ? 'Request' : 'Driver activity', request ? job.requester : '—', where(job) || '—',
    job.title, job.driver_name || '—', job.status, format(job.created_at),
    request ? format(job.claimed_at) : '—', format(job.completed_at), job.completed_at ? duration(job) : '—',
    job.notes || '—'];
}

function detailedSheet(jobs, counts, hasNext) {
  const wrap = node('section', '', 'sheet');
  wrap.append(node('h2', 'All activity'));
  const totals = node('div', '', 'activity-totals');
  for (const [status, count] of Object.entries(counts)) {
    const card = node('div', '', 'activity-total activity-row-' + statuses[status]);
    card.append(node('strong', String(count)), node('small', status));
    totals.append(card);
  }
  wrap.append(totals);
  const table = activityTable(activityColumns, 'activity-table');
  const scroll = node('div', '', 'activity-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', 'All activity records');
  const body = table.createTBody();
  for (const job of [...jobs].sort(newestFirst)) {
    const row = body.insertRow();
    row.className = 'activity-row-' + statuses[job.status];
    const values = activityValues(job);
    values[activityColumns.indexOf('Status')] = badge(job);
    for (const value of values) row.insertCell().append(value);
  }
  scroll.append(table);
  wrap.append(scroll);
  if (!jobs.length) wrap.append(node('p', 'No activity yet.'));
  appendPaging(wrap, page, hasNext);
  return wrap;
}

async function exportActivity() {
  if (profile?.role !== 'operations' || screen !== 'details' || exportButton.disabled) return;
  const person = profile;
  const stillViewing = () => profile === person && screen === 'details';
  exportButton.disabled = true;
  exportButton.textContent = 'Exporting…';
  try {
    const { utils, writeFileXLSX } = await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs');
    const jobs = [];
    let beforeId;
    while (stillViewing()) {
      let query = client.from('jobs').select('*').order('id', {ascending: false}).limit(500);
      if (beforeId !== undefined) query = query.lt('id', beforeId);
      const { data, error } = await query;
      if (error) throw error;
      if (!data.length) break;
      jobs.push(...data);
      beforeId = data.at(-1).id;
    }
    if (!stillViewing()) return;
    const sheet = utils.aoa_to_sheet([activityColumns, ...jobs.sort(newestFirst).map(activityValues)]);
    const lastColumn = utils.encode_col(activityColumns.length - 1);
    sheet['!autofilter'] = { ref: 'A1:' + lastColumn + (jobs.length + 1) };
    sheet['!cols'] = [12, 17, 22, 28, 28, 22, 15, 24, 24, 24, 12, 40].map(wch => ({wch}));
    const book = utils.book_new();
    utils.book_append_sheet(book, sheet, 'All activity');
    writeFileXLSX(book, 'driver-activity-' + new Date().toISOString().slice(0, 10) + '.xlsx');
  } catch {
    if (stillViewing()) say('Could not export activity. Try again.');
  } finally {
    exportButton.disabled = false;
    exportButton.textContent = 'Export to Excel';
  }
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
  const detailed = screen === 'details';
  const managing = screen === 'options';
  const [open, finished, available, controls, pending, inProgress] = await Promise.all([
    managing ? null : jobsForView(client.from('jobs').select('*')).neq('status','Complete').order('created_at'),
    managing ? null : jobsForView(client.from('jobs').select('*', detailed ? {count: 'exact'} : {}))
      .eq('status','Complete').order('id',{ascending:false}).range(page * 30, page * 30 + 30),
    client.from('job_options').select('id,category,label,requires_location,buildings').order('id'),
    profile.role === 'operations' ? client.rpc('operator_controls_enabled') : { data: false },
    detailed ? client.from('jobs').select('id', {count: 'exact', head: true}).eq('status', 'Pending') : null,
    detailed ? client.from('jobs').select('id', {count: 'exact', head: true}).eq('status', 'In progress') : null
  ]);
  if (generation !== current || profile !== currentProfile) return;
  const legacy = ['PGRST205', '42P01'].includes(available.error?.code);
  if (!available.error || legacy) {
    catalogState = legacy ? 'legacy' : 'shared';
    editor.hidden = legacy;
    get('optionSetup').hidden = !legacy;
    const availableOptions = legacy ? originalOptions : available.data;
    const nextCatalog = JSON.stringify(availableOptions);
    if (nextCatalog !== catalogKey) {
      catalog = availableOptions;
      catalogKey = nextCatalog;
      if (viewRole !== 'operations') syncEntryOptions();
      else if (!legacy) syncEditorOptions();
    }
  } else {
    say('Could not load dropdown options.');
  }
  operatorMultiUserControls = catalogState === 'shared' && controls.data === true;
  get('previewStatus').hidden = profile.role !== 'operations' || viewRole === 'operations' || operatorMultiUserControls;
  if (catalogState === 'shared' && controls.error) say('Could not load preview settings.');
  if (managing) return;
  if (open.error || finished.error || pending?.error || inProgress?.error) {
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
  const counts = detailed ? { Pending: pending.count, 'In progress': inProgress.count, Complete: finished.count } : null;
  const key = JSON.stringify([page, jobs, finished.data.length, canWork(), counts]);
  if (key === previousRows) return;
  previousRows = key;
  const records = get('records');
  const active = get('active');
  active.replaceChildren();
  if (viewRole === 'operations') {
    const hasNext = finished.data.length > 30;
    records.replaceChildren(detailed ? detailedSheet(jobs, counts, hasNext) : sheet(jobs, page, hasNext));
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
  screen = null;
  catalog = [];
  catalogKey = '';
  catalogState = undefined;
  operatorMultiUserControls = false;
  previousRows = '';
  page = 0;
  get('workspace').hidden = true;
  get('login').hidden = Boolean(session);
  accountMenu.hidden = !session;
  accountMenu.open = false;
  for (const id of ['home', 'previewLabel', 'glanceMenu', 'manageOptions', 'exitPreview', 'moreDetails', 'roleLabel']) get(id).hidden = true;
  exportButton.hidden = true;
  get('previewStatus').hidden = true;
  optionManager.hidden = true;
  editor.hidden = true;
  get('optionSetup').hidden = true;
  get('screen').textContent = 'Staff sign-in';
  entry.reset();
  if (!session) return;
  get('workspace').hidden = false;
  get('screen').textContent = 'Checking account…';
  entry.hidden = true;
  get('active').replaceChildren();
  get('records').replaceChildren();
  const {data, error} = await client.from('staff').select('id,name,role').eq('id',session.user.id).maybeSingle();
  if (current !== generation) return;
  if (error || !data) {
    get('screen').textContent = 'Staff access unavailable';
    say(error ? error.message : 'Ask your administrator to assign this account a staff role.');
    return;
  }
  profile = data;
  say('');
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
    accountMenu.open = false;
    const {error} = await client.auth.signOut();
    say(error ? error.message : 'Signed out.');
  };
  previewUser.onchange = () => {
    if (profile?.role !== 'operations' || !Object.hasOwn(views, previewUser.value)) return;
    accountMenu.open = false;
    showView(previewUser.value);
    get('screen').focus();
  };
  const navigate = nextScreen => {
    if (profile?.role !== 'operations') return;
    accountMenu.open = false;
    showView('operations', nextScreen);
    get('screen').focus();
  };
  get('home').onclick = get('glanceMenu').onclick = get('exitPreview').onclick = () => navigate('glance');
  get('moreDetails').onclick = () => navigate('details');
  exportButton.onclick = exportActivity;
  get('manageOptions').onclick = () => navigate('options');
  document.addEventListener('click', event => {
    if (accountMenu.open && !accountMenu.contains(event.target)) accountMenu.open = false;
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && accountMenu.open) {
      accountMenu.open = false;
      menuButton.focus();
    }
  });
  fields.category.onchange = () => syncEditorOptions(true);
  fields.option.onchange = syncEditorFields;
  editor.onsubmit = async event => {
    event.preventDefault();
    if (profile?.role !== 'operations' || viewRole !== 'operations' || catalogState !== 'shared') return;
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
    if (profile?.role !== 'operations' || viewRole !== 'operations' || catalogState !== 'shared') return;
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
      p_notes: notes.value.trim(), ...(catalogState === 'shared' ? {p_view: role} : {})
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
