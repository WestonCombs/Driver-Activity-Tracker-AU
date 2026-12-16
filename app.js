import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { supabaseUrl, supabasePublishableKey, trackerGatewayUrl } from './config.js';

const views = { post: 'Officer', driver: 'Driver', supervisor: 'Supervisor', admin: 'Admin' };
const screens = { post: 'Service Requests', driver: 'Driver Activity', glance: 'At a Glance',
  details: 'More Details', accounts: 'User management', roles: 'Manage roles', options: 'Dropdown options', audit: 'Audit Log', recent: 'Recent requests' };
const statuses = { Pending: 'pending', 'In progress': 'in-progress', Complete: 'complete' };
const activityColumns = ['ID', 'Type', 'Requested by', 'Location', 'Service / Action',
  'Assigned to', 'Status', 'Requested / Started', 'Claimed', 'Completed', 'Duration', 'Notes'];
const newestFirst = (a, b) => new Date(b.created_at) - new Date(a.created_at) || b.id - a.id;
const get = id => document.getElementById(id);
const entry = get('entry');
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const say = (message, success = false) => {
  const notice = get('notice');
  notice.textContent = success ? '✓ ' + message : message;
  notice.classList.toggle('success', success);
};
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
const duration = job => Math.floor((new Date(job.completed_at) - new Date(job.claimed_at || job.created_at)) / 60000) + ' min';
const time = value => value ? new Date(value).toLocaleTimeString('en-US',
  {hour: 'numeric', minute: '2-digit', second: '2-digit'}).replace(/\s/g, '') : '—';
const shifts = {morning: [6, 14], afternoon: [14, 22], overnight: [22, 30], day: [0, 24]};
const activityPageSize = 30;
const jobColumns = '*,requester_profile,driver_profile';
const jobListColumns = jobColumns + ',unread_job_messages';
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
let auditPage = 0;
let selectedBlock;
let loadedSessionId;
let profileReturn;
const appUrl = window.location.origin + window.location.pathname;
let recoveryToken = new URLSearchParams(window.location.hash.slice(1)).get('recovery_token');
let recoveryAuth;
const accountMenu = get('accountMenu');
const menuButton = accountMenu.querySelector('summary');
const optionManager = get('optionManager');
const editor = get('optionEditor');
const exportButton = get('exportExcel');
const fields = editor.elements;
const choicesFor = category => catalog.filter(option => option.category === category);
const elevated = () => profile?.role === 'supervisor' || profile?.role === 'admin';
const ownDriver = job => job.driver_session ? job.driver_session === profile.session_id : job.driver === profile.id;
const ownRequest = job => job.creator_session ? job.creator_session === profile.session_id : job.creator === profile.id;
const participates = job => ownRequest(job) || ownDriver(job);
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
  closeProfileSettings();
  const keepEntry = role === viewRole && (nextScreen === 'recent' || screen === 'recent');
  viewRole = role;
  screen = nextScreen;
  ++generation;
  previousRows = '';
  page = 0;
  const preview = elevated() && role !== 'operations';
  const operator = role === 'operations';
  get('workspace').hidden = false;
  get('screen').textContent = screens[screen];
  get('home').hidden = screen === (operator ? 'glance' : role);
  get('recentMenu').hidden = operator;
  get('glanceMenu').hidden = !operator || screen === 'glance';
  renderProfiles();
  get('directory').hidden = !['roles','accounts'].includes(screen);
  get('auditPanel').hidden = screen !== 'audit';
  get('blockEditor').hidden = true;
  auditPage = 0;
  get('active').replaceChildren();
  get('otherJobs').hidden = true;
  get('otherJobs').replaceChildren();
  get('records').replaceChildren();
  optionManager.hidden = screen !== 'options';
  get('moreDetails').hidden = screen !== 'glance';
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

function showInformation(title, value) {
  get('informationTitle').textContent = title;
  get('informationValue').textContent = value;
  get('informationDialog').showModal();
}

function informationButton(text, title, value) {
  const button = node('button', text, 'inline-link');
  button.type = 'button';
  button.setAttribute('aria-label', title + ' · ' + text);
  button.onclick = () => showInformation(title, value);
  return button;
}

function displayName(person, fallback = '—') {
  return person?.nickname
    ? informationButton(person.nickname, 'Full name', person.full)
    : person?.full || fallback;
}

function jobPerson(job, assigned = Boolean(job.driver)) {
  return assigned ? displayName(job.driver_profile, job.driver_name || 'Unassigned')
    : displayName(job.requester_profile, job.requester);
}

function jobContext(job) {
  const line = node('p', '', 'muted');
  const destination = where(job);
  line.append(destination ? destination + ' · ' : '', jobPerson(job));
  return line;
}

function timeButton(label, timestamp) {
  return informationButton(time(timestamp), label, format(timestamp));
}

function jobTimes(job) {
  const line = node('p', '', 'muted job-times');
  line.append('Requested ', timeButton('Requested', job.created_at));
  if (job.claimed_at) line.append(' · Claimed ', timeButton('Claimed', job.claimed_at));
  return line;
}

