import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { supabaseUrl, supabasePublishableKey, trackerGatewayUrl } from './config.js';
import { setupMessenger } from './messenger.js';

const views = { post: 'Officer', driver: 'Driver', patrol: 'Foot Patrol / Firewatch', supervisor: 'Supervisor', admin: 'Admin' };
const screens = { post: 'Service Requests', driver: 'Driver Activity', patrol: 'Foot Patrol / Firewatch Activity', glance: 'At a Glance',
  details: 'More Details', roster: 'Shift Roster', accounts: 'Manage Users Accounts', roles: 'Manage Account Permissions', options: 'Dashboard Configuration', audit: 'Audit Log', recent: 'Recent requests' };
const statuses = { Pending: 'pending', 'In progress': 'in-progress', Complete: 'complete' };
const activityColumns = ['ID', 'Type', 'Requested by', 'Location', 'Service / Action',
  'Assigned to', 'Status', 'Requested / Started', 'Claimed', 'Completed', 'Duration', 'Notes'];
const newestFirst = (a, b) => new Date(b.created_at) - new Date(a.created_at) || b.id - a.id;
const get = id => document.getElementById(id);
const entry = get('entry');
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const officerLocationDialog = get('officerLocationDialog');
const reportDutyDialog = get('reportDutyDialog');
// Job names are stored in PostgreSQL, which cannot contain a null character.
const dutyAction = '\u0000report-for-duty';
let staffHasActivity = false;
let officerLocation;
let restoreOfficerLocationOnLoad = false;
const say = (message, success = false) => {
  const notice = get('notice');
  notice.textContent = success ? '✓ ' + message : message;
  notice.classList.toggle('success', success);
};
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
const firstClaim = job => [job.claimed_at, job.patrol_claimed_at].filter(Boolean)
  .sort((a, b) => new Date(a) - new Date(b))[0];
const duration = job => Math.floor((new Date(job.completed_at) - new Date(firstClaim(job) || job.created_at)) / 60000) + ' min';
const time = value => value ? new Date(value).toLocaleTimeString('en-US',
  {hour: 'numeric', minute: '2-digit', second: '2-digit'}).replace(/\s/g, '') : '—';
const shifts = {morning: [6, 14], afternoon: [14, 22], overnight: [22, 30], day: [0, 24]};
const activityDateFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium'});
const activityPageSize = 30;
const jobColumns = '*,requester_profile,driver_profile';
const jobListColumns = jobColumns + ',unread_job_messages,driver_assistance_note,transport_job_notes';
const expandedJobs = new Set();
let activitySelection;
let pendingActivityDate;
let supervisorActivityKey;
let recentWeek;
let recentJob;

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
  pendingActivityDate = undefined;
  get('activityDate').value = selection.date;
  get('activityDateValue').textContent = activityDateFormat.format(dateAt(selection.date));
  const shift = get('activityFilters').querySelector(`[name="activityShift"][value="${selection.shift}"]`);
  shift.checked = true;
  const badge = get('activityShiftBadge');
  badge.dataset.shift = selection.shift;
  badge.firstElementChild.textContent = shift.labels[0].textContent;
  get('previousDate').disabled = get('nextDate').disabled = true;
  expandedJobs.clear();
  page = 0;
  previousRows = '';
  get('records').replaceChildren();
}
let client, profile, busy = false, generation = 0, previousRows = '';
const resetMessenger = setupMessenger((name,args) => client.rpc(name,args), openCompletedJob);
let viewRole, screen, catalog = [], catalogKey = '', operatorMultiUserControls = false;
let catalogState;
let auditPage = 0;
let selectedBlock;
let loadedSessionId;
let profileReturn;
const appUrl = window.location.origin + window.location.pathname;
let recoveryToken = new URLSearchParams(window.location.hash.slice(1)).get('recovery_token');
let recoveryAuth;
let waitingForApproval = false;
const accountMenu = get('accountMenu');
const menuButton = accountMenu.querySelector('summary');
const optionManager = get('optionManager');
const editor = get('optionEditor');
const exportButton = get('exportExcel');
const fields = editor.elements;
const choicesFor = category => catalog.filter(option => option.category === category);
const elevated = () => profile?.role === 'supervisor' || profile?.role === 'admin';
const ownDriver = job => job.driver_session ? job.driver_session === profile.session_id : job.driver === profile.id;
const ownPatrol = job => job.patrol_session === profile.session_id;
const ownRequest = job => job.creator_session ? job.creator_session === profile.session_id : job.creator === profile.id;
const participates = job => ownRequest(job) || ownDriver(job) || ownPatrol(job);
const mobile = role => role === 'driver' || role === 'patrol';
const actionChoices = role => choicesFor('action').filter(option => [role, 'shared'].includes(option.eligibility));
const supervisorHome = () => profile?.role === 'supervisor' && viewRole === 'operations' && screen === 'glance';
const entryActions = () => supervisorHome() ? choicesFor('supervisor_action') : actionChoices(viewRole);
const transportAction = () => supervisorHome() && entryActions().find(option => option.transport && option.label === title.value);
const transportChoices = [['driver','transportDriver'],['patrol','transportPatrol'],['coverage','transportCoverage']];
const slotOwner = job => viewRole === 'patrol' ? job.patrol : job.driver;
const slotFinished = job => viewRole === 'patrol' ? job.patrol_finished_at : job.driver_finished_at;
const ownSlot = job => viewRole === 'patrol' ? ownPatrol(job) : ownDriver(job);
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
  const action = entryActions().find(option => option.label === title.value);
  const transport = transportAction();
  const show = viewRole === 'post' || Boolean(action?.requires_location || transport);
  get('locationLabel').hidden = !show;
  location.required = show && !transport;
  if (!show) location.value = '';
  const post = choicesFor('location').find(option => option.label === location.value);
  const places = post?.buildings || [];
  options(building, places);
  get('buildingLabel').hidden = places.length === 0;
  building.required = places.length > 0;
  get('transportFields').hidden = !transport;
  const exact = Boolean(transport && post?.isBuildingPost && !places.length);
  get('transportExact').hidden = !exact;
  entry.elements.exactBuilding.required = exact;
  if (!exact) entry.elements.exactBuilding.value = '';
  for (const [key,name] of transportChoices) {
    const input = entry.elements[name];
    input.disabled = !transport || transport.transport_options?.[key] !== true;
    input.closest('label').hidden = input.disabled;
    if (input.disabled) input.checked = false;
  }
  syncTransportNotes();
}

function syncTransportNotes() {
  const fields = entry.elements;
  fields.driverNote.closest('label').hidden = !fields.transportDriver.checked;
  fields.patrolNote.closest('label').hidden = !fields.transportPatrol.checked;
  get('transportCoverageFields').hidden = !fields.transportCoverage.checked;
}

function syncEntryOptions() {
  const choices = viewRole === 'post' ? choicesFor('service') : entryActions();
  const wasReporting = title.value === dutyAction;
  options(title, choices.map(option => option.label));
  if (viewRole === 'post' || mobile(viewRole)) {
    title.options[0].after(new Option('Report for Duty', dutyAction));
    if (wasReporting) title.value = dutyAction;
  }
  syncStaffEntryMode();
  options(location, choicesFor('location').map(option => option.label));
  if (viewRole === 'post' && restoreOfficerLocationOnLoad && catalogState === 'shared') {
    restoreOfficerLocationOnLoad = false;
    location.value = choicesFor('location').find(post => post.id === officerLocation?.postId)?.label ?? '';
    syncLocation();
    if ([...building.options].some(option => option.value === officerLocation?.building)) {
      building.value = officerLocation.building;
    }
  } else syncLocation();
}

function syncStaffEntryMode() {
  const staff = viewRole === 'post' || mobile(viewRole);
  if (!staff) {
    notes.closest('label').hidden = false;
    return;
  }
  for (const option of title.options) {
    option.disabled = staffHasActivity && option.value !== '' && option.value !== dutyAction;
  }
  if (title.selectedOptions[0]?.disabled) title.value = '';
  const reporting = title.value === dutyAction;
  notes.closest('label').hidden = reporting;
  get('submitJob').textContent = reporting ? 'Report for Duty' : viewRole === 'post' ? 'Send request' : 'Start activity';
}

function officerLocationStorageKey() {
  return 'dispatch-officer-location:' + profile.id;
}

function saveOfficerLocation(selection) {
  officerLocation = selection;
  try {
    if (selection) localStorage.setItem(officerLocationStorageKey(), JSON.stringify(selection));
    else localStorage.removeItem(officerLocationStorageKey());
  } catch {
    // Keep the selection in memory when browser storage is unavailable.
  }
}

function rememberOfficerLocation(now = new Date()) {
  if (viewRole !== 'post' || !location.value || (building.required && !building.value)) return;
  const postId = choicesFor('location').find(post => post.label === location.value)?.id;
  if (postId == null || (officerLocation?.postId === postId && officerLocation.building === building.value)) return;
  saveOfficerLocation({postId, building: building.value, confirmedAt: now.getTime()});
}

async function confirmOfficerLocation(person) {
  const now = new Date();
  rememberOfficerLocation(now);
  const {date, shift} = currentSelection(now);
  if (!officerLocation) return false;
  if (officerLocation.confirmedAt >= dateAt(date, shifts[shift][0]).getTime()) return true;
  const workLocation = location.value;
  const buildingLocation = building.value;
  get('officerLocationQuestion').textContent = buildingLocation
    ? `Are you still working in ${workLocation} at ${buildingLocation}?`
    : `Are you still working at ${workLocation}?`;
  officerLocationDialog.returnValue = '';
  const choice = await new Promise(resolve => {
    officerLocationDialog.addEventListener('close', () => resolve(officerLocationDialog.returnValue), {once: true});
    officerLocationDialog.showModal();
  });
  if (profile !== person || screen !== 'post' || location.value !== workLocation || building.value !== buildingLocation) return false;
  if (choice === 'no') {
    saveOfficerLocation(null);
    location.value = '';
    syncLocation();
    say('Choose your current work location before sending.');
    location.focus();
  }
  if (choice !== 'yes' || !entry.reportValidity() || !canWork() || get('submitJob').disabled) return false;
  saveOfficerLocation({...officerLocation, confirmedAt: Date.now()});
  return true;
}

const optionDashboards = {
  post: {category: 'service', list: 'Officer Services', item: 'Service Request', short: 'service', add: 'Add New Service Request for Officers'},
  driver: {category: 'action', list: 'Actions', item: 'Action', short: 'action', add: 'Add New Action for Drivers'},
  patrol: {category: 'action', list: 'Actions', item: 'Action', short: 'action', add: 'Add New Action for Foot Patrol / Firewatch'},
  supervisor: {category: 'supervisor_action', list: 'Supervisor Actions', item: 'Action', short: 'action', add: 'Add New Action for Supervisors'},
  location: {category: 'location', list: 'Locations', item: 'Location', short: 'location', add: 'Add New Location'}
};
const classificationLabels = {building: 'Building post', standard: 'Standard post', offsite: 'Offsite location'};
const eligibilityLabels = {driver: 'Drivers only', patrol: 'Foot Patrol / Firewatch only', shared: 'All mobile patrol units'};
const optionTypeHelp = {
  driver: 'Only drivers can perform this action.',
  patrol: 'Only Foot Patrol / Firewatch can perform this action.',
  shared: 'Both drivers and Foot Patrol / Firewatch can perform this action.',
  building: 'Requests go to Foot Patrol / Firewatch first. The officer or assigned responder can add Driver Assistance.',
  standard: 'Requests go directly to drivers.',
  offsite: 'Use for locations outside the site.'
};
let optionDashboard = 'post';
let editingOption = null;

