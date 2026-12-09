import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { supabaseUrl, supabasePublishableKey, trackerGatewayUrl } from './config.js';

const views = { post: 'Officer', driver: 'Driver', supervisor: 'Supervisor', admin: 'Admin' };
const screens = { post: 'Service Requests', driver: 'Driver Activity', glance: 'At a Glance',
  details: 'More Details', options: 'Manage dropdown options', audit: 'Audit Log', recent: 'Recent requests' };
const statuses = { Pending: 'pending', 'In progress': 'in-progress', Complete: 'complete' };
const activityColumns = ['ID', 'Type', 'Requested by', 'Location', 'Service / Action',
  'Assigned to', 'Status', 'Requested / Started', 'Claimed', 'Completed', 'Duration', 'Notes'];
const newestFirst = (a, b) => new Date(b.created_at) - new Date(a.created_at) || b.id - a.id;
const get = id => document.getElementById(id);
const entry = get('entry');
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const say = message => { get('notice').textContent = message; };
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
const duration = job => Math.floor((new Date(job.completed_at) - new Date(job.claimed_at || job.created_at)) / 60000) + ' min';
const time = value => value ? new Date(value).toLocaleTimeString('en-US',
  {hour: 'numeric', minute: '2-digit', second: '2-digit'}).replace(/\s/g, '') : '—';
const shifts = {morning: [6, 14], afternoon: [14, 22], overnight: [22, 30], day: [0, 24]};
const activityPageSize = 30;
const expandedJobs = new Set();
let activitySelection;

function dateKey(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(part => String(part).padStart(2, '0')).join('-');
}

function dateAt(date, hour = 0) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day, hour);
}

function currentSelection(now = new Date()) {
  const hour = now.getHours();
  const date = dateKey(now);
  if (hour < 6) {
    const previous = dateAt(date);
    previous.setDate(previous.getDate() - 1);
    return {date: dateKey(previous), shift: 'overnight'};
  }
  return {date, shift: hour < 14 ? 'morning' : hour < 22 ? 'afternoon' : 'overnight'};
}

function activityQuery(query, selection) {
  const [start, end] = shifts[selection.shift];
  return query.gte('created_at', dateAt(selection.date, start).toISOString())
    .lt('created_at', dateAt(selection.date, end).toISOString());
}

function selectActivity(selection) {
  activitySelection = selection;
  get('activityDate').value = selection.date;
  get('activityShift').value = selection.shift;
  get('previousDate').disabled = get('nextDate').disabled = true;
  expandedJobs.clear();
  page = 0;
  previousRows = '';
  get('records').replaceChildren();
}
let client, profile, busy = false, generation = 0, previousRows = '';
let viewRole, screen, catalog = [], catalogKey = '', operatorMultiUserControls = false;
let catalogState;
let nameReturnScreen;
let auditPage = 0;
let selectedBlock;
let loadedSessionId;
const accountMenu = get('accountMenu');
const menuButton = accountMenu.querySelector('summary');
const optionManager = get('optionManager');
const previewUser = get('previewUser');
const editor = get('optionEditor');
const nameEditor = get('nameEditor');
const exportButton = get('exportExcel');
const fields = editor.elements;
const choicesFor = category => catalog.filter(option => option.category === category);
const elevated = () => profile?.role === 'supervisor' || profile?.role === 'admin';
const ownDriver = job => job.driver_session ? job.driver_session === profile.session_id : job.driver === profile.id;
const canWork = () => Boolean(profile && viewRole !== 'operations' &&
  catalogState === 'shared' && (!elevated() || operatorMultiUserControls));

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