function details(job) {
  const el = node('details');
  el.append(node('summary', 'Details'), node('small', 'Requested ' + format(job.created_at)));
  if (job.claimed_at) el.append(node('small', 'Claimed ' + format(job.claimed_at)));
  if (job.completed_at) el.append(node('small', 'Finished ' + format(job.completed_at)));
  return el;
}

function updateJobTimers() {
  for (const clock of get('active').querySelectorAll('[data-started-at]')) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(clock.dataset.startedAt)) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
    const remainder = String(seconds % 60).padStart(2, '0');
    clock.textContent = (hours ? hours + ':' : '') + minutes + ':' + remainder;
  }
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

function finishJobDialog(job) {
  setupDialog('Finish job · ' + job.title, 'Finish job');
  const token = Symbol();
  dialog.token = token;
  dialog.onclose = () => { dialog.token = null; };
  get('commentFields').hidden = false;
  get('commentLabel').textContent = 'Comment (optional)';
  dialogForm.onsubmit = async event => {
    event.preventDefault();
    const body = commentBody.value.trim();
    get('dialogSubmit').disabled = true;
    try {
      const {error} = await (body ? client.rpc('finish_job_with_comment', {
        p_id: job.id, p_body: body, p_private: get('commentVisibility').value === 'private'
      }) : client.rpc('finish_job', {p_id: job.id}));
      if (dialog.token !== token) return;
      if (error) { get('dialogError').textContent = error.message; return; }
      get('active').querySelector('[data-started-at]')?.removeAttribute('data-started-at');
      dialog.close();
      say('Job finished.');
      await refresh();
    } finally { if (dialog.token === token) get('dialogSubmit').disabled = false; }
  };
}

const communicationDialog = get('communicationDialog');
const messageList = get('messageList');
const messageForm = get('messageForm');
const messageError = get('communicationError');
let conversation;

function setUnreadBadge(button, count) {
  const badge = button.querySelector('.unread-messages');
  badge.hidden = count === 0;
  badge.textContent = count || '';
  button.setAttribute('aria-label', count ? 'Communicate, ' + count + ' unread ' +
    (count === 1 ? 'message' : 'messages') : 'Communicate');
}

function omitUnreadCounts(key, value) {
  return key === 'unread_job_messages' ? undefined : value;
}

function updateUnreadBadges(jobs) {
  const counts = new Map(jobs.map(job => [String(job.id), Number(job.unread_job_messages || 0)]));
  for (const button of document.querySelectorAll('[data-communication-job]')) {
    const count = counts.get(button.dataset.communicationJob);
    if (count !== undefined) setUnreadBadge(button, count);
  }
}

function atEndOfConversation() {
  return messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 12;
}

async function markMessagesRead(current) {
  if (!current || current !== conversation || !communicationDialog.open || document.hidden ||
    !current.participant || !current.latest || current.reading ||
    current.readThrough === current.latest || !atEndOfConversation()) return;
  const through = current.latest;
  current.reading = true;
  try {
    const {error} = await client.rpc('read_job_messages', {p_id: current.job.id, p_through: through});
    if (!error && conversation === current && communicationDialog.open) {
      current.readThrough = through;
      if (through === current.latest) updateUnreadBadges([{id: current.job.id, unread_job_messages: 0}]);
    }
  } finally { current.reading = false; }
}

async function refreshConversation(current = conversation) {
  if (!current || current !== conversation || !communicationDialog.open || document.hidden || current.loading) return;
  current.loading = true;
  try {
    const {data, error} = await client.rpc('job_comments', {p_id: current.job.id});
    if (current !== conversation || !communicationDialog.open) return;
    if (error) {
      current.loadError = error.message;
      messageError.textContent = error.message;
      return;
    }
    if (current.loadError && messageError.textContent === current.loadError) messageError.textContent = '';
    current.loadError = null;
    const lastMessage = data.at(-1)?.message_id ?? null;
    if (lastMessage !== current.latest) {
      const follow = atEndOfConversation();
      if (current.latest == null) messageList.replaceChildren();
      if (!data.length) messageList.append(node('p', 'No messages yet.', 'muted'));
      const latest = current.latest;
      const newMessages = latest == null ? data : data.slice(data.findIndex(message => message.message_id === latest) + 1);
      for (const message of newMessages) {
        const row = node('article', '', 'message ' + (message.mine ? 'message-own' : 'message-peer'));
        const meta = node('div', '', 'message-meta');
        meta.append(displayName(message.author_profile, message.author), node('small', format(message.created_at) +
          (message.private ? ' · Private' : '')));
        row.append(meta, node('p', message.body, 'message-bubble'));
        messageList.append(row);
      }
      current.latest = lastMessage;
      if (follow) messageList.scrollTop = messageList.scrollHeight;
    }
    await markMessagesRead(current);
  } finally { current.loading = false; }
}