function dashboardOptions() {
  return mobile(optionDashboard) ? actionChoices(optionDashboard) : choicesFor(optionDashboards[optionDashboard].category);
}

function optionDestination(category, type) {
  if (category === 'location') return 'the location catalog for all dashboards';
  if (category === 'service') return 'Officer Services on the Officer dashboard';
  if (category === 'supervisor_action') return 'the Supervisor dashboard';
  if (type === 'shared') return 'both the Driver and Foot Patrol / Firewatch dashboards';
  return type ? 'the ' + views[type] + ' dashboard' : '';
}

function syncOptionDestination() {
  const category = optionDashboards[optionDashboard].category;
  const type = new FormData(editor).get('optionType');
  const buildingPost = category === 'location' && type === 'building';
  get('buildingsLabel').hidden = !buildingPost;
  get('buildingNumberLabel').hidden = !buildingPost;
  fields.buildingNumber.required = buildingPost;
  fields.buildingNumber.disabled = !buildingPost;
  const destination = optionDestination(category, type);
  get('optionDestination').textContent = destination
    ? (editingOption ? 'Appears in ' : 'Adds to ') + destination + '.'
    : 'Choose who can perform this action to see where it will appear.';
}

function drawOptionList() {
  const list = get('optionList');
  const search = get('optionSearch').value.trim().toLowerCase();
  list.replaceChildren();
  const choices = dashboardOptions();
  const visibleChoices = choices.filter(option => option.label.toLowerCase().includes(search));
  const visibleIds = visibleChoices.map(option => option.id);
  let draggedId;
  get('optionListTitle').textContent = optionDashboards[optionDashboard].list + ' (' + choices.length + ')';
  for (const [index, option] of visibleChoices.entries()) {
    const button = node('button', option.label, 'option-row');
    button.type = 'button';
    button.dataset.optionId = option.id;
    button.draggable = visibleIds.length > 1;
    button.ondragstart = event => {
      if (busy) { event.preventDefault(); return; }
      draggedId = option.id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', option.label);
      button.classList.add('dragging');
    };
    button.ondragend = () => {
      draggedId = undefined;
      button.classList.remove('dragging');
      for (const row of list.querySelectorAll('[data-drop]')) delete row.dataset.drop;
    };
    button.ondragover = event => {
      if (draggedId === undefined || draggedId === option.id || busy) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      button.dataset.drop = event.clientY < button.getBoundingClientRect().top + button.offsetHeight / 2
        ? 'before' : 'after';
    };
    button.ondragleave = event => {
      if (!button.contains(event.relatedTarget)) delete button.dataset.drop;
    };
    button.ondrop = event => {
      if (!button.dataset.drop || draggedId === undefined) return;
      event.preventDefault();
      const target = index + Number(button.dataset.drop === 'after');
      delete button.dataset.drop;
      saveOptionOrder(visibleIds, draggedId, target);
    };
    button.onkeydown = event => {
      if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      saveOptionOrder(visibleIds, option.id,
        event.key === 'ArrowUp' ? Math.max(0, index - 1) : index + 2);
    };
    button.setAttribute('aria-pressed', String(option.id === editingOption?.id));
    const label = {shared:'Shared', driver:'Driver only', patrol:'Foot only'}[option.eligibility]
      || classificationLabels[option.classification];
    if (label) button.append(node('span', label, 'option-badge ' + (option.eligibility || option.classification)));
    button.onclick = () => openOptionEditor(option);
    list.append(button);
  }
  if (!list.children.length) list.append(node('p', 'No matching options.', 'muted'));
}

async function saveOptionOrder(visibleIds, movedId, target) {
  if (busy || !elevated() || screen !== 'options' || catalogState !== 'shared') return;
  const source = visibleIds.indexOf(movedId);
  const destination = Math.min(target, visibleIds.length) - Number(source < target);
  if (source === destination) return;
  const reordered = [...visibleIds];
  reordered.splice(source, 1);
  reordered.splice(destination, 0, movedId);
  const dashboard = optionDashboard;
  const category = optionDashboards[dashboard].category;
  const currentIds = choicesFor(category).map(option => option.id);
  const visible = new Set(visibleIds);
  let position = 0;
  const orderedIds = currentIds.map(id => visible.has(id) ? reordered[position++] : id);
  const status = get('optionOrderStatus');
  status.textContent = 'Saving order…';
  busy = true;
  optionManager.inert = true;
  try {
    const {error} = await client.rpc('reorder_job_options', {
      p_category: category, p_current_ids: currentIds, p_ordered_ids: orderedIds
    });
    await refresh();
    status.textContent = error?.message || 'Order saved.';
  } catch {
    status.textContent = 'Could not save the order. Try again.';
  } finally {
    optionManager.inert = false;
    busy = false;
    if (screen === 'options' && dashboard === optionDashboard) {
      get('optionList').querySelector(`[data-option-id="${movedId}"]`)?.focus();
    }
  }
}

function editOption(option = null) {
  editingOption = option;
  const config = optionDashboards[optionDashboard];
  const action = config.category === 'action';
  const location = config.category === 'location';
  get('optionEditorTitle').textContent = option ? 'Edit ' + config.item : config.add;
  get('optionName').textContent = config.item + ' name';
  fields.label.value = option?.label ?? '';
  fields.requiresLocation.checked = option?.requires_location ?? false;
  get('transportConfig').hidden = !option?.transport;
  for (const [key,name] of transportChoices) fields[name].checked = option?.transport_options?.[key] === true;
  fields.buildings.value = option?.buildings.join('\n') ?? '';
  fields.buildingNumber.value = option?.building_number ?? '';
  get('requiresLocationLabel').hidden = !action && config.category !== 'supervisor_action';
  get('buildingsLabel').hidden = !location;
  get('optionTypes').hidden = !action && !location;
  get('optionTypeTitle').textContent = action ? 'Who can perform this action?' : 'Location classification';
  const choices = get('optionTypeChoices');
  choices.replaceChildren();
  for (const [value, text] of Object.entries(action ? eligibilityLabels : location ? classificationLabels : {})) {
    const label = node('label', '', 'option-choice');
    const input = node('input');
    input.type = 'radio';
    input.name = 'optionType';
    input.value = value;
    input.required = true;
    input.checked = value === (option?.eligibility || option?.classification || (action ? optionDashboard : null));
    input.onchange = syncOptionDestination;
    const description = node('span', text);
    description.append(node('small', optionTypeHelp[value]));
    label.append(input, description);
    choices.append(label);
  }
  get('saveOption').textContent = option ? 'Save changes' : 'Add ' + config.item.toLowerCase();
  get('removeOption').hidden = !option;
  get('removeOption').textContent = 'Remove ' + config.item.toLowerCase();
  get('cancelOption').hidden = Boolean(option);
  get('cancelOption').disabled = !dashboardOptions().length;
  get('optionError').textContent = '';
  get('optionSuccess').textContent = '';
  syncOptionDestination();
  drawOptionList();
}

function openOptionEditor(option = null) {
  if (busy) return;
  editOption(option);
  if (matchMedia('(max-width: 780px)').matches) editor.scrollIntoView({block:'start'});
  if (!option) fields.label.focus({preventScroll:true});
}

function showOptionDashboard(dashboard) {
  optionDashboard = dashboard;
  get('optionOrderStatus').textContent = '';
  for (const button of get('optionTabs').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.dashboard === dashboard));
  }
  const position = get('optionPosition');
  position.replaceChildren();
  if (views[dashboard]) position.append('You are currently configuring the ', node('strong', views[dashboard]), ' dashboard.');
  else position.textContent = 'Post locations apply to every dashboard.';
  const config = optionDashboards[dashboard];
  get('addOption').textContent = '+ Add ' + config.short;
  const scope = get('optionScope');
  if (mobile(dashboard)) scope.replaceChildren(node('span', 'Shared', 'option-badge shared'),
    ' actions appear in both mobile patrol menus. Edits apply to both.');
  else scope.textContent = {
    post: 'Manage the services officers can request.',
    supervisor: 'Manage the activities supervisors can start.',
    location: 'Manage post types for all roles.'
  }[dashboard];
  get('optionSearch').placeholder = 'Search ' + config.list.toLowerCase();
  get('optionSearch').setAttribute('aria-label', get('optionSearch').placeholder);
  get('optionSearch').value = '';
  editOption(dashboardOptions()[0]);
}

const patrolProfilePicker = get('patrolProfilePicker');
const patrolBuildingLink = get('patrolBuildingLink');
const patrolProfileBuildings = get('patrolProfileBuildings');
const patrolProfileStatus = get('patrolProfileStatus');
let patrolPickerVisit;
let patrolPreviewPostId;

function loadJobOptions() {
  return client.from('job_options').select('id,category,label,requires_location,buildings,classification,eligibility,isBuildingPost,building_number,transport,transport_options')
    .order('sort_position', {nullsFirst: false}).order('id');
}

const patrolBuildings = locations => locations.filter(post => post.category === 'location' &&
  post.isBuildingPost && post.building_number != null);

async function choosePatrolPost(postId, onAssigned) {
  if (busy) return 'Another change is being saved. Try again.';
  busy = true;
  try {
    const {error} = await client.rpc('select_dispatch_post', {p_role: 'patrol', p_post_id: postId});
    if (error) return error.message;
    await onAssigned();
  } catch {
    return 'Could not save your assignment. Try again.';
  } finally {
    busy = false;
  }
}

function renderPatrolPost(access) {
  if (viewRole !== 'patrol') return;
  const id = elevated() && !operatorMultiUserControls ? patrolPreviewPostId : access.patrol_post_id;
  const building = patrolBuildings(catalog).find(post => post.id === id);
  patrolBuildingLink.textContent = building ? '(' + building.label + ')' : 'Choose building';
  patrolBuildingLink.dataset.buildingNumber = building?.building_number ?? '';
  patrolBuildingLink.setAttribute('aria-label', building ? 'Change patrol building from ' + building.label : 'Choose patrol building');
}

function setPatrolPickerOpen(open) {
  patrolPickerVisit = open ? Symbol() : undefined;
  patrolProfilePicker.hidden = !open;
  for (const trigger of document.querySelectorAll('[aria-controls="patrolProfilePicker"]')) {
    trigger.setAttribute('aria-expanded', String(open));
  }
}

async function openPatrolProfilePicker(trigger) {
  if (!profile?.roles.includes('patrol') || !patrolProfilePicker.hidden) return;
  setPatrolPickerOpen(true);
  const visit = patrolPickerVisit;
  patrolProfileBuildings.replaceChildren();
  patrolProfileStatus.textContent = 'Loading buildings…';
  try {
    const [available, controls] = await Promise.all([
      loadJobOptions(), elevated() ? client.rpc('operator_controls_enabled') : {data: true}
    ]);
    if (patrolPickerVisit !== visit) return;
    if (available.error || controls.error) throw new Error('Patrol options unavailable');
    const posts = patrolBuildings(available.data);
    patrolProfileStatus.textContent = posts.length ? '' : 'No building posts are available.';
    for (const post of posts) {
      const button = node('button');
      button.type = 'button';
      button.append(node('span', String(post.building_number), 'patrol-building-number'), post.label);
      button.onclick = () => selectPatrolBuilding(post.id, controls.data !== true, visit, button);
      patrolProfileBuildings.append(button);
    }
    if (document.activeElement === trigger) patrolProfileBuildings.querySelector('button')?.focus();
  } catch {
    if (patrolPickerVisit === visit) patrolProfileStatus.textContent = 'Could not load patrol buildings. Close the picker and try again.';
  }
}