async function showView(role, nextScreen = role === 'operations' ? 'glance' : role, selection = currentSelection()) {
  const keepEntry = role === viewRole && (nextScreen === 'recent' || screen === 'recent');
  viewRole = role;
  screen = nextScreen;
  ++generation;
  previousRows = '';
  page = 0;
  previewUser.value = role;
  const preview = elevated() && role !== 'operations';
  const operator = role === 'operations';
  get('roleLabel').textContent = '[' + (preview ? 'previewing ' : '') + views[operator ? profile.role : role] + ']';
  get('roleLabel').hidden = false;
  get('workspace').hidden = false;
  get('screen').textContent = screens[screen];
  get('home').hidden = screen !== 'recent';
  get('recentMenu').hidden = operator || screen === 'recent';
  get('exitPreview').textContent = preview ? 'Exit ' + views[role] + ' Preview' : '';
  get('exitPreview').hidden = !preview;
  for (const id of ['previewLabel', 'glanceMenu', 'manageOptions']) get(id).hidden = !operator;
  get('glanceMenu').hidden = !operator || screen === 'glance';
  get('changeName').hidden = elevated();
  get('auditMenu').hidden = !operator || profile.role !== 'admin';
  get('auditPanel').hidden = screen !== 'audit';
  get('blockEditor').hidden = true;
  auditPage = 0;
  get('active').replaceChildren();
  get('records').replaceChildren();
  optionManager.hidden = screen !== 'options';
  get('moreDetails').hidden = screen !== 'glance';
  get('backToGlance').hidden = screen !== 'details';
  get('activityFilters').hidden = screen !== 'glance' && screen !== 'details';
  if (!get('activityFilters').hidden) {
    get('activityDate').max = dateKey(new Date());
    selectActivity(selection);
  }
  exportButton.hidden = screen !== 'details';
  (role === 'driver' ? get('records') : get('entryPosition')).after(entry);
  entry.hidden = screen !== 'post';
  if (!keepEntry) entry.reset();
  const post = role === 'post';
  get('formTitle').textContent = post ? 'New service request' : 'Start my own activity';
  get('titleLabel').textContent = post ? 'Service needed' : 'Action';
  get('submitJob').textContent = post ? 'Send request' : 'Start activity';
  get('submitJob').disabled = true;
  get('previewStatus').hidden = !preview || operatorMultiUserControls;
  if (role !== 'operations') syncEntryOptions();
  else if (screen === 'options' && catalogState === 'shared') syncEditorOptions(true);
  await refresh();
}

function badge(job, label = job.status) {
  return node('span', label, 'tag ' + job.status.toLowerCase().replace(' ', '-'));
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

const dialog = get('actionDialog');
const dialogForm = get('dialogForm');
const commentBody = get('commentBody');
const commentVisibilityLabel = get('commentVisibilityLabel');
get('dialogCancel').onclick = () => dialog.close('cancel');
commentBody.addEventListener('input', () => {
  commentVisibilityLabel.hidden = !commentBody.value.trim();
});

function setupDialog(title, action) {
  dialogForm.reset();
  get('dialogTitle').textContent = title;
  get('dialogSubmit').textContent = action;
  get('dialogSubmit').hidden = !action;
  get('dialogSubmit').disabled = false;
  get('commentFields').hidden = true;
  commentBody.required = false;
  commentVisibilityLabel.hidden = true;
  get('commentList').replaceChildren();
  get('dialogError').textContent = '';
  dialog.returnValue = '';
  dialog.showModal();
}

function confirmAction(title, action) {
  setupDialog(title, action);
  return new Promise(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue === 'accept');
    dialogForm.onsubmit = event => {
      event.preventDefault();
      dialog.close('accept');
    };
  });
}

async function jobDialog(job, finish = false) {
  const write = viewRole !== 'operations' && job.status !== 'Complete' && canWork();
  setupDialog((finish ? 'Finish job' : 'Comments') + ' · ' + job.title,
    finish ? 'Finish job' : write ? 'Post comment' : '');
  const token = Symbol();
  dialog.token = token;
  dialog.onclose = () => { dialog.token = null; };
  get('commentFields').hidden = !write;
  get('commentLabel').textContent = finish ? 'Comment (optional)' : 'Comment';
  commentBody.required = !finish && write;
  dialogForm.onsubmit = async event => {
    event.preventDefault();
    const body = commentBody.value.trim();
    if (!finish && !body) return;
    get('dialogSubmit').disabled = true;
    try {
      const {error} = finish && !body
        ? await client.rpc('finish_job', {p_id: job.id})
        : await client.rpc(finish ? 'finish_job_with_comment' : 'comment_on_job',
          {p_id: job.id, p_body: body, p_private: get('commentVisibility').value === 'private'});
      if (dialog.token !== token) return;
      if (error) { get('dialogError').textContent = error.message; return; }
      dialog.close();
      say(finish ? 'Job finished.' : 'Comment posted.');
      await refresh();
    } finally { if (dialog.token === token) get('dialogSubmit').disabled = false; }
  };
  if (finish) return;
  const {data, error} = await client.rpc('job_comments', {p_id: job.id});
  if (!dialog.open || dialog.token !== token) return;
  const list = get('commentList');
  if (error) { get('dialogError').textContent = error.message; return; }
  if (!data.length) list.append(node('p', 'No comments to show.', 'muted'));
  for (const comment of data) {
    const row = node('article');
    row.append(node('strong', comment.author), node('small', format(comment.created_at) +
      (comment.private ? ' · Private' : ' · Public')), node('p', comment.body));
    list.append(row);
  }
}