get('closeCommunication').onclick = () => communicationDialog.close();
communicationDialog.onclose = () => {
  if (communicationDialog.open) return;
  conversation = null;
  messageForm.reset();
  messageList.replaceChildren();
};
messageList.addEventListener('scroll', () => markMessagesRead(conversation));
messageForm.onsubmit = async event => {
  event.preventDefault();
  const current = conversation;
  const input = messageForm.elements.message;
  const draft = input.value;
  const body = draft.trim();
  const send = messageForm.querySelector('button');
  if (!current || !body || send.disabled) return;
  send.disabled = true;
  messageError.textContent = '';
  try {
    const {error} = await client.rpc('comment_on_job', {
      p_id: current.job.id, p_body: body, p_private: messageForm.elements.visibility.value === 'private'
    });
    if (conversation !== current || !communicationDialog.open) return;
    if (error) return (messageError.textContent = error.message);
    if (input.value === draft) input.value = '';
    messageList.scrollTop = messageList.scrollHeight;
    await refreshConversation(current);
    if (conversation === current && communicationDialog.open) input.focus();
  } finally { send.disabled = false; }
};

function communicateButton(job) {
  const button = node('button', 'Communicate', 'secondary communicate-button');
  button.type = 'button';
  button.dataset.communicationJob = job.id;
  const unread = node('span', '', 'unread-messages');
  unread.setAttribute('aria-hidden', 'true');
  button.append(unread);
  setUnreadBadge(button, Number(job.unread_job_messages || 0));
  button.onclick = () => {
    conversation = {job, participant: participates(job)};
    get('communicationTitle').textContent = 'Communicate · ' + job.title;
    messageForm.hidden = !conversation.participant || job.status === 'Complete' || !canWork();
    messageForm.reset();
    messageError.textContent = '';
    messageList.replaceChildren();
    communicationDialog.showModal();
    refreshConversation();
  };
  return button;
}

function item(job) {
  const el = node('article', '', 'item');
  el.dataset.jobId = job.id;
  el.dataset.title = job.title;
  el.dataset.destination = where(job);
  el.tabIndex = -1;
  el.append(badge(job), node('p', job.title), jobContext(job), jobTimes(job), details(job));
  if (job.notes) el.append(node('p', job.notes, 'job-notes'));
  el.append(communicateButton(job));
  return el;
}

function driverItem(job, action, handler, disabled, current = false) {
  const card = node('article', '', `item driver-item driver-item-${statuses[job.status]}`);
  const heading = node('div', '', 'driver-item-heading');
  const status = node('div', '', 'driver-item-status');
  status.append(badge(job));
  if (current) {
    const clock = node('span', '00:00', 'job-clock');
    clock.dataset.startedAt = job.claimed_at || job.created_at;
    clock.setAttribute('role', 'timer');
    clock.setAttribute('aria-label', 'Elapsed job time');
    status.append(clock);
  }
  heading.append(status, node(current ? 'h3' : 'h4', job.title, 'driver-item-title'), jobContext(job), jobTimes(job));
  card.append(heading, details(job));
  if (job.notes) card.append(node('p', job.notes, 'job-notes'));
  if (action) {
    const button = node('button', action, 'driver-item-action');
    button.type = 'button';
    button.disabled = disabled;
    button.onclick = handler;
    card.append(button);
  }
  if (participates(job) || elevated()) card.append(communicateButton(job));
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
    const description = node('dd');
    description.append(value);
    field.append(node('dt', label), description);
    fields.append(field);
  }
  section.append(node('h3', title), fields);
  return section;
}