async function selectPatrolBuilding(postId, preview, visit, button) {
  if (busy || patrolPickerVisit !== visit) return;
  const enterPatrol = async () => {
    if (patrolPickerVisit !== visit) return;
    setPatrolPickerOpen(false);
    closeMenus();
    if (viewRole === 'patrol') await refresh();
    else await showView('patrol');
    get('screen').focus();
  };
  if (preview) {
    patrolPreviewPostId = postId;
    await enterPatrol();
    return;
  }
  patrolProfileBuildings.inert = true;
  patrolProfileStatus.textContent = 'Saving building…';
  const error = await choosePatrolPost(postId, enterPatrol);
  patrolProfileBuildings.inert = false;
  if (error && patrolPickerVisit === visit) {
    patrolProfileStatus.textContent = error;
    button.focus();
  }
}

async function showView(role, nextScreen = role === 'operations' ? 'glance' : role, selection = currentSelection(), job) {
  closeProfileSettings();
  patrolBuildingLink.hidden = role !== 'patrol';
  const keepEntry = role === viewRole && (nextScreen === 'recent' || screen === 'recent');
  viewRole = role;
  screen = nextScreen;
  ++generation;
  previousRows = '';
  page = 0;
  recentJob = job;
  recentWeek = job ? weekStart(new Date(job.completedAt)) : undefined;
  const preview = elevated() && role !== 'operations';
  const operator = role === 'operations';
  get('workspace').hidden = false;
  get('workspace').dataset.screen = screen;
  get('screen').textContent = screens[screen];
  get('home').hidden = screen === (operator ? 'glance' : role);
  get('recentMenu').hidden = false;
  renderProfiles();
  get('directory').hidden = !['roles','accounts'].includes(screen);
  get('auditPanel').hidden = screen !== 'audit';
  get('blockEditor').hidden = true;
  auditPage = 0;
  get('active').replaceChildren();
  supervisorActivityKey = undefined;
  get('otherJobs').hidden = true;
  get('otherJobs').replaceChildren();
  get('records').replaceChildren();
  optionManager.hidden = screen !== 'options';
  get('moreDetails').hidden = screen !== 'glance';
  get('openShiftRoster').hidden = !elevated();
  get('shiftRoster').hidden = screen !== 'roster';
  get('activityFilters').hidden = screen !== 'glance' && screen !== 'details';
  for (const filter of get('activityFilters').querySelectorAll('details[open]')) filter.open = false;
  if (!get('activityFilters').hidden) {
    get('activityDate').max = dateKey(new Date());
    selectActivity(selection);
  }
  exportButton.hidden = screen !== 'details';
  (mobile(role) ? get('records') : get('entryPosition')).after(entry);
  entry.hidden = screen !== 'post';
  staffHasActivity = false;
  if (!keepEntry) {
    entry.reset();
    restoreOfficerLocationOnLoad = role === 'post';
  }
  const post = role === 'post';
  get('formTitle').textContent = post ? 'New service request' : 'Start my own activity';
  get('titleLabel').textContent = post ? 'Service needed' : 'Action';
  get('locationTitle').textContent = post ? 'Work location' : 'Location';
  get('submitJob').textContent = post ? 'Send request' : 'Start activity';
  get('submitJob').disabled = true;
  get('previewStatus').hidden = !preview || operatorMultiUserControls;
  if (role !== 'operations' || supervisorHome()) syncEntryOptions();
  else if (screen === 'options') showOptionDashboard('post');
  const person = profile;
  await refresh();
  if (profile === person && viewRole === role && screen === nextScreen && !operator && canWork()) {
    const post = officerWorkLocation();
    await client.rpc('record_shift_presence', {
      p_role: role, p_kind: 'visit', p_post: post?.id ?? null, p_building: post ? building.value : ''
    });
  }
}

function officerWorkLocation() {
  return viewRole === 'post' ? choicesFor('location').find(post => post.label === location.value) : undefined;
}

async function reportForDuty() {
  if (!canWork() || busy || reportDutyDialog.open) return;
  const person = profile;
  const role = viewRole;
  const post = officerWorkLocation();
  const buildingLocation = role === 'post' ? building.value : '';
  const patrolNumber = patrolBuildingLink.dataset.buildingNumber;
  if (role === 'post' && (!post || (building.required && !buildingLocation))) {
    say('Choose your work location and any required building location first.');
    (post ? building : location).focus();
    return;
  }
  const assignment = role === 'post' ? `an Officer at ${post.label}`
    : role === 'patrol' ? `Foot Patrol / Firewatch in Building ${patrolNumber}`
    : 'a Driver';
  get('reportDutyMessage').textContent =
    'This does not create a job. It tells your supervisor you are on shift and ready to work as ' + assignment + '.';
  reportDutyDialog.returnValue = '';
  const choice = await new Promise(resolve => {
    reportDutyDialog.addEventListener('close', () => resolve(reportDutyDialog.returnValue), {once: true});
    reportDutyDialog.showModal();
  });
  if (choice !== 'confirm' || person !== profile || role !== viewRole || !canWork() ||
    screen !== role || title.value !== dutyAction || get('submitJob').disabled ||
    (role === 'patrol' && patrolNumber !== patrolBuildingLink.dataset.buildingNumber) ||
    (role === 'post' && (officerWorkLocation() !== post || building.value !== buildingLocation))) return;
  const saved = await mutate('record_shift_presence', {
    p_role: role, p_kind: 'duty', p_post: post?.id ?? null, p_building: buildingLocation
  }, 'You are listed as on duty for this shift.');
  if (saved && person === profile && screen === role && title.value === dutyAction) {
    title.value = '';
    syncStaffEntryMode();
    syncLocation();
  }
}

async function refreshShiftRoster(current) {
  const {date, shift} = currentSelection();
  const [startHour, endHour] = shifts[shift];
  const start = dateAt(date, startHour);
  const end = dateAt(date, endHour);
  const prior = currentSelection(new Date(start.getTime() - 1));
  const status = get('rosterStatus');
  const groups = get('rosterGroups');
  const timeLabel = new Intl.DateTimeFormat(undefined, {hour: 'numeric', minute: '2-digit'});
  const shiftLabel = get('rosterShift');
  if (shiftLabel.dataset.start !== start.toISOString()) {
    shiftLabel.dataset.start = start.toISOString();
    shiftLabel.textContent = activityDateFormat.format(start) + ' · ' + timeLabel.format(start) + '–' + timeLabel.format(end);
    groups.replaceChildren();
    status.textContent = 'Loading shift roster…';
  }
  const {data, error} = await client.rpc('current_shift_roster', {
    p_start: start.toISOString(), p_previous: dateAt(prior.date, shifts[prior.shift][0]).toISOString(),
    p_end: end.toISOString()
  });
  if (generation !== current || screen !== 'roster') return;
  if (error) {
    groups.replaceChildren();
    status.textContent = 'Could not load the shift roster. Retrying…';
    return;
  }
  status.textContent = '';
  groups.replaceChildren();
  for (const [role, label] of [['driver', 'Drivers'], ['patrol', 'Foot Patrol / Firewatch'], ['post', 'Officers by post']]) {
    const section = node('section', '', 'roster-group');
    section.append(node('h2', label));
    const staff = data.filter(person => person.role === role);
    if (staff.length) {
      const list = node('ul');
      for (const person of staff) {
        const row = node('li');
        row.append(node('strong', person.name));
        if (person.overtime) row.append(node('span', ' (possible overtime)', 'roster-overtime'));
        if (person.post) row.append(node('span', person.post, 'roster-post'));
        list.append(row);
      }
      section.append(list);
    } else section.append(node('p', 'Nobody listed for this shift.', 'muted'));
    groups.append(section);
  }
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

function jobAssignees(job) {
  if (job.dispatch_role === 'supervisor') return jobPerson(job);
  if (job.dispatch_role !== 'patrol') return jobPerson(job, true);
  const names = node('span');
  names.append(job.patrol_name || 'Unassigned');
  if (job.assistance_requested_at) names.append(' / ', jobPerson(job, true));
  return names;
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
  for (const clock of get('workspace').querySelectorAll('.job-clock[data-started-at]')) {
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
  const role = viewRole;
  const supervisorJob = job.dispatch_role === 'supervisor';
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
      const args = {
        p_id: job.id,
        p_body: body, p_private: get('commentVisibility').value === 'private'
      };
      const {error} = await (supervisorJob ? client.rpc('finish_supervisor_activity', args)
        : client.rpc('update_dispatch_slot', {...args, p_role: role, p_operation: 'finish'}));
      if (dialog.token !== token) return;
      if (error) { get('dialogError').textContent = error.message; return; }
      get('active').querySelector('[data-started-at]')?.removeAttribute('data-started-at');
      dialog.close();
      say('Work marked finished.', true);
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
    get('transportConversationNotes').replaceChildren(...(current.job.transport_job_notes || [])
      .map(note => node('p', note.body, 'job-notes')));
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
    get('transportConversationNotes').replaceChildren();
    communicationDialog.showModal();
    refreshConversation();
  };
  return button;
}

function requestAssistance(job) {
  const dialog = get('assistanceDialog');
  const form = get('assistanceForm');
  const message = get('assistanceMessage');
  const error = get('assistanceError');
  const send = get('sendAssistance');
  const yes = get('assistanceYes');
  const no = get('assistanceNo');
  const cancel = get('cancelAssistance');
  const submit = async body => {
    if (send.disabled) return;
    send.disabled = yes.disabled = no.disabled = cancel.disabled = true;
    error.textContent = '';
    try {
      const result = await client.rpc('request_driver_assistance', {p_id: job.id, p_body: body});
      if (!dialog.open) return;
      if (result.error) {
        error.textContent = result.error.message;
        return;
      }
      dialog.close();
      say('Driver assistance requested.', true);
      await refresh();
    } catch {
      error.textContent = 'Could not request assistance. Try again.';
    } finally {
      send.disabled = yes.disabled = no.disabled = cancel.disabled = false;
    }
  };
  form.reset();
  error.textContent = '';
  get('assistanceQuestion').hidden = false;
  get('assistanceDraft').hidden = true;
  message.required = false;
  dialog.oncancel = event => { if (send.disabled) event.preventDefault(); };
  cancel.onclick = () => dialog.close();
  no.onclick = () => submit(null);
  yes.onclick = () => {
    get('assistanceQuestion').hidden = true;
    get('assistanceDraft').hidden = false;
    message.required = true;
    message.focus();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!message.required) return;
    const body = message.value.trim();
    if (body) submit(body);
    else error.textContent = 'Enter a message or cancel and choose No.';
  };
  dialog.showModal();
}