function commentButton(job) {
  const button = node('button', 'Comments', 'secondary');
  button.type = 'button';
  button.onclick = () => jobDialog(job);
  return button;
}

function item(job) {
  const el = node('article', '', 'item');
  el.dataset.jobId = job.id;
  el.dataset.title = job.title;
  el.dataset.destination = where(job);
  el.tabIndex = -1;
  el.append(badge(job), node('p', job.title), node('p', [where(job), job.driver_name || job.requester].filter(Boolean).join(' · '), 'muted'), details(job));
  if (job.claimed_at && job.driver_name) {
    el.insertBefore(node('small', 'Claimed by ' + job.driver_name + ' at ' + format(job.claimed_at)), el.lastChild);
  }
  el.append(commentButton(job));
  return el;
}

function driverItem(job, action, handler, disabled, current = false) {
  const card = node('article', '', `item driver-item driver-item-${statuses[job.status]}`);
  const heading = node('div', '', 'driver-item-heading');
  heading.append(badge(job), node(current ? 'h3' : 'h4', job.title, 'driver-item-title'));
  const context = [where(job), job.driver_name || job.requester].filter(Boolean).join(' · ');
  if (context) heading.append(node('p', context, 'muted'));
  if (job.status === 'Pending') heading.append(node('p', 'Requested ' + format(job.created_at), 'muted'));

  card.append(heading, details(job));
  if (action) {
    const button = node('button', action, 'driver-item-action');
    button.type = 'button';
    button.disabled = disabled;
    button.onclick = handler;
    card.append(button);
  }
  if (ownDriver(job) || job.creator_session === profile.session_id) card.append(commentButton(job));
  return card;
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

function eventSection(title, entries) {
  const section = node('section', '', 'event-section');
  const fields = node('dl', '', 'event-fields');
  for (const [label, value] of entries) {
    const field = node('div');
    field.append(node('dt', label), node('dd', value));
    fields.append(field);
  }
  section.append(node('h3', title), fields);
  return section;
}

function eventDetails(job) {
  const [id, type, requester, location, title, driver, , started, claimed, completed, elapsed, notes] = activityValues(job);
  const panel = node('div', '', 'event-panel');
  const heading = node('div', '', 'event-heading');
  const identity = node('div');
  identity.append(node('p', `${id} · ${type}`, 'event-meta'), node('strong', title, 'event-title'));
  heading.append(identity, badge(job));

  const assignment = [['Location', location]];
  const timing = [[job.kind === 'request' ? 'Requested' : 'Started', started]];
  if (job.kind === 'request') {
    assignment.push(['Requested by', requester]);
    timing.push(['Claimed', claimed]);
  }
  assignment.push(['Assigned to', driver]);
  timing.push(['Completed', completed], ['Duration', elapsed]);

  panel.append(heading, eventSection('Assignment', assignment), eventSection('Timing', timing));
  if (job.notes?.trim()) {
    const note = node('section', '', 'event-section event-notes');
    note.append(node('h3', 'Notes'), node('p', notes));
    panel.append(note);
  }
  panel.append(commentButton(job));
  return panel;
}

function sheet(jobs, hasNext) {
  const table = activityTable(['', 'Time Created', 'Details', 'Driver', 'Status'], 'compact-table');
  table.tHead.rows[0].cells[0].setAttribute('aria-label', 'Event details');
  const body = table.createTBody();
  for (const job of jobs) {
    const row = body.insertRow();
    const toggle = node('button', '', 'secondary row-toggle');
    toggle.type = 'button';
    row.insertCell().append(toggle);
    row.insertCell().textContent = time(job.created_at);
    const service = row.insertCell();
    service.append(node('strong', job.title));
    const name = job.kind === 'request' ? job.requester : job.driver_name || job.requester;
    service.append(node('small', [where(job), name && '(' + name + ')'].filter(Boolean).join(' ')));
    row.insertCell().textContent = job.driver_name || 'Unassigned';
    row.insertCell().append(badge(job, job.status + ' - ' +
      time(job.completed_at || job.claimed_at || job.created_at)));
    const expanded = body.insertRow();
    expanded.id = 'event-details-' + job.id;
    const cell = expanded.insertCell();
    cell.colSpan = table.tHead.rows[0].cells.length;
    cell.append(eventDetails(job));
    const updateToggle = () => {
      const open = expandedJobs.has(job.id);
      expanded.hidden = !open;
      toggle.textContent = open ? '▼' : '▶';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', (open ? 'Hide' : 'Show') + ' details for ' + job.title);
    };
    toggle.setAttribute('aria-controls', expanded.id);
    toggle.onclick = () => {
      if (expandedJobs.has(job.id)) expandedJobs.delete(job.id);
      else expandedJobs.add(job.id);
      updateToggle();
    };
    updateToggle();
  }
  const wrap = node('div', '', 'sheet');
  wrap.append(table);
  if (!jobs.length) wrap.append(node('p', 'No activity for this selection.'));
  appendPaging(wrap, page, hasNext);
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
  wrap.append(node('h2', 'Activity for current selection'));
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
  scroll.setAttribute('aria-label', 'Activity records for current selection');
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
  if (!jobs.length) wrap.append(node('p', 'No activity for this selection.'));
  appendPaging(wrap, page, hasNext);
  return wrap;
}

async function exportActivity() {
  if (!elevated() || screen !== 'details' || exportButton.disabled) return;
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

function auditTable(title, columns, rows) {
  const section = node('section', '', 'sheet');
  section.append(node('h2', title));
  if (!rows.length) {
    section.append(node('p', 'No records.'));
    return section;
  }
  const scroll = node('div', '', 'activity-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', title);
  const table = activityTable(columns, 'activity-table');
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().append(value);
  }
  scroll.append(table);
  section.append(scroll);
  return section;
}

function chooseBlock(event, kind) {
  selectedBlock = {event, kind};
  const form = get('blockEditor');
  form.reset();
  get('blockTitle').textContent = kind === 'ip' ? 'Ban IP ' + event.ip : 'Block session ' + event.session_id;
  form.hidden = false;
  form.elements.reason.focus();
}

async function refreshAudit(current) {
  if (profile?.role !== 'admin') return;
  const [events, blocks] = await Promise.all([
    client.from('tracker_audit').select('*').order('id', {ascending: false}).range(auditPage * 50, auditPage * 50 + 50),
    client.from('tracker_blocks').select('*').is('lifted_at', null)
      .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString()).order('id', {ascending: false})
  ]);
  if (generation !== current) return;
  if (events.error || blocks.error) {
    say('Could not load the audit log or active blocks.');
    return;
  }
  const key = JSON.stringify([auditPage, events.data, blocks.data]);
  if (key === previousRows) return;
  previousRows = key;
  const rows = events.data.slice(0, 50).map(event => {
    const actions = node('div', '', 'editor-buttons');
    if (event.session_id !== profile.session_id) {
      const block = node('button', 'Block session', 'secondary');
      block.onclick = () => chooseBlock(event, 'session');
      actions.append(block);
    }
    if (event.ip) {
      const ban = node('button', 'Ban IP', 'secondary');
      ban.onclick = () => chooseBlock(event, 'ip');
      actions.append(ban);
    }
    return [format(event.occurred_at), event.action, views[event.role], event.display_name || '—',
      event.session_id, event.ip || '—', String(event.job_id ?? '—'), event.detail || '—', actions];
  });
  const audit = auditTable('Recent events',
    ['Time', 'Action', 'Role', 'Display name', 'Session', 'IP', 'Job ID', 'Detail', 'Actions'], rows);
  const paging = node('div', '', 'toolbar');
  if (auditPage > 0) {
    const newer = node('button', 'Newer events', 'secondary');
    newer.onclick = () => { auditPage--; refresh(); };
    paging.append(newer);
  }
  if (events.data.length > 50) {
    const older = node('button', 'Older events', 'secondary');
    older.onclick = () => { auditPage++; refresh(); };
    paging.append(older);
  }
  if (paging.childElementCount) audit.append(paging);
  get('auditRecords').replaceChildren(audit);
  get('activeBlocks').replaceChildren(auditTable('Active blocks', ['Target', 'Type', 'Reason', 'Created', 'Expires', 'Action'],
    blocks.data.map(block => {
      const lift = node('button', 'Lift block', 'secondary');
      lift.onclick = async () => {
        if (screen === 'audit' && profile?.role === 'admin' && await confirmAction('Lift this block?', 'Lift block')) {
          save(() => client.rpc('tracker_lift_block', {p_id: block.id}));
        }
      };
      return [block.ip || block.session_id, block.ip ? 'IP' : 'Session', block.reason,
        format(block.created_at), block.expires_at ? format(block.expires_at) : 'Never', lift];
    })));
}