function eventDetails(job) {
  const [id, type, , location, title, , , started, , completed, elapsed, notes] = activityValues(job);
  const panel = node('div', '', 'event-panel');
  const heading = node('div', '', 'event-heading');
  const identity = node('div');
  identity.append(node('p', `${id} · ${type}`, 'event-meta'), node('strong', title, 'event-title'));
  heading.append(identity, badge(job));

  const assignment = [['Location', location]];
  const timing = [['Requested', started]];
  if (job.kind === 'request') assignment.push(['Requested by', jobPerson(job, false)]);
  if (job.claimed_at) timing.push(['Claimed', format(job.claimed_at)]);
  assignment.push(['Assigned to', jobPerson(job, true)]);
  if (job.completed_at) timing.push(['Finished', completed], ['Duration', elapsed]);

  panel.append(heading, eventSection('Assignment', assignment), eventSection('Timing', timing));
  if (job.notes?.trim()) {
    const note = node('section', '', 'event-section event-notes');
    note.append(node('h3', 'Notes'), node('p', notes));
    panel.append(note);
  }
  panel.append(communicateButton(job));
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
    row.insertCell().append(timeButton('Requested', job.created_at));
    const service = row.insertCell();
    service.append(node('strong', job.title));
    const context = node('small');
    const destination = where(job);
    context.append(destination ? destination + ' ' : '', '(', jobPerson(job, job.kind !== 'request' && Boolean(job.driver)), ')');
    service.append(context);
    row.insertCell().append(jobPerson(job, true));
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
    request ? 'Request' : 'Driver activity', request ? job.requester_profile?.nickname || job.requester_profile?.full || job.requester : '—', where(job) || '—',
    job.title, job.driver_profile?.nickname || job.driver_profile?.full || job.driver_name || '—', job.status, format(job.created_at),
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
    if (job.kind === 'request') values[activityColumns.indexOf('Requested by')] = jobPerson(job, false);
    values[activityColumns.indexOf('Assigned to')] = jobPerson(job, true);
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
      let query = client.from('jobs').select(jobColumns).order('id', {ascending: false}).limit(500);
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
    client.from('tracker_audit').select('*,actor_profile').order('id', {ascending: false}).range(auditPage * 50, auditPage * 50 + 50),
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
    return [format(event.occurred_at), event.action, views[event.role], displayName(event.actor_profile, event.display_name || '—'),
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
  if (viewRole === 'driver') return query.or('driver_session.eq.' + profile.session_id + ',and(driver_session.is.null,driver.eq.' + profile.id + '),status.in.(Pending,"In progress")');
  return query;
}

async function refreshActivity(current) {
  const selection = activitySelection;
  const detailed = screen === 'details';
  const today = dateKey(new Date());
  const start = dateAt(selection.date);
  const tomorrow = dateAt(selection.date, 24);
  const [records, earlier, later, ...totals] = await Promise.all([
    activityQuery(client.from('jobs').select(jobListColumns), selection)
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
  updateUnreadBadges(records.data);
  const key = JSON.stringify([page, records.data, counts], omitUnreadCounts);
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
  if (!profile) return;
  const current = ++generation;
  const currentProfile = profile;
  const access = await client.rpc('account_status');
  if (generation !== current || profile !== currentProfile) return;
  if (access.error) return accessError(access.error);
  if (access.data.roles.join() !== profile.roles.join()) {
    const {data} = await client.auth.getSession();
    if (profile === currentProfile) return showSession(data.session);
    return;
  }
  if (!screen || !viewRole) return;
  if (screen === 'profile') return;
  if (screen === 'accounts' || screen === 'roles') return refreshDirectory(current);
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
  const scopedJobs = managing ? null : jobsForView(client.from('jobs').select(jobListColumns));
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
  updateUnreadBadges(jobs);
  const key = JSON.stringify([page, jobs, hasNext, canWork()], omitUnreadCounts);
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
  if (mine) active.append(node('h3', 'Current job'), driverItem(mine, 'Finish job', () => finishJobDialog(mine), !canWork(), true));
  records.replaceChildren(node('h3', viewRole === 'post' ? 'Your requests' : 'Request queue'));
  const visible = viewRole === 'driver' ? jobs.filter(job => job.status === 'Pending') : jobs;
  const otherJobs = get('otherJobs');
  const peers = viewRole === 'driver' ? jobs.filter(job => job.status === 'In progress' && !ownDriver(job)) : [];
  otherJobs.hidden = !peers.length;
  otherJobs.replaceChildren();
  if (peers.length) otherJobs.append(node('h3', 'Current jobs'), ...peers.map(job => driverItem(job)));
  updateJobTimers();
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

function sessionId(session) {
  const payload = session?.access_token?.split('.')[1];
  if (!payload) return null;
  try { return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).session_id; }
  catch { return null; }
}

async function showSession(session) {
  if (communicationDialog.open) communicationDialog.close();
  if (get('informationDialog').open) get('informationDialog').close();
  if (dialog.open) dialog.close();
  if (get('deleteAccountDialog').open) get('deleteAccountDialog').close();
  closeProfileSettings();
  const current = ++generation;
  loadedSessionId = sessionId(session);
  profile = null;
  viewRole = null;
  screen = null;
  profileReturn = null;
  catalog = [];
  catalogKey = '';
  catalogState = undefined;
  operatorMultiUserControls = false;
  previousRows = '';
  page = 0;
  get('workspace').hidden = true;
  for (const id of ['active','records','otherJobs']) get(id).replaceChildren();
  get('login').hidden = Boolean(session);
  accountMenu.hidden = !session;
  accountMenu.open = false;
  closeMenus();
  activeProfile = null;
  get('directory').replaceChildren();
  for (const id of ['home','tools','drawer','signup','profiles','recentMenu','moreDetails','auditPanel',
    'manageProfile','glanceMenu','forgotPassword','resetPassword'])
    get(id).hidden = true;
  exportButton.hidden = true;
  get('previewStatus').hidden = true;
  optionManager.hidden = true;
  editor.hidden = true;
  get('screen').textContent = 'Staff sign-in';
  entry.reset();
  if (recoveryToken || recoveryAuth) {
    get('login').hidden = accountMenu.hidden = true;
    get('resetPassword').hidden = false;
    get('screen').textContent = 'Reset password';
    return;
  }
  if (!session && new URLSearchParams(window.location.search).get('page') === 'forgot-password') {
    get('login').hidden = true;
    get('forgotPassword').hidden = false;
    get('screen').textContent = 'Forgot password';
    return;
  }
  if (!session) return;
  get('screen').textContent = 'Checking account…';
  entry.hidden = true;
  const {data, error} = await client.rpc('tracker_session');
  if (current !== generation) return;
  if (error || !data) {
    get('screen').textContent = 'Staff access unavailable';
    if (error) await accessError(error);
    return;
  }
  profile = data;
  get('manageProfile').hidden = false;
  say('');
  await showView(elevated() ? 'operations' : profile.role);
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
  setupAccounts();
  setupProfileSettings();
  setupPasswordRecovery();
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
  get('glanceMenu').onclick = () => navigate('glance');
  get('brandHome').onclick = event => {
    if (profile && viewRole) {
      event.preventDefault();
      closeMenus();
      say('');
      showView(viewRole);
    }
  };
  get('home').onclick = () => {
    if (screen === 'profile' && profileReturn) {
      say('');
      return showView(viewRole, profileReturn.screen, profileReturn.selection);
    }
    if (screen === 'details') return navigate('glance', activitySelection);
    get('brandHome').click();
  };
  get('recentMenu').onclick = () => navigateStaff('recent');
  get('moreDetails').onclick = () => navigate('details', activitySelection);
  get('activityShift').onchange = event => changeActivity({...activitySelection, shift: event.target.value});
  get('activityDate').onchange = chooseActivityDate;
  get('activityDate').onclick = event => event.currentTarget.showPicker?.();
  exportButton.onclick = exportActivity;
  get('rolesMenu').onclick = () => navigate('roles');
  get('accountsMenu').onclick = () => navigate('accounts');
  get('manageOptions').onclick = () => navigate('options');
  get('auditMenu').onclick = () => navigate('audit');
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
  setInterval(() => { if (!busy) refresh(); }, 5000);
  setInterval(updateJobTimers, 1000);
  setInterval(() => refreshConversation(), 3000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!busy) refresh();
    refreshConversation();
  });
}

let activeProfile;
let sortField = 'full';
let ascending = true;
let showUnverified = false;

async function accessError(error) {
  say(error.message);
  if (['P0001','42501'].includes(error.code)) {
    await showSession(null);
    await client.auth.signOut({scope: 'local'});
  }
}

function drawer(open) {
  get('drawer').classList.toggle('expanded', open);
  get('drawer').querySelector('nav').inert = !open;
  get('toggleTools').setAttribute('aria-expanded', String(open));
}

function closeMenus() {
  drawer(false);
  get('profiles').open = false;
  accountMenu.open = false;
  document.querySelector('.choices')?.remove();
}

function temporaryAuth() {
  return createClient(supabaseUrl, supabasePublishableKey, {
    auth: {persistSession: false, autoRefreshToken: false, detectSessionInUrl: false,
      storageKey: 'tracker-temporary-auth'}
  }).auth;
}

function submitAccountForm(form, submit) {
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit], button:not([type])');
    if (button.disabled) return;
    button.disabled = true;
    say('');
    try {
      await submit(Object.fromEntries(new FormData(form)));
    } catch {
      say('Could not complete the request. Try again.');
    } finally {
      button.disabled = false;
    }
  };
}