function dispatchDetails(card, job) {
  if (job.dispatch_role !== 'patrol') return;
  const status = (name, claimed, finished, timestamp) =>
    name + ' · ' + (finished ? 'Finished' : claimed ? 'Claimed' : 'Waiting') +
    (claimed ? ' by ' + claimed : '') + (timestamp ? ' · ' + format(timestamp) : '');
  card.append(node('p', status(views.patrol, job.patrol_name, job.patrol_finished_at,
    job.patrol_finished_at || job.patrol_claimed_at), 'dispatch-status'));
  if (job.assistance_requested_at) {
    card.append(node('p', status('Driver assistance', job.driver_name, job.driver_finished_at,
      job.driver_finished_at || job.claimed_at), 'dispatch-status'));
    if (viewRole === 'driver' && !job.driver && job.driver_assistance_note) {
      const note = job.driver_assistance_note;
      card.append(node('p', 'Assistance note from ' + note.author + ' · ' + format(note.created_at), 'muted'),
        node('p', note.body, 'job-notes'));
    }
  } else if (job.kind === 'request' && job.status !== 'Complete' && canWork() &&
    ((viewRole === 'post' && ownRequest(job)) || (viewRole === 'patrol' && ownPatrol(job)))) {
    const button = node('button', 'Request Driver Assistance', 'secondary');
    button.type = 'button';
    button.onclick = () => requestAssistance(job);
    card.append(button);
  }
}

function item(job) {
  const el = node('article', '', 'item');
  el.dataset.jobId = job.id;
  el.dataset.title = job.title;
  el.dataset.destination = where(job);
  el.tabIndex = -1;
  el.append(badge(job), node('p', job.title), jobContext(job), jobTimes(job), details(job));
  if (job.notes) el.append(node('p', job.notes, 'job-notes'));
  dispatchDetails(el, job);
  el.append(communicateButton(job));
  return el;
}

function driverItem(job, action, handler, disabled, current = false) {
  const slotStatus = job.dispatch_role === 'supervisor' ? job.status
    : job.status === 'Complete' || slotFinished(job) ? 'Complete'
    : slotOwner(job) ? 'In progress' : 'Pending';
  const card = node('article', '', `item driver-item driver-item-${statuses[slotStatus]}`);
  const heading = node('div', '', 'driver-item-heading');
  const status = node('div', '', 'driver-item-status');
  status.append(badge({...job, status: slotStatus}));
  if (slotStatus !== 'Complete') {
    const clock = node('span', '00:00', 'job-clock');
    clock.dataset.startedAt = job.created_at;
    clock.setAttribute('role', 'timer');
    clock.setAttribute('aria-label', 'Elapsed job time');
    status.append(clock);
  }
  const slotJob = viewRole === 'patrol' ? {...job, claimed_at: job.patrol_claimed_at,
    driver: job.patrol, driver_name: job.patrol_name, driver_profile: null} : job;
  heading.append(status, node(current ? 'h3' : 'h4', job.title, 'driver-item-title'), jobContext(slotJob), jobTimes(slotJob));
  card.append(heading, details(slotJob));
  if (job.notes) card.append(node('p', job.notes, 'job-notes'));
  for (const note of job.transport_job_notes || []) card.append(node('p', note.body, 'job-notes'));
  dispatchDetails(card, job);
  if (action) {
    const button = node('button', action, 'driver-item-action');
    button.type = 'button';
    button.disabled = disabled;
    button.onclick = handler;
    card.append(button);
  }
  if (current && job.kind === 'request') {
    const drop = node('button', 'Drop Job', 'secondary driver-item-action');
    drop.type = 'button';
    drop.disabled = disabled;
    drop.onclick = () => mutate('update_dispatch_slot',
      {p_id: job.id, p_role: viewRole, p_operation: 'drop'}, 'Job returned to the queue.');
    card.append(drop);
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
  if (job.dispatch_role === 'patrol') {
    assignment.push([views.patrol, job.patrol_name || 'Unassigned']);
    if (job.patrol_claimed_at) timing.push(['Patrol claimed', format(job.patrol_claimed_at)]);
    if (job.patrol_finished_at) timing.push(['Patrol finished', format(job.patrol_finished_at)]);
    if (job.assistance_requested_at) assignment.push(['Driver assistance', jobPerson(job, true)]);
  } else assignment.push(['Assigned to', jobPerson(job, true)]);
  if (job.claimed_at) timing.push([job.dispatch_role === 'patrol' ? 'Driver claimed' : 'Claimed', format(job.claimed_at)]);
  if (job.driver_finished_at && job.dispatch_role === 'patrol') timing.push(['Driver finished', format(job.driver_finished_at)]);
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
  const table = activityTable(['', 'Created', 'Details', 'Assignee', 'Status'], 'compact-table');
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
    row.insertCell().append(jobAssignees(job));
    row.insertCell().append(badge(job),
      node('small', time(job.completed_at || job.claimed_at || job.created_at), 'muted'));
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
  if (jobs.length) wrap.append(table);
  else wrap.append(node('p', 'No activity for this selection.', 'empty-state'));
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
  const supervisor = job.dispatch_role === 'supervisor';
  const driver = job.driver_profile?.nickname || job.driver_profile?.full || job.driver_name || '—';
  const patrol = job.dispatch_role === 'patrol';
  const requester = job.requester_profile?.nickname || job.requester_profile?.full || job.requester;
  const assigned = supervisor ? requester : patrol
    ? [job.patrol_name || '—', ...(job.assistance_requested_at ? [driver] : [])].join(' / ') : driver;
  return [(request ? 'REQ-' : 'ACT-') + String(job.id).padStart(3, '0'),
    request ? 'Request' : supervisor ? 'Supervisor activity' : patrol ? 'Foot Patrol / Firewatch activity' : 'Driver activity',
    request ? requester : '—', where(job) || '—',
    job.title, assigned, job.status, format(job.created_at),
    request ? format(firstClaim(job)) : '—', format(job.completed_at), job.completed_at ? duration(job) : '—',
    job.notes || '—'];
}

function activitySummary(counts) {
  const wrap = node('section', '', 'sheet');
  wrap.append(node('h2', 'Activity for current selection'));
  const totals = node('div', '', 'activity-totals');
  for (const [status, count] of Object.entries(counts)) {
    const card = node('div', '', 'activity-total activity-row-' + statuses[status]);
    card.append(node('strong', String(count)), node('small', status));
    totals.append(card);
  }
  wrap.append(totals);
  return wrap;
}

function detailedSheet(jobs, counts, hasNext) {
  const wrap = activitySummary(counts);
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
    values[activityColumns.indexOf('Assigned to')] = jobAssignees(job);
    values[activityColumns.indexOf('Status')] = badge(job);
    for (const value of values) row.insertCell().append(value);
  }
  if (jobs.length) {
    scroll.append(table);
    wrap.append(scroll);
  } else {
    wrap.append(node('p', 'No activity for this selection.', 'empty-state'));
  }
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
function weekStart(date) {
  return dateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() - date.getDay()));
}

function openCompletedJob(job) {
  if (!profile || !viewRole) return;
  closeMenus();
  showView(viewRole, 'recent', undefined, job);
}

async function refreshRecent(current) {
  const todayWeek = weekStart(new Date());
  const week = recentWeek || todayWeek;
  const start = dateAt(week).toISOString();
  const end = dateAt(week, 7 * 24).toISOString();
  const actor = profile.id;
  const completed = (columns, options) => client.from('jobs').select(columns, options)
    .eq('status', 'Complete').or(`creator.eq.${actor},driver.eq.${actor},patrol.eq.${actor}`);
  const target = recentJob;
  let historyPage = page;
  if (target) {
    const {count, error} = await completed('id', {count: 'exact', head: true})
      .gte('history_at', start).lt('history_at', end)
      .or(`history_at.gt.${target.completedAt},and(history_at.eq.${target.completedAt},id.gt.${target.id})`);
    if (current !== generation) return;
    if (error) return say('Could not locate the completed job.');
    historyPage = Math.floor(count / activityPageSize);
  }
  const [result, earlier, later] = await Promise.all([
    completed(jobListColumns).gte('history_at', start).lt('history_at', end)
      .order('history_at', {ascending: false}).order('id', {ascending: false})
      .range(historyPage * activityPageSize, (historyPage + 1) * activityPageSize),
    completed('history_at').lt('history_at', start).order('history_at', {ascending: false}).limit(1),
    completed('history_at').gte('history_at', end).order('history_at', {ascending: true}).limit(1)
  ]);
  if (current !== generation) return;
  if (result.error || earlier.error || later.error) return say('Could not refresh completed jobs. Check your connection.');
  page = historyPage;
  recentJob = undefined;
  const jobs = result.data.slice(0, activityPageSize);
  const hasNext = result.data.length > activityPageSize;
  const previousWeek = earlier.data.length ? weekStart(new Date(earlier.data[0].history_at)) : null;
  const nextWeek = later.data.length ? weekStart(new Date(later.data[0].history_at)) : week < todayWeek ? todayWeek : null;
  updateUnreadBadges(jobs);
  const key = JSON.stringify([week, page, jobs, hasNext, previousWeek, nextWeek, canWork()], omitUnreadCounts);
  if (!target && key === previousRows) return;
  previousRows = key;
  const records = get('records');
  const weeks = node('div', '', 'toolbar');
  const weekButton = (text, label, next) => {
    const button = node('button', text, 'secondary');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.disabled = !next;
    button.onclick = () => {
      recentWeek = next === todayWeek ? undefined : next;
      page = 0;
      refresh();
    };
    return button;
  };
  const range = node('span', activityDateFormat.format(dateAt(week)) + ' – ' +
    activityDateFormat.format(dateAt(week, 6 * 24)));
  range.setAttribute('aria-live', 'polite');
  weeks.append(weekButton('←', 'Previous week with jobs', previousWeek), range,
    weekButton('→', 'Next week', nextWeek));
  records.replaceChildren(node('h3', 'Completed jobs'), weeks);
  let focusedJob;
  for (const job of jobs) {
    const card = mobile(viewRole) ? driverItem(job) : item(job);
    records.append(card);
    if (job.id === target?.id) focusedJob = card;
  }
  if (!jobs.length) records.append(node('p', 'No jobs were completed this week.', 'empty-state'));
  appendPaging(records, page, hasNext);
  if (target) {
    if (focusedJob) {
      focusedJob.tabIndex = -1;
      focusedJob.focus();
    } else {
      get('screen').focus();
      say('This completed job is no longer available.');
    }
  }
}

function jobsForView(query, access) {
  if (viewRole === 'post') return query.or('creator_session.eq.' + profile.session_id + ',and(creator_session.is.null,creator.eq.' + profile.id + ')');
  if (viewRole === 'patrol') {
    query.eq('dispatch_role', 'patrol');
    if (access.patrol_post_id == null) query.eq('patrol_session', profile.session_id);
    else query.eq('patrol_queue_job', true);
  }
  if (viewRole === 'driver') {
    query.or('dispatch_role.eq.driver,assistance_requested_at.not.is.null');
  }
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
    ...Object.keys(statuses).map(status =>
      activityQuery(client.from('jobs').select('id', {count: 'exact', head: true}), selection)
        .eq('status', status))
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
  const counts = Object.fromEntries(Object.keys(statuses).map((status, index) => [status, totals[index].count]));
  updateUnreadBadges(records.data);
  const key = JSON.stringify([page, records.data, counts], omitUnreadCounts);
  if (key === previousRows) return;
  previousRows = key;
  const jobs = records.data.slice(0, activityPageSize);
  const hasNext = records.data.length > activityPageSize;
  const content = detailed ? [detailedSheet(jobs, counts, hasNext)] : [activitySummary(counts), sheet(jobs, hasNext)];
  get('records').replaceChildren(...content);
}