let page = 0;
function jobsForView(query) {
  if (viewRole === 'post') return query.or('creator_session.eq.' + profile.session_id + ',and(creator_session.is.null,creator.eq.' + profile.id + ')');
  if (viewRole === 'driver') return query.or('driver_session.eq.' + profile.session_id + ',and(driver_session.is.null,driver.eq.' + profile.id + '),status.eq.Pending');
  return query;
}

async function refreshActivity(current) {
  const selection = activitySelection;
  const detailed = screen === 'details';
  const today = dateKey(new Date());
  const start = dateAt(selection.date);
  const tomorrow = dateAt(selection.date, 24);
  const [records, earlier, later, ...totals] = await Promise.all([
    activityQuery(client.from('jobs').select('*'), selection)
      .order('created_at', {ascending: false}).order('id', {ascending: false})
      .range(page * activityPageSize, (page + 1) * activityPageSize),
    client.from('jobs').select('created_at').lt('created_at', start.toISOString())
      .order('created_at', {ascending: false}).limit(1),
    selection.date < today
      ? client.from('jobs').select('created_at').gte('created_at', tomorrow.toISOString())
        .lt('created_at', dateAt(today, 24).toISOString()).order('created_at').limit(1)
      : {data: []},
    ...(detailed ? Object.keys(statuses).map(status =>
      activityQuery(client.from('jobs').select('id', {count: 'exact', head: true}), selection)
        .eq('status', status)) : [])
  ]);
  if (generation !== current) return;
  if ([records, earlier, later, ...totals].some(result => result.error)) {
    say('Could not refresh activity. Check your connection.');
    return;
  }
  const previous = earlier.data[0] && dateKey(new Date(earlier.data[0].created_at));
  const next = selection.date < today && (later.data[0] ? dateKey(new Date(later.data[0].created_at)) : today);
  get('activityDate').max = today;
  for (const [id, date] of [['previousDate', previous], ['nextDate', next]]) {
    const button = get(id);
    button.disabled = !date;
    button.onclick = () => changeActivity({...selection, date});
  }
  const counts = detailed
    ? Object.fromEntries(Object.keys(statuses).map((status, index) => [status, totals[index].count]))
    : null;
  const key = JSON.stringify([page, records.data, counts]);
  if (key === previousRows) return;
  previousRows = key;
  const jobs = records.data.slice(0, activityPageSize);
  const hasNext = records.data.length > activityPageSize;
  get('records').replaceChildren(detailed ? detailedSheet(jobs, counts, hasNext) : sheet(jobs, hasNext));
}