function validateNewPassword(password, confirmation) {
  if (Array.from(password).length < 6) {
    say('Passwords must be at least 6 characters.');
    return false;
  }
  if (confirmation !== undefined && password !== confirmation) {
    say('The new passwords do not match.');
    return false;
  }
  return true;
}

function setupPasswordRecovery() {
  submitAccountForm(get('forgotPassword'), async ({email}) => {
    const {error} = await client.auth.resetPasswordForEmail(email.trim(), {redirectTo: appUrl});
    if (error && error.code !== 'user_not_found') return say(error.message);
    get('forgotPassword').reset();
    say('If an account exists for that email, check its inbox for a password reset link.');
  });
  submitAccountForm(get('resetPassword'), async ({password, confirmation}) => {
    if ((!recoveryToken && !recoveryAuth) || !validateNewPassword(password, confirmation)) return;
    if (!recoveryAuth) {
      const auth = temporaryAuth();
      const {data, error} = await auth.verifyOtp({token_hash: recoveryToken, type: 'recovery'});
      if (error || !data.session) return say('This reset link is invalid or expired. Request a new link.');
      recoveryAuth = auth;
    }
    const {error} = await recoveryAuth.updateUser({password});
    if (error) return say(error.message);
    await recoveryAuth.signOut({scope: 'local'});
    recoveryAuth = null;
    recoveryToken = null;
    get('resetPassword').reset();
    window.history.replaceState(null, '', appUrl);
    const {data} = await client.auth.getSession();
    await showSession(data.session);
    say('Password reset.');
  });
}

function setPasswordVisibility(visible) {
  const fields = get('profilePassword').elements;
  fields.password.type = visible ? 'text' : 'password';
  if (visible) fields.confirmation.value = '';
  fields.confirmation.disabled = visible;
  fields.confirmation.required = !visible;
  const toggle = get('revealPassword');
  toggle.setAttribute('aria-pressed', String(visible));
  toggle.setAttribute('aria-label', visible ? 'Hide new password' : 'Show new password');
}