async function refreshSupervisorActivity(current) {
  const [available, activeJob] = await Promise.all([
    loadJobOptions(),
    client.from('jobs').select(jobListColumns).eq('dispatch_role', 'supervisor')
      .eq('creator', profile.id).eq('creator_session', profile.session_id).eq('status', 'In progress').maybeSingle()
  ]);
  if (generation !== current) return;
  if (activeJob.error) {
    get('submitJob').disabled = true;
    say('Could not load your current supervisor activity.');
    return;
  }
  if (!available.error) {
    const key = JSON.stringify(available.data);
    if (key !== catalogKey) {
      catalog = available.data;
      catalogKey = key;
      syncEntryOptions();
    }
  }
  const job = activeJob.data;
  entry.hidden = Boolean(job);
  get('submitJob').disabled = Boolean(job || available.error || !entryActions().length);
  if (available.error) say('Could not load supervisor actions.');
  const key = JSON.stringify(job, omitUnreadCounts);
  if (key !== supervisorActivityKey) {
    supervisorActivityKey = key;
    const active = get('active');
    active.replaceChildren();
    if (job) active.append(node('h3', 'Current job'), driverItem(job, 'Finish job', () => finishJobDialog(job), false, true));
    updateJobTimers();
  }
  if (job) updateUnreadBadges([job]);
}

function changeActivity(selection) {
  say('');
  selectActivity({...selection, manual: true});
  refresh();
}

async function chooseActivityDate(event) {
  const input = event.currentTarget;
  const date = input.value;
  const selection = activitySelection;
  const today = dateKey(new Date());
  pendingActivityDate = undefined;
  if (date === selection.date) {
    selection.manual = true;
    return;
  }
  if (date === today) {
    changeActivity({...selection, date});
    return;
  }
  if (!date || !input.validity.valid || date > today) {
    input.value = selection.date;
    say('Choose today or an earlier date with activity.');
    return;
  }
  const check = pendingActivityDate = Symbol();
  let result;
  try {
    result = await activityQuery(client.from('jobs').select('id'), {date, shift: 'day'}).limit(1);
  } catch {
    result = {error: true};
  }
  if (pendingActivityDate !== check) return;
  pendingActivityDate = undefined;
  if (activitySelection !== selection || input.value !== date || get('activityFilters').hidden) return;
  const {data, error} = result;
  if (error || !data.length) {
    input.value = selection.date;
    say(error ? 'Could not check this date. Try again.' : 'No activity on that date. Choose another date.');
    return;
  }
  changeActivity({...selection, date});
}