function changeActivity(selection) {
  say('');
  selectActivity(selection);
  refresh();
}

async function chooseActivityDate(event) {
  const input = event.currentTarget;
  const date = input.value;
  const selection = activitySelection;
  const today = dateKey(new Date());
  if (date === selection.date) return;
  if (date === today) {
    changeActivity({...selection, date});
    return;
  }
  if (!date || !input.validity.valid || date > today) {
    input.value = selection.date;
    say('Choose today or an earlier date with activity.');
    return;
  }
  const {data, error} = await activityQuery(client.from('jobs').select('id'), {date, shift: 'day'}).limit(1);
  if (activitySelection !== selection || input.value !== date || get('activityFilters').hidden) return;
  if (error || !data.length) {
    input.value = selection.date;
    say(error ? 'Could not check this date. Try again.' : 'No activity on that date. Choose another date.');
    return;
  }
  changeActivity({...selection, date});
}

async function refresh() {
  if (!profile || !viewRole || !screen) return;
  const current = ++generation;
  const currentProfile = profile;
  const access = await client.rpc('staff_role');
  if (generation !== current || profile !== currentProfile) return;
  if (access.error) {
    say('Could not verify tracker access. Check your connection.');
    return;
  }
  if (access.data !== profile.role) {
    viewRole = null;
    get('workspace').hidden = true;
    get('home').hidden = true;
    for (const id of ['previewLabel', 'glanceMenu', 'manageOptions', 'exitPreview', 'auditMenu', 'recentMenu', 'changeName']) get(id).hidden = true;
    get('screen').textContent = 'Tracker access unavailable';
    say('Your session can no longer access the tracker. Sign out or contact an administrator.');
    return;
  }
  if (screen === 'audit') {
    await refreshAudit(current);
    return;
  }
  if (screen === 'glance' || screen === 'details') {
    await refreshActivity(current);
    return;
  }
  const managing = screen === 'options';
  const recent = screen === 'recent';
  const scopedJobs = managing ? null : jobsForView(client.from('jobs').select('*'));
  const [result, available, controls] = await Promise.all([
    recent ? scopedJobs.eq('status', 'Complete')
      .order('completed_at', {ascending: false, nullsFirst: false}).order('id', {ascending: false})
      .range(page * activityPageSize, (page + 1) * activityPageSize)
      : scopedJobs?.neq('status', 'Complete').order('created_at'),
    client.from('job_options').select('id,category,label,requires_location,buildings').order('id'),
    elevated() ? client.rpc('operator_controls_enabled') : { data: false }
  ]);
  if (generation !== current || profile !== currentProfile) return;
  if (!available.error) {
    catalogState = 'shared';
    editor.hidden = false;
    const availableOptions = available.data;
    const nextCatalog = JSON.stringify(availableOptions);
    if (nextCatalog !== catalogKey) {
      catalog = availableOptions;
      catalogKey = nextCatalog;
      if (viewRole !== 'operations') syncEntryOptions();
      else syncEditorOptions();
    }
  } else {
    say('Could not load dropdown options.');
  }
  operatorMultiUserControls = catalogState === 'shared' && controls.data === true;
  get('previewStatus').hidden = !elevated() || viewRole === 'operations' || operatorMultiUserControls;
  if (catalogState === 'shared' && controls.error) say('Could not load preview settings.');
  if (managing) return;
  if (result.error) {
    if (!canWork()) {
      get('submitJob').disabled = true;
      for (const button of get('active').querySelectorAll('button')) button.disabled = true;
      for (const button of get('records').querySelectorAll('.item button')) button.disabled = true;
      previousRows = '';
    }
    say('Could not refresh jobs. Check your connection.');
    return;
  }
  const hasNext = recent && result.data.length > activityPageSize;
  const jobs = recent ? result.data.slice(0, activityPageSize) : result.data;
  const key = JSON.stringify([page, jobs, hasNext, canWork()]);
  if (key === previousRows) return;
  previousRows = key;
  const records = get('records');
  if (recent) {
    records.replaceChildren(node('h3', 'Completed jobs'));
    for (const job of jobs) records.append(viewRole === 'driver' ? driverItem(job) : item(job));
    if (!jobs.length) records.append(node('p', 'No completed jobs to show.', 'muted'));
    appendPaging(records, page, hasNext);
    return;
  }
  const active = get('active');
  active.replaceChildren();
  const mine = viewRole === 'driver' && jobs.find(job => job.status === 'In progress' && ownDriver(job));
  get('submitJob').disabled = !canWork() || Boolean(mine);
  entry.hidden = viewRole === 'driver' && Boolean(mine);
  if (mine) active.append(node('h3', 'Current job'), driverItem(mine, 'Finish job', () => jobDialog(mine, true), !canWork(), true));
  records.replaceChildren(node('h3', viewRole === 'post' ? 'Your requests' : 'Request queue'));
  const visible = jobs.filter(job => job !== mine);
  if (viewRole === 'driver') visible.sort((a, b) => Number(b.status === 'Pending') - Number(a.status === 'Pending'));
  for (const job of visible) {
    if (viewRole === 'driver') {
      const claim = job.status === 'Pending' ? 'Claim request' : '';
      records.append(driverItem(job, claim, () => mutate('claim_job', {p_id: job.id}, 'Request claimed.'), !canWork() || Boolean(mine)));
    } else {
      records.append(item(job));
    }
  }
  if (!visible.length) records.append(node('p', viewRole === 'driver' ? 'No requests are waiting.' : 'You have no open requests.', 'muted'));
}