function setProfileFieldEditing(form, editing) {
  const input = form.querySelector('.profile-entry input');
  const button = form.querySelector('[data-edit]');
  input.readOnly = !editing;
  button.type = editing ? 'submit' : 'button';
  button.textContent = editing ? 'Submit' : 'Change';
  button.setAttribute('aria-label', button.textContent + ' ' + form.querySelector('label').textContent.toLowerCase());
  const extra = form.querySelector('[data-extra]');
  if (extra) {
    extra.hidden = !editing;
    for (const field of extra.querySelectorAll('input')) field.disabled = !editing;
  }
  if (form.id === 'profilePassword') {
    setPasswordVisibility(false);
    form.elements.confirmation.disabled = !editing;
    get('revealPassword').hidden = get('profilePasswordRule').hidden = !editing;
  }
}

function closeProfileSettings() {
  const settings = get('profileSettings');
  if (settings.hidden) return;
  settings.hidden = true;
  for (const form of settings.querySelectorAll('form')) {
    form.reset();
    setProfileFieldEditing(form, false);
  }
}

function showProfileEmail(settings) {
  get('pendingEmail').hidden = !settings.pending_email;
  get('pendingEmail').textContent = settings.pending_email
    ? 'Awaiting confirmation at ' + settings.pending_email + '.' : '';
}

async function withCurrentPassword(email, password, update) {
  const person = profile;
  const auth = temporaryAuth();
  const {data, error} = await auth.signInWithPassword({email, password});
  if (error) return {error};
  try {
    if (profile !== person || screen !== 'profile' || data.user?.id !== person.id) {
      return {error: {message: 'Open Manage Profile again and retry.'}};
    }
    return await update(auth);
  } finally {
    await auth.signOut({scope: 'local'});
  }
}

function setupProfileSettings() {
  const settings = get('profileSettings');
  const nameForms = [...settings.querySelectorAll('[data-name]')];
  const passwordForm = get('profilePassword');
  const emailForm = get('profileEmail');
  let currentEmail;
  for (const form of settings.querySelectorAll('form')) {
    setProfileFieldEditing(form, false);
    const button = form.querySelector('[data-edit]');
    button.onclick = () => {
      if (button.type !== 'button') return;
      setProfileFieldEditing(form, true);
      form.querySelector('.profile-entry input').focus();
      say('');
    };
  }
  get('manageProfile').onclick = async () => {
    if (!profile) return;
    closeMenus();
    if (screen === 'profile') return;
    const person = profile;
    const role = viewRole;
    const previous = screen;
    const {data, error} = await client.rpc('tracker_profile');
    if (profile !== person || viewRole !== role || screen !== previous) return;
    if (error) return say(error.message);
    profileReturn = {screen: previous, selection: activitySelection};
    ++generation;
    screen = 'profile';
    get('workspace').hidden = true;
    get('home').hidden = false;
    for (const form of nameForms) form.elements[form.dataset.name].value = data[form.dataset.name] ?? '';
    currentEmail = emailForm.elements.email.value = data.email;
    showProfileEmail(data);
    settings.hidden = false;
    say('');
    get('screen').textContent = 'Manage Profile';
    get('screen').focus();
  };
  get('revealPassword').onclick = () => setPasswordVisibility(passwordForm.elements.password.type === 'password');
  for (const form of nameForms) {
    const key = form.dataset.name;
    submitAccountForm(form, async values => {
      if (screen !== 'profile' || form.elements[key].readOnly || busy) return;
      const params = {p_first_name: null, p_last_name: null, p_nickname: null};
      params['p_' + key] = values[key].trim();
      const person = profile;
      busy = true;
      try {
        const {data, error} = await client.rpc('update_tracker_profile', params);
        if (profile !== person) return;
        if (error) {
          if (screen === 'profile') say(error.message);
          return;
        }
        profile = data;
        if (screen !== 'profile') return;
        form.elements[key].value = params['p_' + key];
        setProfileFieldEditing(form, false);
        say(form.querySelector('label').textContent + ' successfully changed.', true);
      } finally { busy = false; }
    });
  }
  submitAccountForm(passwordForm, async ({current_password, password, confirmation}) => {
    if (screen !== 'profile' || passwordForm.elements.password.readOnly || !validateNewPassword(password, confirmation)) return;
    const {error} = await client.auth.updateUser({password, current_password});
    if (screen !== 'profile') return;
    if (error) return say(error.message);
    passwordForm.reset();
    setProfileFieldEditing(passwordForm, false);
    showProfileEmail({email: currentEmail});
    say('Password successfully changed.', true);
  });
  submitAccountForm(emailForm, async ({current_password, email}) => {
    if (screen !== 'profile' || emailForm.elements.email.readOnly) return;
    email = email.trim();
    if (email.toLowerCase() === currentEmail.toLowerCase()) return say('Enter a different email address.');
    const {error} = await withCurrentPassword(currentEmail, current_password,
      auth => auth.updateUser({email}, {emailRedirectTo: appUrl}));
    if (screen !== 'profile') return;
    if (error) return say(error.message);
    emailForm.reset();
    emailForm.elements.email.value = currentEmail;
    setProfileFieldEditing(emailForm, false);
    showProfileEmail({email: currentEmail, pending_email: email});
    say('Confirmation email sent. Confirm your new address to finish changing it.', true);
  });
}