async function refresh() {
  if (!profile) return;
  if ((screen === 'glance' || screen === 'details') && !activitySelection.manual && !pendingActivityDate) {
    const next = currentSelection();
    if (next.shift !== activitySelection.shift || next.date !== activitySelection.date) selectActivity(next);
  }
  const current = ++generation;
  const currentProfile = profile;
  const access = await client.rpc('account_status');
  if (generation !== current || profile !== currentProfile) return;
  if (access.error) return accessError(access.error);
  if (access.data.roles.join() !== profile.roles.join()) {
    if (profile.roles.every(role => access.data.roles.includes(role))) {
      const {data, error} = await client.rpc('tracker_session');
      if (current !== generation || profile !== currentProfile) return;
      if (error) return accessError(error);
      if (data && currentProfile.roles.every(role => data.roles.includes(role))) {
        profile = data;
        for (const role of profile.roles) pendingProfileRoles.delete(role);
        renderProfiles();
        return;
      }
    }
    const {data} = await client.auth.getSession();
    if (profile === currentProfile) return showSession(data.session);
    return;
  }
  if (get('profiles').open && pendingProfileRoles.size) loadPendingProfileRoles().catch(() => {});
  if (!screen || !viewRole) return;
  if (screen === 'profile') return;
  if (screen === 'roster') return refreshShiftRoster(current);
  if (screen === 'recent') return refreshRecent(current);
  if (screen === 'accounts' || screen === 'roles') return refreshDirectory(current);
  if (screen === 'audit') {
    await refreshAudit(current);
    return;
  }
  if (screen === 'glance' || screen === 'details') {
    await Promise.all([refreshActivity(current), supervisorHome() ? refreshSupervisorActivity(current) : null]);
    return;
  }
  const managing = screen === 'options';
  const scopedJobs = managing ? null : jobsForView(client.from('jobs').select(jobListColumns), access.data);
  const [result, available, controls] = await Promise.all([
    scopedJobs?.neq('status', 'Complete').order('created_at'),
    loadJobOptions(),
    elevated() ? client.rpc('operator_controls_enabled') : { data: false }
  ]);
  if (generation !== current || profile !== currentProfile) return;
  if (!available.error) {
    catalogState = 'shared';
    editor.hidden = false;
    const availableOptions = available.data;
    const nextCatalog = JSON.stringify(availableOptions);
    if (nextCatalog !== catalogKey) {
      const previousCatalogSize = catalog.length;
      catalog = availableOptions;
      catalogKey = nextCatalog;
      if (viewRole !== 'operations') syncEntryOptions();
      else if (managing) {
        if (!editor.contains(document.activeElement) && !editingOption && !fields.label.value && !previousCatalogSize) {
          editOption(dashboardOptions()[0]);
        } else drawOptionList();
      }
    }
  } else {
    if (managing) get('optionError').textContent = available.error.message;
    else say('Could not load options.');
  }
  operatorMultiUserControls = catalogState === 'shared' && controls.data === true;
  get('previewStatus').hidden = !elevated() || viewRole === 'operations' || operatorMultiUserControls;
  renderPatrolPost(access.data);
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
  const jobs = result.data;
  updateUnreadBadges(jobs);
  const key = JSON.stringify([jobs, canWork(), access.data.patrol_post_id], omitUnreadCounts);
  if (key === previousRows) return;
  previousRows = key;
  const records = get('records');
  const active = get('active');
  active.replaceChildren();
  const isMobile = mobile(viewRole);
  const mine = isMobile ? jobs.filter(job => ownSlot(job) && !slotFinished(job)) : [];
  staffHasActivity = mine.some(job => job.kind === 'activity');
  const previousAction = title.value;
  syncStaffEntryMode();
  if (title.value !== previousAction) syncLocation();
  get('submitJob').disabled = !canWork() ||
    (viewRole === 'patrol' && access.data.patrol_post_id == null);
  entry.hidden = false;
  if (mine.length) active.append(node('h3', 'Your current jobs'), ...mine.map(job =>
    driverItem(job, 'Finish job', () => finishJobDialog(job), !canWork(), true)));
  records.replaceChildren(node('h3', viewRole === 'post' ? 'Your requests' : 'Request queue'));
  const visible = isMobile ? jobs.filter(job => !slotOwner(job)) : jobs;
  const otherJobs = get('otherJobs');
  const peers = isMobile ? jobs.filter(job => slotOwner(job) && !mine.includes(job)) : [];
  otherJobs.hidden = !peers.length;
  otherJobs.replaceChildren();
  if (peers.length) otherJobs.append(node('h3', 'Current jobs'), ...peers.map(job => driverItem(job)));
  for (const job of visible) {
    if (isMobile) {
      records.append(driverItem(job, 'Claim request', () => mutate('update_dispatch_slot',
        {p_id: job.id, p_role: viewRole, p_operation: 'claim'}, 'Request claimed.'), !canWork()));
    } else {
      records.append(item(job));
    }
  }
  if (!visible.length) records.append(node('p', viewRole === 'patrol' && access.data.patrol_post_id == null
    ? 'Choose a building to see its requests.' : isMobile ? 'No requests are waiting.' : 'You have no open requests.', 'empty-state'));
  updateJobTimers();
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
  resetMessenger(null);
  window.dispatchTheme.use(null);
  setPatrolPickerOpen(false);
  patrolBuildingLink.hidden = true;
  patrolBuildingLink.textContent = 'Choose building';
  patrolBuildingLink.setAttribute('aria-label', 'Choose patrol building');
  patrolPreviewPostId = undefined;
  if (officerLocationDialog.open) officerLocationDialog.close('cancel');
  if (reportDutyDialog.open) reportDutyDialog.close('cancel');
  get('openShiftRoster').hidden = true;
  officerLocation = null;
  restoreOfficerLocationOnLoad = false;
  if (get('assistanceDialog').open) get('assistanceDialog').close();
  if (communicationDialog.open) communicationDialog.close();
  if (get('informationDialog').open) get('informationDialog').close();
  if (dialog.open) dialog.close();
  if (get('deleteAccountDialog').open) get('deleteAccountDialog').close();
  closeProfileSettings();
  for (const id of ['discardAccessChanges', 'reviewAccountDialog', 'requestProfileDialog']) {
    if (get(id).open) get(id).close();
  }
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
  for (const card of document.querySelectorAll('main > .access-card')) card.hidden = true;
  accountMenu.hidden = !session;
  accountMenu.open = false;
  closeMenus();
  activeProfile = null;
  pendingProfileRoles.clear();
  ++profileRoleRead;
  get('directory').replaceChildren();
  for (const id of ['home','tools','drawer','profiles','recentMenu','moreDetails','auditPanel',
    'manageProfile'])
    get(id).hidden = true;
  exportButton.hidden = true;
  get('previewStatus').hidden = true;
  optionManager.hidden = true;
  editor.hidden = true;
  get('screen').textContent = 'Staff sign-in';
  entry.reset();
  if (recoveryToken || recoveryAuth) {
    accountMenu.hidden = true;
    showAccessScreen('resetPassword', false);
    return;
  }
  if (!session) {
    const page = new URLSearchParams(window.location.search).get('page');
    showAccessScreen(page === 'forgot-password' ? 'forgotPassword'
      : waitingForApproval ? 'approvalPending' : 'login', false);
    return;
  }
  waitingForApproval = false;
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
  try {
    officerLocation = JSON.parse(localStorage.getItem(officerLocationStorageKey()));
  } catch {
    // Start without a saved location when browser storage is unavailable.
  }
  resetMessenger(profile);
  window.dispatchTheme.use(profile);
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
  const login = get('login');
  setupAccessPassword(login);
  login.onsubmit = async event => {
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
  get('profiles').ontoggle = () => {
    if (get('profiles').open) loadPendingProfileRoles().catch(() => {});
  };
  get('profiles').querySelector('summary').addEventListener('click', () => {
    if (!get('profiles').open) setPatrolPickerOpen(false);
  });
  const profileMenu = get('profiles').querySelector('div');
  new ResizeObserver(() => {
    if (get('profiles').open && profileMenu.offsetHeight) {
      patrolProfilePicker.style.setProperty('--profile-menu-height', profileMenu.offsetHeight + 'px');
    }
  }).observe(profileMenu);
  get('closePatrolProfilePicker').onclick = () => {
    setPatrolPickerOpen(false);
    const profiles = get('profiles');
    const trigger = profiles.open ? profiles.querySelector('[data-role="patrol"]')
      : patrolBuildingLink.hidden ? profiles.querySelector('summary') : patrolBuildingLink;
    trigger?.focus();
  };
  patrolBuildingLink.onclick = () => openPatrolProfilePicker(patrolBuildingLink);
  setupAccounts();
  setupProfileSettings();
  setupPasswordRecovery();
  const navigate = (nextScreen, selection) => {
    if (!elevated() || (nextScreen === 'audit' && profile.role !== 'admin')) return;
    accountMenu.open = false;
    showView('operations', nextScreen, selection);
    get('screen').focus();
  };
  const navigateRecent = () => {
    if (!profile || !viewRole) return;
    accountMenu.open = false;
    showView(viewRole, 'recent');
    get('screen').focus();
  };
  get('brandHome').onclick = returnToDefaultScreen;
  get('home').onclick = returnToDefaultScreen;
  get('recentMenu').onclick = navigateRecent;
  get('moreDetails').onclick = () => navigate('details', activitySelection);
  get('openShiftRoster').onclick = () => navigate('roster');
  const activityFilters = get('activityFilters');
  activityFilters.onchange = event => {
    if (event.target.name === 'activityShift') changeActivity({...activitySelection, shift: event.target.value});
  };
  activityFilters.onclick = event => {
    if (event.target.name === 'activityShift' && event.target.value === activitySelection.shift) {
      activitySelection.manual = true;
    }
  };
  const activityFilterBoxes = activityFilters.querySelectorAll('details');
  for (const filter of activityFilterBoxes) {
    filter.querySelector('summary').onclick = event => {
      if (filter.open) event.preventDefault();
    };
  }
  const collapseActivityFilters = event => {
    for (const filter of activityFilterBoxes) {
      if (filter.open && !filter.contains(event.target)) filter.open = false;
    }
  };
  for (const type of ['pointerdown', 'focusin', 'click']) document.addEventListener(type, collapseActivityFilters);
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
  get('optionTabs').onclick = event => {
    const button = event.target.closest('[data-dashboard]');
    if (button && !busy) showOptionDashboard(button.dataset.dashboard);
  };
  get('optionSearch').oninput = drawOptionList;
  get('addOption').onclick = () => openOptionEditor();
  get('cancelOption').onclick = () => showOptionDashboard(optionDashboard);
  fields.buildingNumber.oninput = () => {
    fields.buildingNumber.value = fields.buildingNumber.value.replace(/[^0-9]/g, '').slice(0,3);
  };
  editor.onsubmit = async event => {
    event.preventDefault();
    if (!elevated() || screen !== 'options' || catalogState !== 'shared' || busy) return;
    const existing = editingOption;
    const dashboard = optionDashboard;
    const category = optionDashboards[dashboard].category;
    const label = fields.label.value.trim();
    const type = new FormData(editor).get('optionType');
    const error = get('optionError');
    error.textContent = '';
    get('optionSuccess').textContent = '';
    const buildingPost = category === 'location' && type === 'building';
    const number = fields.buildingNumber.value;
    const buildings = buildingPost
      ? [...new Set(fields.buildings.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))]
      : existing?.buildings ?? [];
    if (!label) { error.textContent = 'Enter an option name.'; return; }
    if (category !== 'service' && !type) { error.textContent = 'Choose one option.'; return; }
    if (buildingPost && !/^[0-9]{1,3}$/.test(number)) {
      error.textContent = 'Enter a building number from 0 to 999.';
      return;
    }
    if (buildings.some(value => Array.from(value).length > 80)) {
      error.textContent = 'Building locations must be 80 characters or fewer.';
      return;
    }
    const values = {label, buildings,
      requires_location: (category === 'action' || category === 'supervisor_action') && fields.requiresLocation.checked,
      classification: category === 'location' ? type : null, eligibility: category === 'action' ? type : null,
      building_number: buildingPost ? Number(number) : null};
    if (existing?.transport) values.transport_options = Object.fromEntries(
      transportChoices.map(([key,name]) => [key,fields[name].checked]));
    busy = true;
    optionManager.inert = true;
    try {
      const result = existing
        ? await client.from('job_options').update(values).eq('id', existing.id).select('id').single()
        : await client.from('job_options').insert({...values, category}).select('id').single();
      if (result.error) {
        error.textContent = result.error.message.includes('unique_building_number')
          ? 'This building number is already in use.' : result.error.message;
        return;
      }
      await refresh();
      if (screen !== 'options' || optionDashboard !== dashboard) return;
      if (category === 'action' && type !== 'shared' && type !== dashboard) showOptionDashboard(type);
      get('optionSearch').value = '';
      editOption(dashboardOptions().find(option => option.id === result.data.id));
      get('optionSuccess').textContent = label + (existing ? ' saved in ' : ' added to ') + optionDestination(category, type) + '.';
      get('optionList').querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
    } catch {
      error.textContent = 'Could not save the option. Try again.';
    } finally {
      optionManager.inert = false;
      busy = false;
    }
  };
  get('removeOption').onclick = async () => {
    if (!elevated() || screen !== 'options' || catalogState !== 'shared' || busy) return;
    const existing = editingOption;
    if (!existing || !await confirmAction('Remove "' + existing.label + '"?', 'Remove option')) return;
    const saved = await save(() => client.from('job_options').delete().eq('id', existing.id).select('id').single());
    if (screen !== 'options' || editingOption !== existing) return;
    if (saved) {
      editOption();
      get('optionSuccess').textContent = existing.label + ' removed.';
    } else get('optionError').textContent = get('notice').textContent;
  };
  title.onchange = () => {
    syncStaffEntryMode();
    syncLocation();
  };
  location.onchange = () => {
    building.value = '';
    entry.elements.exactBuilding.value = '';
    syncLocation();
    rememberOfficerLocation();
  };
  building.onchange = () => rememberOfficerLocation();
  for (const [,name] of transportChoices) entry.elements[name].onchange = syncTransportNotes;
  entry.onsubmit = async event => {
    event.preventDefault();
    const role = viewRole;
    const supervisor = supervisorHome();
    const person = profile;
    if (get('submitJob').disabled || busy || officerLocationDialog.open || reportDutyDialog.open) return;
    if (title.value === dutyAction && (role === 'post' || mobile(role))) {
      if (entry.reportValidity()) await reportForDuty();
      return;
    }
    if (staffHasActivity && mobile(role)) return;
    if (role === 'post' && (!entry.reportValidity() || !await confirmOfficerLocation(person))) return;
    const submittedFrom = generation;
    const requestCards = () => [...get('records').querySelectorAll('[data-job-id]')];
    const existingIds = new Set(requestCards().map(card => card.dataset.jobId));
    const job = {
      p_title: title.value, p_location: location.value, p_building: building.value,
      p_notes: notes.value.trim()
    };
    const destination = where({location: job.p_location, building: job.p_building});
    const confirmation = role === 'post'
      ? `Request sent for ${job.p_title}${destination ? ' at ' + destination : ''}.`
      : 'Activity started.';
    const transport = transportAction();
    const form = entry.elements;
    const saved = await (transport ? save(() => client.rpc('start_transport', {
      p_option: transport.id, p_post: choicesFor('location').find(post => post.label === location.value)?.id ?? null,
      p_building: building.value || form.exactBuilding.value, p_notes: job.p_notes,
      p_driver: form.transportDriver.checked, p_patrol: form.transportPatrol.checked,
      p_cover: form.transportCoverage.checked, p_rest: form.transportRest.checked,
      p_driver_note: form.driverNote.value, p_patrol_note: form.patrolNote.value, p_cover_note: form.coverNote.value
    }), 'Transport job posted.') : supervisor ? save(() => client.rpc('start_supervisor_activity', job), confirmation)
      : mutate('create_job', {...job, p_view: role}, confirmation));
    if (saved && profile === person && viewRole === role && generation === submittedFrom + 1) {
      if (role === 'post') {
        title.value = '';
        notes.value = '';
        requestCards().reverse().find(card => !existingIds.has(card.dataset.jobId)
          && card.dataset.title === job.p_title && card.dataset.destination === destination)?.focus();
      } else {
        entry.reset();
        syncEntryOptions();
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
let pendingProfileRoles = new Set();
let profileRoleRead = 0;
let sortField = 'full';
let ascending = true;
let showUnverified = false;

async function accessError(error) {
  waitingForApproval = error.code === 'P0001'
    && error.message === 'Email confirmed. Waiting for admin approval.';
  say(waitingForApproval ? '' : error.message);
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

function submitAccountForm(form, submit, ready) {
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit], button:not([type])');
    if (button.disabled || (ready && !ready())) return;
    const values = Object.fromEntries(new FormData(form));
    button.disabled = true;
    if (ready) form.inert = true;
    say('');
    try {
      await submit(values);
    } catch (error) {
      say(accountEmailError(error));
    } finally {
      if (ready) form.inert = false;
      button.disabled = ready ? !ready() : false;
    }
  };
}

function accountEmailError(error) {
  const message = String(error?.message || '');
  if (/three account emails|three emails.*30 minutes|email.*30 minutes/i.test(message)) {
    return 'You have requested three account emails in the last 30 minutes. Please wait before requesting another.';
  }
  return message || 'Could not complete the request. Try again.';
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

function showAccessScreen(id, focus = true) {
  for (const card of document.querySelectorAll('main > .access-card')) card.hidden = card.id !== id;
  const heading = get('screen');
  heading.textContent = get(id).dataset.title;
  if (focus) heading.focus();
}

function hasUnsavedAccountEntries(form) {
  return [...form.querySelectorAll('input:not(:disabled)')].some(input =>
    input.type === 'checkbox' ? input.checked !== input.defaultChecked : input.value !== input.defaultValue);
}

function confirmAccessNavigation(signedIn, resetLink) {
  const dialog = get('discardAccessChanges');
  get('discardAccessMessage').textContent = resetLink
    ? 'Leaving this page will discard your password reset link and any entries on this page.'
    : 'You have unsaved changes. If you leave this page, your changes will be lost.';
  get('discardAccessConfirm').textContent = signedIn ? 'Discard and go home' : 'Discard and go to sign-in';
  dialog.returnValue = 'stay';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'leave'), {once: true});
    dialog.showModal();
  });
}

async function returnToDefaultScreen(event) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const signedIn = Boolean(profile && viewRole);
  const accountForms = document.querySelectorAll('form.access-card:not([hidden]), #profileSettings:not([hidden]) form:not([hidden])');
  const resetLink = !get('resetPassword').hidden && Boolean(recoveryToken || recoveryAuth);
  const dirty = [...accountForms].some(hasUnsavedAccountEntries);
  if (!signedIn && !resetLink && !dirty) return;

  event.preventDefault();
  if (get('discardAccessChanges').open || [...accountForms].some(form => form.inert)) return;
  const leavingProfile = profile;
  const leavingScreen = screen;
  if ((resetLink || dirty) && !await confirmAccessNavigation(signedIn, resetLink)) return;
  if (profile !== leavingProfile || screen !== leavingScreen) return;

  if (signedIn) {
    closeMenus();
    say('');
    const selection = screen === 'glance' || screen === 'details' ? activitySelection : undefined;
    await showView(viewRole, undefined, selection);
    get('screen').focus();
  } else {
    window.location.assign(appUrl);
  }
}

function setupAccessPassword(form, updateSubmit) {
  const toggle = form.querySelector('[data-password-toggle]');
  toggle.onclick = () => {
    setPasswordVisibility(toggle, get(toggle.dataset.passwordToggle).type === 'password');
    updateSubmit?.();
  };
  form.onreset = () => {
    setPasswordVisibility(toggle, false);
    if (updateSubmit) queueMicrotask(updateSubmit);
  };
}

function accessPasswordReady(form) {
  const {password, confirmation} = form.elements;
  return !form.hidden && form.checkValidity() && Array.from(password.value).length >= 6
    && (confirmation.disabled || confirmation.value === password.value);
}