async function save(operation, success = 'Saved.') {
  if (busy) return false;
  busy = true;
  try {
    const {error} = await operation();
    say(error ? error.message : success);
    await refresh();
    return !error;
  } finally { busy = false; }
}

function mutate(name, args, success) {
  if (!canWork()) return false;
  return save(() => client.rpc(name, args), success);
}

function editName(initial) {
  accountMenu.open = false;
  nameReturnScreen = screen;
  ++generation;
  screen = null;
  get('workspace').hidden = true;
  get('screen').textContent = initial ? 'Set display name' : 'Change display name';
  get('cancelName').hidden = initial;
  get('changeName').hidden = true;
  get('recentMenu').hidden = true;
  nameEditor.elements.displayName.value = profile.name ?? '';
  nameEditor.hidden = false;
  nameEditor.elements.displayName.focus();
}

function openStaffView() {
  nameEditor.hidden = true;
  return showView(elevated() ? 'operations' : profile.role, nameReturnScreen ?? undefined);
}

function sessionId(session) {
  const payload = session?.access_token?.split('.')[1];
  if (!payload) return null;
  try { return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).session_id; }
  catch { return null; }
}

async function showSession(session) {
  if (dialog.open) dialog.close();
  const current = ++generation;
  loadedSessionId = sessionId(session);
  profile = null;
  viewRole = null;
  screen = null;
  nameReturnScreen = null;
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
  for (const id of ['home', 'previewLabel', 'glanceMenu', 'manageOptions', 'auditMenu', 'recentMenu', 'changeName',
    'exitPreview', 'moreDetails', 'roleLabel', 'auditPanel']) get(id).hidden = true;
  nameEditor.hidden = true;
  exportButton.hidden = true;
  get('previewStatus').hidden = true;
  optionManager.hidden = true;
  editor.hidden = true;
  get('screen').textContent = 'Staff sign-in';
  entry.reset();
  if (!session) return;
  get('screen').textContent = 'Checking account…';
  entry.hidden = true;
  get('active').replaceChildren();
  get('records').replaceChildren();
  const {data, error} = await client.rpc('tracker_session');
  if (current !== generation) return;
  if (error || !data) {
    get('screen').textContent = 'Staff access unavailable';
    say(error ? error.message : 'Ask your administrator to assign this account a staff role.');
    return;
  }
  profile = data;
  say('');
  if (!profile.name && !elevated()) {
    get('roleLabel').textContent = '[' + views[profile.role] + ']';
    get('roleLabel').hidden = false;
    editName(true);
    return;
  }
  await openStaffView();
}