function setupAccounts() {
  const signup = get('signup');
  function registration(open) {
    signup.hidden = !open;
    get('login').hidden = open;
    get('screen').textContent = open ? 'Create an account' : 'Staff sign-in';
    say('');
    if (!open) signup.reset();
    (open ? signup : get('login')).querySelector('input').focus();
  }
  get('register').onclick = () => registration(true);
  get('backLogin').onclick = () => registration(false);
  const checks = [...signup.querySelectorAll('[type=checkbox]')];
  function syncRoles() {
    for (const box of checks.slice(1)) {
      box.disabled = checks[0].checked;
      if (box.disabled) box.checked = true;
    }
  }
  checks[0].onchange = syncRoles;
  signup.onreset = () => queueMicrotask(syncRoles);
  signup.onsubmit = async event => {
    event.preventDefault();
    const fields = new FormData(signup);
    const roles = checks.filter(box => box.checked).map(box => box.value);
    const first_name = fields.get('first_name').trim();
    const last_name = fields.get('last_name').trim();
    if (!first_name || !last_name || !roles.length) return say('Enter both names and choose at least one role.');
    if (!validateNewPassword(fields.get('password'))) return;
    const button = signup.querySelector('button');
    button.disabled = true;
    try {
      const {error} = await client.auth.signUp({
        email: fields.get('email').trim(), password: fields.get('password'),
        options: {data: {first_name, last_name, nickname: fields.get('nickname').trim(), roles},
          emailRedirectTo: appUrl}
      });
      if (signup.hidden) return;
      if (error) return say(error.message);
      registration(false);
      say('Check your inbox to confirm your email. An admin must approve your roles before you can sign in. If already registered, use your existing login.');
    } finally { button.disabled = false; }
  };
  get('tools').onclick = () => {
    closeMenus();
    drawer(true);
  };
  get('toggleTools').onclick = () => drawer(!get('drawer').classList.contains('expanded'));
  get('drawer').querySelector('nav').addEventListener('click', () => drawer(false));
  document.addEventListener('pointerdown', event => {
    if (!get('profiles').contains(event.target)) get('profiles').open = false;
    if (!get('drawer').contains(event.target)) drawer(false);
    if (!event.target.closest('.approval')) document.querySelector('.choices')?.remove();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeMenus();
  });
}

function renderProfiles() {
  const picker = get('profiles');
  if (viewRole !== 'operations') activeProfile = viewRole;
  else if (!['admin','supervisor'].includes(activeProfile)) activeProfile = profile.role;
  const admin = activeProfile === 'admin';
  get('drawer').hidden = get('tools').hidden = viewRole !== 'operations';
  get('accountsMenu').hidden = get('auditMenu').hidden = !admin;
  picker.hidden = false;
  const list = picker.querySelector('div');
  list.replaceChildren();
  for (const role of profile.roles) {
    const icon = node('img');
    icon.src = 'icons/' + role + '.png';
    icon.alt = views[role];
    if (activeProfile === role) picker.querySelector('summary').replaceChildren(icon.cloneNode(), '›');
    const button = node('button');
    button.append(icon, views[role]);
    button.onclick = () => {
      closeMenus();
      activeProfile = role;
      showView(['supervisor','admin'].includes(role) ? 'operations' : role);
    };
    list.append(button);
  }
}

function changeStaff(person, action, roles = null) {
  return save(() => client.rpc('manage_staff', {
    p_id: person.id, p_revision: person.revision, p_action: action, p_roles: roles
  }));
}

function statusIcon(state, label, handler) {
  const icon = node(handler ? 'button' : 'span',
    {approved:'✓', pending:'○', changing:'●', blocked:'⊘', missing:'×'}[state], 'status-icon ' + state);
  icon.title = label;
  icon.setAttribute('aria-label', label);
  if (handler) icon.onclick = handler;
  return icon;
}

function confirmDeletion(question, email) {
  const prompt = get('deleteAccountDialog');
  get('deleteAccountTitle').textContent = question;
  get('deleteAccountEmail').textContent = email;
  prompt.returnValue = '';
  return new Promise(resolve => {
    prompt.addEventListener('close', () => resolve(prompt.returnValue === 'yes'), {once: true});
    prompt.showModal();
  });
}

async function deleteAccount(person) {
  if (busy || profile?.role !== 'admin' || screen !== 'accounts') return;
  const actor = profile;
  if (!await confirmDeletion('Are you sure you want to delete this account?', person.email)) return;
  if (profile !== actor || screen !== 'accounts') return;
  if (!await confirmDeletion('ARE YOU SURE? This will permanently delete the account.', person.email)) return;
  if (profile !== actor || screen !== 'accounts') return;
  await save(() => client.rpc('delete_tracker_account', {
    p_id: person.id, p_revision: person.revision, p_email: person.email
  }), 'Account deleted.');
}