function setupPasswordRecovery() {
  const forgot = get('forgotPassword');
  const reset = get('resetPassword');
  const ready = () => accessPasswordReady(reset);
  reset.oninput = () => { reset.querySelector('[type=submit]').disabled = reset.inert || !ready(); };
  setupAccessPassword(reset, reset.oninput);

  submitAccountForm(forgot, async ({email}) => {
    const {error} = await client.auth.resetPasswordForEmail(email.trim(), {redirectTo: appUrl});
    if (forgot.hidden) return;
    if (error && error.code !== 'user_not_found') return say(accountEmailError(error));
    forgot.reset();
    showAccessScreen('resetRequested');
  }, () => !forgot.hidden && forgot.checkValidity());

  submitAccountForm(reset, async ({password, confirmation}) => {
    if ((!recoveryToken && !recoveryAuth) || !validateNewPassword(password, confirmation)) return;
    if (!recoveryAuth) {
      const auth = temporaryAuth();
      const {data, error} = await auth.verifyOtp({token_hash: recoveryToken, type: 'recovery'});
      if (error && ![400, 403, 422].includes(error.status)) return say(error.message);
      if (error || !data?.session) {
        recoveryToken = null;
        reset.reset();
        window.history.replaceState(null, '', appUrl);
        showAccessScreen('resetInvalid');
        return;
      }
      recoveryAuth = auth;
    }
    const {error} = await recoveryAuth.updateUser({password});
    if (error) return say(accountEmailError(error));
    await recoveryAuth.signOut({scope: 'local'});
    recoveryAuth = null;
    recoveryToken = null;
    reset.reset();
    window.history.replaceState(null, '', appUrl);
    showAccessScreen('resetComplete');
  }, ready);
}


function setPasswordVisibility(toggle, visible) {
  const input = get(toggle.dataset.passwordToggle);
  input.type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(visible));
  const action = visible ? 'Hide' : 'Show';
  toggle.setAttribute('aria-label', toggle.getAttribute('aria-label').replace(/^\w+/, action));
  const confirmation = input.name === 'password' && input.form.elements.namedItem('confirmation');
  if (confirmation) {
    confirmation.disabled = visible;
    confirmation.closest('[data-password-confirmation]').hidden = visible;
    if (visible) confirmation.value = '';
  }
}

function setProfileFieldEditing(form, editing) {
  const toggle = document.querySelector(`[aria-controls="${form.id}"]`);
  form.hidden = !editing;
  toggle.textContent = editing ? 'Cancel' : 'Change';
  toggle.setAttribute('aria-expanded', String(editing));
  if (!editing) {
    form.reset();
    for (const eye of form.querySelectorAll('[data-password-toggle]')) {
      setPasswordVisibility(eye, false);
    }
    form.querySelector('[type=submit]').disabled = true;
  }
}

function closeProfileSettings() {
  const settings = get('profileSettings');
  if (settings.hidden) return;
  settings.hidden = true;
  for (const form of settings.querySelectorAll('.profile-details')) setProfileFieldEditing(form, false);
  for (const form of settings.querySelectorAll('[data-name]')) {
    form.reset();
    form.querySelector('[type=submit]').disabled = true;
  }
}

function showProfileChangeAge(id, label, changedAt) {
  const elapsed = Math.max(0, Date.now() - Date.parse(changedAt));
  let age = 'Never';
  if (Number.isFinite(elapsed)) {
    const formatter = new Intl.RelativeTimeFormat(document.documentElement.lang || 'en', {numeric: 'always'});
    const seconds = Math.floor(elapsed / 1000);
    const units = [['year', 31536000], ['month', 2592000], ['week', 604800],
      ['day', 86400], ['hour', 3600], ['minute', 60]];
    const unit = units.find(([, size]) => seconds >= size);
    age = unit ? formatter.format(-Math.floor(seconds / unit[1]), unit[0]) : 'Just now';
  }
  get(id).textContent = label + ': ' + age;
}

function showProfileEmail(settings) {
  get('profileCurrentEmail').textContent = settings.email;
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
      return {error: {message: 'Open Settings again and retry.'}};
    }
    return await update(auth);
  } finally {
    await auth.signOut({scope: 'local'});
  }
}

function setupDisplaySettings() {
  const theme = window.dispatchTheme;
  const palette = get('displayPalette');
  const dark = get('displayDark');
  const controls = get('displayControls');
  const status = get('displayStatus');
  palette.append(node('span'));
  for (const family of theme.families) palette.append(node('span', family, 'display-family'));
  for (const [index, colors] of theme.swatches.entries()) {
    palette.append(node('span', theme.shades[index], 'display-shade'));
    for (const color of colors) {
      const label = node('label', '', 'display-swatch');
      label.title = color.name;
      label.style.setProperty('--swatch', color.value);
      const input = node('input');
      input.type = 'radio';
      input.name = 'displayColor';
      input.value = color.id;
      input.setAttribute('aria-label', color.name);
      label.append(input);
      palette.append(label);
    }
  }

  function show(preferences, message = '') {
    const color = theme.colors.get(preferences.display_color) || theme.colors.get(theme.defaults.display_color);
    dark.checked = preferences.display_dark === true;
    for (const input of palette.querySelectorAll('input')) input.checked = input.value === color.id;
    status.textContent = message || color.name + ' · ' + (dark.checked ? 'Dark mode' : 'Light mode');
  }

  controls.onchange = async () => {
    if (!profile || controls.disabled) return;
    if (busy) {
      show(profile, 'Wait for the current change to finish, then try again.');
      return;
    }
    const sessionProfile = profile;
    const selection = {
      display_color: palette.querySelector(':checked')?.value || theme.defaults.display_color,
      display_dark: dark.checked
    };
    busy = controls.disabled = true;
    theme.use(selection);
    show(selection, 'Saving display settings…');
    let message;
    try {
      const {error} = await client.rpc('update_dispatch_display', {
        p_color: selection.display_color, p_dark: selection.display_dark
      });
      if (error) message = error.message;
      else if (profile === sessionProfile) Object.assign(profile, selection);
    } catch {
      message = 'Could not save display settings. Try again.';
    } finally {
      busy = controls.disabled = false;
      if (profile === sessionProfile) {
        theme.use(profile);
        show(profile, message);
      } else if (profile) show(profile);
    }
  };

  return show;
}

function setupProfileSettings() {
  const settings = get('profileSettings');
  const showDisplaySettings = setupDisplaySettings();
  const nameForms = [...settings.querySelectorAll('[data-name]')];
  const passwordForm = get('profilePassword');
  const emailForm = get('profileEmail');
  let currentEmail;

  const passwordReady = () => {
    const {password, confirmation} = passwordForm.elements;
    return !passwordForm.hidden && passwordForm.checkValidity() && Array.from(password.value).length >= 6
      && (confirmation.disabled || confirmation.value === password.value);
  };
  const emailReady = () => !emailForm.hidden && emailForm.checkValidity()
    && emailForm.elements.email.value.toLowerCase() !== currentEmail?.toLowerCase();

  for (const [form, ready] of [[passwordForm, passwordReady], [emailForm, emailReady]]) {
    const edit = settings.querySelector(`[aria-controls="${form.id}"]`);
    const submit = form.querySelector('[type=submit]');
    form.oninput = () => { submit.disabled = form.inert || !ready(); };
    edit.onclick = () => {
      if (form.inert) return;
      const opening = form.hidden;
      setProfileFieldEditing(form, opening);
      if (opening) form.querySelector('input').focus();
      say('');
    };
    for (const toggle of form.querySelectorAll('[data-password-toggle]')) {
      toggle.onclick = () => {
        setPasswordVisibility(toggle, get(toggle.dataset.passwordToggle).type === 'password');
        form.oninput();
      };
    }
  }

  get('manageProfile').onclick = async () => {
    if (!profile) return;
    closeMenus();
    if (screen === 'profile') return;
    const person = profile;
    const role = viewRole;
    const previousScreen = screen;
    const {data, error} = await client.rpc('tracker_profile');
    if (profile !== person || viewRole !== role || screen !== previousScreen) return;
    if (error) return say(accountEmailError(error));
    profileReturn = {screen, selection: activitySelection};
    ++generation;
    screen = 'profile';
    patrolBuildingLink.hidden = true;
    get('workspace').hidden = true;
    get('home').hidden = false;
    showDisplaySettings(profile);
    for (const form of nameForms) {
      const input = form.elements[form.dataset.name];
      input.defaultValue = input.value = data[form.dataset.name] ?? '';
      form.oninput();
    }
    currentEmail = data.email;
    showProfileEmail(data);
    showProfileChangeAge('profilePasswordAge', 'Last password change', data.password_changed_at);
    showProfileChangeAge('profileEmailAge', 'Last email change', data.email_changed_at);
    settings.hidden = false;
    say('');
    get('screen').textContent = 'Settings';
    get('screen').focus();
  };

  for (const form of nameForms) {
    const key = form.dataset.name;
    const input = form.elements[key];
    const ready = () => input.value.trim() !== input.defaultValue && (!input.required || !!input.value.trim());
    form.oninput = () => { form.querySelector('[type=submit]').disabled = form.inert || !ready(); };
    submitAccountForm(form, async values => {
      if (screen !== 'profile' || busy) return;
      const params = {p_first_name: null, p_last_name: null, p_nickname: null};
      const value = values[key].trim();
      params['p_' + key] = value;
      const personId = profile.id;
      const profileVisit = profileReturn;
      busy = true;
      try {
        const {data, error} = await client.rpc('update_tracker_profile', params);
        if (profile?.id !== personId) return;
        if (!error) profile = data;
        if (screen !== 'profile' || profileReturn !== profileVisit) return;
        if (error) return say(error.message);
        input.defaultValue = input.value = value;
        say(form.querySelector('label').textContent + ' successfully changed.', true);
      } finally { busy = false; }
    }, ready);
  }

  submitAccountForm(passwordForm, async ({current_password, password, confirmation}) => {
    if (screen !== 'profile' || !validateNewPassword(password, confirmation)) return;
    const profileVisit = profileReturn;
    const {error} = await client.auth.updateUser({password, current_password});
    if (screen !== 'profile' || profileReturn !== profileVisit) return;
    if (error) return say(accountEmailError(error));
    setProfileFieldEditing(passwordForm, false);
    settings.querySelector('[aria-controls="profilePassword"]').focus();
    showProfileChangeAge('profilePasswordAge', 'Last password change', new Date());
    say('Password successfully changed.', true);
  }, passwordReady);

  submitAccountForm(emailForm, async ({current_password, email}) => {
    if (screen !== 'profile') return;
    const profileVisit = profileReturn;
    const {data, error} = await withCurrentPassword(currentEmail, current_password,
      auth => auth.updateUser({email}, {emailRedirectTo: appUrl}));
    if (screen !== 'profile' || profileReturn !== profileVisit) return;
    if (error) return say(accountEmailError(error));
    setProfileFieldEditing(emailForm, false);
    settings.querySelector('[aria-controls="profileEmail"]').focus();
    const updatedEmail = data?.user?.email;
    if (updatedEmail?.toLowerCase() === email.toLowerCase()) {
      currentEmail = updatedEmail;
      showProfileEmail({email: currentEmail});
      showProfileChangeAge('profileEmailAge', 'Last email change', new Date());
      say('Email successfully changed.', true);
    } else {
      showProfileEmail({email: currentEmail, pending_email: email});
      say('Confirmation email sent. Confirm your new address to finish changing it.', true);
    }
  }, emailReady);
}