if (!supabaseUrl || !supabasePublishableKey || !trackerGatewayUrl) {
  say('Setup required. Add your Supabase project URL, publishable key, and tracker gateway URL in config.js.');
} else {
  const supabaseOrigin = new URL(supabaseUrl).origin;
  client = createClient(supabaseUrl, supabasePublishableKey, {
    global: {fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === supabaseOrigin && url.pathname.startsWith('/rest/v1/')) {
        return fetch(new URL(url.pathname + url.search, trackerGatewayUrl), init);
      }
      return fetch(input, init);
    }}
  });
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
    const {error} = await client.auth.signOut({scope: 'local'});
    say(error ? error.message : 'Signed out.');
  };
  previewUser.onchange = () => {
    if (!elevated() || !['post', 'driver'].includes(previewUser.value)) return;
    accountMenu.open = false;
    showView(previewUser.value);
    get('screen').focus();
  };
  const navigate = (nextScreen, selection) => {
    if (!elevated() || (nextScreen === 'audit' && profile.role !== 'admin')) return;
    accountMenu.open = false;
    showView('operations', nextScreen, selection);
    get('screen').focus();
  };
  const navigateStaff = nextScreen => {
    if (viewRole !== 'post' && viewRole !== 'driver') return;
    accountMenu.open = false;
    showView(viewRole, nextScreen);
    get('screen').focus();
  };
  get('glanceMenu').onclick = get('exitPreview').onclick = () => navigate('glance');
  get('home').onclick = () => screen === 'recent' ? navigateStaff(viewRole) : navigate('glance');
  get('recentMenu').onclick = () => navigateStaff('recent');
  get('moreDetails').onclick = () => navigate('details', activitySelection);
  get('backToGlance').onclick = () => navigate('glance', activitySelection);
  get('activityShift').onchange = event => changeActivity({...activitySelection, shift: event.target.value});
  get('activityDate').onchange = chooseActivityDate;
  get('activityDate').onclick = event => event.currentTarget.showPicker?.();
  exportButton.onclick = exportActivity;
  get('manageOptions').onclick = () => navigate('options');
  get('auditMenu').onclick = () => navigate('audit');
  get('changeName').onclick = () => { if (!elevated() && profile && screen) editName(false); };
  get('cancelName').onclick = () => { if (profile?.name) openStaffView(); };
  nameEditor.onsubmit = async event => {
    event.preventDefault();
    const name = nameEditor.elements.displayName.value.trim();
    if (!name) { say('Enter a display name.'); return; }
    if (!profile || elevated() || busy) return;
    const person = profile;
    busy = true;
    try {
      const {data, error} = await client.rpc('tracker_session', {p_name: name});
      if (profile !== person) return;
      if (error) { say(error.message); return; }
      profile = data;
      say('');
      await openStaffView();
    } finally { busy = false; }
  };
  get('cancelBlock').onclick = () => { get('blockEditor').hidden = true; selectedBlock = null; };
  get('blockEditor').onsubmit = async event => {
    event.preventDefault();
    if (profile?.role !== 'admin' || screen !== 'audit' || !selectedBlock || busy) return;
    const form = event.currentTarget;
    const reason = form.elements.reason.value.trim();
    if (!reason) { say('Enter a reason for the block.'); return; }
    const expires = form.elements.expires.value;
    const selection = selectedBlock;
    const saved = await save(() => client.rpc('tracker_add_block', {
      p_event: selection.event.id, p_kind: selection.kind, p_reason: reason,
      p_expires: expires ? new Date(expires).toISOString() : null
    }));
    if (saved && selectedBlock === selection) get('cancelBlock').click();
  };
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
    if (!elevated() || screen !== 'options' || catalogState !== 'shared') return;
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
    if (!elevated() || screen !== 'options' || catalogState !== 'shared') return;
    const existing = selectedOption();
    if (existing && await confirmAction('Remove "' + existing.label + '" from the dropdown?', 'Remove option')) {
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
    const submittedFrom = generation;
    const requestCards = () => [...get('records').querySelectorAll('[data-job-id]')];
    const existingIds = new Set(requestCards().map(card => card.dataset.jobId));
    const job = {
      p_title: title.value, p_location: location.value, p_building: building.value,
      p_notes: notes.value.trim(), p_view: role
    };
    const destination = where({location: job.p_location, building: job.p_building});
    const confirmation = role === 'post'
      ? `Request sent for ${job.p_title}${destination ? ' at ' + destination : ''}.`
      : 'Activity started.';
    const saved = await mutate('create_job', job, confirmation);
    if (saved && profile === person && viewRole === role && generation === submittedFrom) {
      entry.reset();
      syncLocation();
      if (role === 'post') {
        requestCards().reverse().find(card => !existingIds.has(card.dataset.jobId)
          && card.dataset.title === job.p_title && card.dataset.destination === destination)?.focus();
      }
    }
  };
  client.auth.onAuthStateChange((event, session) => {
    if (['INITIAL_SESSION','SIGNED_IN','SIGNED_OUT'].includes(event)) setTimeout(() => {
      if (event !== 'SIGNED_IN' || !loadedSessionId || loadedSessionId !== sessionId(session)) showSession(session);
    }, 0);
  });
  setInterval(() => { if (!document.hidden && !busy) refresh(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !busy) refresh(); });
}