function approvalCell(cell, person) {
  cell.className = 'approval';
  if (!person.approved) {
    cell.append(statusIcon('pending', 'Review ' + person.full, () => {
      const details = [person.full, 'Display name: ' + person.display, person.email,
        'Roles: ' + person.roles.map(role => views[role]).join(', ')].join('\n');
      if (confirm(details + '\n\nApprove this account and allow sign-in?')) changeStaff(person, 'approve');
    }));
    return;
  }
  cell.append(statusIcon(person.blocked ? 'blocked' : 'approved', 'Change access for ' + person.full, () => {
    const open = cell.querySelector('.choices');
    closeMenus();
    if (open) return;
    const choices = node('div', '', 'choices');
    choices.append(statusIcon('blocked','Block account', () => changeStaff(person,'block')),
      statusIcon('approved','Allow access', () => changeStaff(person,'approve')));
    cell.append(choices);
  }));
}

async function refreshDirectory(current) {
  const accounts = screen === 'accounts';
  const {data, error} = await client.rpc('staff_directory', {p_accounts: accounts});
  if (current !== generation) return;
  if (error) return say(error.message);
  const snapshot = JSON.stringify(data);
  if (previousRows === snapshot) return;
  previousRows = snapshot;
  renderDirectory(data, accounts);
}

function renderDirectory(data, accounts) {
  const panel = get('directory');
  const table = node('table');
  const header = table.createTHead().insertRow();
  const columns = accounts ? {email:'Email', full:'Full name', nickname:'Nickname',
    roles:'Roles', verified:'Email confirmed', approved:'Admin confirmed'}
    : {full:'Full name', nickname:'Nickname', supervisor:'Supervisor', driver:'Driver', post:'Officer'};
  if (!(sortField in columns)) sortField = 'full';
  for (const [key,label] of Object.entries(columns)) {
    const th = node('th');
    const button = node('button', label + (sortField === key ? ascending ? ' ↑' : ' ↓' : ''));
    button.onclick = () => {
      ascending = sortField !== key || !ascending;
      sortField = key;
      renderDirectory(data, accounts);
    };
    th.append(button);
    header.append(th);
  }
  if (accounts) header.append(node('th', 'Delete Account'));
  const value = person => {
    if (sortField === 'approved') return person.blocked ? 'blocked' : person.approved ? 'approved' : 'pending';
    if (sortField in views) return String(person.roles.includes(sortField));
    return String(person[sortField] ?? '');
  };
  data.sort((a,b) => value(a).localeCompare(value(b)) * (ascending ? 1 : -1));
  const body = table.createTBody();
  for (const person of data) {
    if (accounts && !showUnverified && !person.verified) continue;
    const row = body.insertRow();
    if (accounts) row.insertCell().textContent = person.email;
    row.insertCell().textContent = person.full;
    row.insertCell().append(person.nickname ? displayName(person) : '—');
    if (accounts) {
      row.insertCell().textContent = person.roles.map(role => views[role]).join(', ') || 'None';
      if (!person.verified) {
        row.insertCell().append(statusIcon('missing','Email unconfirmed'));
        row.insertCell().append(statusIcon('missing','Waiting for email confirmation'));
      } else {
        row.insertCell().append(person.email_change_pending
          ? statusIcon('changing','New email awaiting confirmation')
          : statusIcon('approved','Email confirmed'));
        approvalCell(row.insertCell(), person);
      }
      const remove = node('button', 'Delete Account', 'delete-account');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Delete Account for ' + person.email);
      remove.onclick = () => deleteAccount(person);
      row.insertCell().append(remove);
    } else {
      for (const role of ['supervisor','driver','post']) {
        const box = node('input');
        box.type = 'checkbox';
        box.checked = person.roles.includes(role);
        box.disabled = role !== 'supervisor' && person.roles.includes('supervisor');
        box.setAttribute('aria-label', person.full + ' ' + views[role]);
        box.onchange = () => {
          const roles = new Set(person.roles);
          if (box.checked) roles.add(role);
          else roles.delete(role);
          box.checked = !box.checked;
          if (busy) return;
          let change = box.checked ? 'removing the ' : 'adding the ';
          change += views[role] + ' role ' + (box.checked ? 'from ' : 'for ') + person.full + '.';
          if (!roles.size) change += ' This removes all app access.';
          else if (role === 'supervisor' && !box.checked) change += ' This also grants Driver and Officer access.';
          if (!confirm('You are ' + change + '\n\nAre you sure you want to make this change?')) return;
          changeStaff(person, 'roles', [...roles]);
        };
        row.insertCell().append(box);
      }
    }
  }
  panel.replaceChildren();
  if (accounts) {
    const filter = node('label');
    const box = node('input');
    box.type = 'checkbox';
    box.checked = showUnverified;
    box.onchange = () => {
      showUnverified = box.checked;
      renderDirectory(data, accounts);
    };
    filter.append(box, ' Include accounts awaiting email confirmation');
    panel.append(filter);
  }
  panel.append(body.rows.length ? table : node('p', 'No matching accounts yet.'));
}