function setupAccounts() {
  const signup = get('signup');
  get('register').onclick = () => {
    get('login').reset();
    say('');
    showAccessScreen('signup');
  };
  get('backLogin').onclick = () => {
    signup.reset();
    say('');
    showAccessScreen('login');
  };

  const selectedRoles = () => [...signup.querySelectorAll('[name=requestedRole]:checked')].map(box => box.value);
  const ready = () => accessPasswordReady(signup) && Boolean(
    signup.elements.first_name.value.trim() && signup.elements.last_name.value.trim() && selectedRoles().length);
  signup.oninput = () => { signup.querySelector('[type=submit]').disabled = signup.inert || !ready(); };
  setupAccessPassword(signup, signup.oninput);

  submitAccountForm(signup, async ({first_name, last_name, nickname, email, password, confirmation}) => {
    if (!validateNewPassword(password, confirmation)) return;
    const {error} = await client.auth.signUp({
      email: email.trim(), password,
      options: {data: {first_name: first_name.trim(), last_name: last_name.trim(),
        nickname: nickname.trim(), roles: selectedRoles()}, emailRedirectTo: appUrl}
    });
    if (signup.hidden) return;
    if (error) return say(accountEmailError(error));
    signup.reset();
    showAccessScreen('accountRequested');
  }, ready);

  get('tools').onclick = () => {
    closeMenus();
    drawer(true);
  };
  get('toggleTools').onclick = () => drawer(!get('drawer').classList.contains('expanded'));
  get('drawer').querySelector('nav').addEventListener('click', () => drawer(false));
  document.addEventListener('pointerdown', event => {
    if (!get('profiles').contains(event.target) && !patrolProfilePicker.contains(event.target)) get('profiles').open = false;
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
  renderProfileChoices();
}

function renderProfileChoices() {
  const picker = get('profiles');
  const list = picker.querySelector('div');
  const focusedRole = list.contains(document.activeElement) ? document.activeElement.dataset.role : null;
  const available = profile.roles;
  const roles = ['admin','supervisor','driver','post','patrol'].filter(role =>
    available.includes(role) || (!elevated() && (mobile(role) || role === 'post')));
  list.replaceChildren();
  for (const role of roles) {
    const allowed = available.includes(role);
    const pending = !allowed && pendingProfileRoles.has(role);
    const icon = node('img');
    icon.src = 'icons/' + role + '.png';
    icon.alt = '';
    if (activeProfile === role) {
      const summaryIcon = icon.cloneNode();
      summaryIcon.alt = views[role];
      picker.querySelector('summary').replaceChildren(summaryIcon, '›');
    }
    const button = node('button');
    button.type = 'button';
    button.dataset.role = role;
    button.append(icon, views[role]);
    if (!allowed) {
      button.className = 'profile-unavailable';
      button.append(node('small', pending ? 'Request pending' : 'Request access'));
      button.disabled = pending;
      button.onclick = () => {
        if (role !== 'patrol') setPatrolPickerOpen(false);
        requestProfileAccess(role);
      };
    } else if (role === 'patrol') {
      button.setAttribute('aria-controls', 'patrolProfilePicker');
      button.setAttribute('aria-expanded', String(!patrolProfilePicker.hidden));
      button.onclick = () => openPatrolProfilePicker(button);
    } else {
      button.onclick = () => {
        setPatrolPickerOpen(false);
        closeMenus();
        if (role === activeProfile) return;
        activeProfile = role;
        showView(['supervisor','admin'].includes(role) ? 'operations' : role);
      };
    }
    list.append(button);
    if (focusedRole === role && !button.disabled) button.focus();
  }
}

async function loadPendingProfileRoles() {
  const personId = profile?.id;
  const session = loadedSessionId;
  const read = ++profileRoleRead;
  if (!personId || elevated() || ['driver','post','patrol'].every(role => profile.roles.includes(role))) return;
  const {data, error} = await client.rpc('tracker_role_requests');
  if (error || read !== profileRoleRead || profile?.id !== personId || loadedSessionId !== session) return;
  const pending = new Set(data.map(request => request.role));
  if (pending.size === pendingProfileRoles.size && [...pending].every(role => pendingProfileRoles.has(role))) return;
  pendingProfileRoles = pending;
  if (get('profiles').open) renderProfileChoices();
}

function requestProfileAccess(role) {
  if (!profile || elevated() || profile.roles.includes(role) || pendingProfileRoles.has(role)) return;
  const dialog = get('requestProfileDialog');
  if (dialog.open) return;
  const form = get('requestProfileForm');
  const status = get('requestProfileStatus');
  const personId = profile.id;
  const session = loadedSessionId;
  get('requestProfileTitle').textContent = 'Request ' + views[role] + ' access?';
  status.hidden = true;
  get('cancelProfileRequest').onclick = () => dialog.close();
  dialog.oncancel = event => { if (form.inert) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (form.inert || profile?.id !== personId || loadedSessionId !== session) return;
    form.inert = true;
    status.hidden = true;
    try {
      const {error} = await client.rpc('request_tracker_role', {p_role: role});
      if (!dialog.open || profile?.id !== personId || loadedSessionId !== session) return;
      if (error) {
        status.textContent = error.message;
        status.hidden = false;
        return;
      }
      ++profileRoleRead;
      pendingProfileRoles.add(role);
      dialog.close();
      if (get('profiles').open) renderProfileChoices();
      say(views[role] + ' access requested.', true);
    } catch {
      status.textContent = 'Could not send the request. Try again.';
      status.hidden = false;
    } finally {
      form.inert = false;
    }
  };
  dialog.showModal();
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

function reviewAccount(person) {
  if (busy || profile?.role !== 'admin' || screen !== 'accounts') return;
  if (!person.verified) return say('This account must confirm its email before it can be approved.');
  const dialog = get('reviewAccountDialog');
  const form = get('reviewAccountForm');
  const submit = form.querySelector('[type=submit]');
  const status = get('reviewAccountStatus');
  const checkboxes = [...form.querySelectorAll('[name=assignedRole]')];
  const supervisor = checkboxes.find(box => box.value === 'supervisor');
  const chosenRoles = () => checkboxes.filter(box => box.checked).map(box => box.value);

  get('reviewAccountName').textContent = person.full;
  get('reviewAccountEmail').textContent = person.email;
  get('reviewRequestedRoles').textContent = person.roles.map(role => views[role]).join(', ');
  for (const box of checkboxes) box.checked = person.roles.includes(box.value);
  form.oninput = () => {
    for (const box of checkboxes) {
      if (box === supervisor) continue;
      box.disabled = supervisor.checked;
      if (supervisor.checked) box.checked = true;
    }
    submit.disabled = !chosenRoles().length;
  };
  status.hidden = true;
  form.oninput();
  const reviewer = profile;

  get('cancelAccountReview').onclick = () => dialog.close();
  dialog.oncancel = event => { if (form.inert) event.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    const roles = chosenRoles();
    if (busy || form.inert || profile !== reviewer || screen !== 'accounts' || !roles.length) return;
    status.hidden = true;
    form.inert = true;
    try {
      const approved = await changeStaff(person, 'approve_with_roles', roles);
      if (!dialog.open || profile !== reviewer || screen !== 'accounts') return;
      if (approved) {
        dialog.close();
      } else {
        status.textContent = get('notice').textContent;
        status.hidden = false;
      }
    } catch {
      status.textContent = 'Could not complete the request. Try again.';
      status.hidden = false;
    } finally {
      form.inert = false;
    }
  };
  dialog.showModal();
}

function approvalCell(cell, person) {
  cell.className = 'approval';
  if (!person.approved) {
    cell.append(statusIcon('pending', 'Review ' + person.full, () => reviewAccount(person)));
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
  const [{data, error}, requests] = await Promise.all([
    client.rpc('staff_directory', {p_accounts: accounts}),
    accounts ? null : client.rpc('tracker_role_requests', {p_review: true})
  ]);
  if (current !== generation) return;
  if (error) return say(error.message);
  const snapshot = JSON.stringify([data, requests]);
  if (previousRows === snapshot) return;
  previousRows = snapshot;
  renderDirectory(data, accounts, requests);
}
function renderRoleRequests(requests, error) {
  const section = node('section', '', 'role-review');
  section.append(node('h2', 'Role requests'));
  if (error || !requests.length) {
    section.append(node('p', error ? 'Could not load role requests.' : 'No pending role requests.', 'muted'));
    return section;
  }
  for (const request of requests) {
    const row = node('div', '', 'role-review-row');
    const details = node('div');
    details.append(node('strong', request.name), node('small', views[request.role] + ' · ' + format(request.requested_at), 'muted'));
    const actions = node('div', '', 'role-review-actions');
    const approve = node('button', 'Approve ' + views[request.role]);
    const deny = node('button', 'Deny', 'secondary');
    for (const button of [approve, deny]) {
      const approving = button === approve;
      const action = approving ? 'Approve' : 'Deny';
      button.type = 'button';
      button.setAttribute('aria-label', action + ' ' + views[request.role] + ' access for ' + request.name);
      button.onclick = async () => {
        if (busy || screen !== 'roles' || !elevated()) return;
        approve.disabled = deny.disabled = true;
        try {
          const params = {p_user_id: request.user_id, p_role: request.role};
          if (!approving) params.p_requested_at = request.requested_at;
          await save(() => client.rpc(approving ? 'approve_tracker_role' : 'deny_tracker_role', params),
            views[request.role] + ' access ' + (approving ? 'approved' : 'denied') + ' for ' + request.name + '.');
        } catch {
          say('Could not ' + action.toLowerCase() + ' the request. Try again.');
        } finally {
          approve.disabled = deny.disabled = false;
        }
      };
    }
    actions.append(approve, deny);
    row.append(details, actions);
    section.append(row);
  }
  return section;
}


function renderDirectory(data, accounts, requests) {
  const panel = get('directory');
  const table = node('table');
  const header = table.createTHead().insertRow();
  const columns = accounts ? {email:'Email', full:'Full name', nickname:'Nickname',
    roles:'Roles', verified:'Email confirmed', approved:'Admin confirmed'}
    : {full:'Full name', nickname:'Nickname', supervisor:'Supervisor', driver:'Driver',
      patrol:'Foot Patrol / Firewatch', post:'Officer'};
  if (!(sortField in columns)) sortField = 'full';
  for (const [key,label] of Object.entries(columns)) {
    const th = node('th');
    const button = node('button', label + (sortField === key ? ascending ? ' ↑' : ' ↓' : ''));
    button.onclick = () => {
      ascending = sortField !== key || !ascending;
      sortField = key;
      renderDirectory(data, accounts, requests);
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
      for (const role of ['supervisor','driver','patrol','post']) {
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
          else if (role === 'supervisor' && !box.checked) change += ' This also grants Officer, Driver, and Foot Patrol / Firewatch access.';
          if (!confirm('You are ' + change + '\n\nAre you sure you want to make this change?')) return;
          changeStaff(person, 'roles', [...roles]);
        };
        row.insertCell().append(box);
      }
    }
  }
  panel.replaceChildren();
  if (!accounts) panel.append(renderRoleRequests(requests?.data ?? [], requests?.error));
  if (accounts) {
    const filter = node('label');
    const box = node('input');
    box.type = 'checkbox';
    box.checked = showUnverified;
    box.onchange = () => {
      showUnverified = box.checked;
      renderDirectory(data, accounts, requests);
    };
    filter.append(box, ' Include accounts awaiting email confirmation');
    panel.append(filter);
  }
  panel.append(body.rows.length ? table : node('p', 'No matching accounts yet.'));
}
