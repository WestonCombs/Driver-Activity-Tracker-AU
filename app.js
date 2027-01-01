import {setupBackNavigation} from './back-navigation.js';
import {periods, timeZone as siteZone} from './site-clock.js';
import {rosterStatus} from './roster-status.js';
import {shiftAlerts,isShiftTrigger} from './shift-alerts.js';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import * as config from './config.js';
import { setupMessenger } from './messenger.js';
import { setupNotifications } from './notifications.js';
import { setupUnreadBadge, setupAlertSound } from './notification-extras.js';

const {supabaseUrl, supabasePublishableKey, trackerGatewayUrl, dispatchPushPublicKey = ''} = config;
const incomingUrl=new URL(window.location.href);
let pendingAlert=incomingUrl.searchParams.get('alert');
if(pendingAlert){
  if(pendingAlert==='messages'){
    pendingAlert={category:'messages',job:incomingUrl.searchParams.get('job')};
    incomingUrl.searchParams.delete('job');
  }
  incomingUrl.searchParams.delete('alert');
  history.replaceState(history.state,'',incomingUrl);
}
async function followAlert(targetAlert){
  const category=targetAlert?.category||targetAlert;
  if(!['requests','messages','reports','assignment'].includes(category))return;
  if(!profile||!viewRole){pendingAlert=targetAlert;return;}
  pendingAlert=null;
  if(category==='messages' && /^\d+$/.test(targetAlert.job)){
    const dialog=document.querySelector('dialog[open]');
    if(dialog){
      dialog.addEventListener('close',()=>void followAlert(targetAlert),{once:true});
      return;
    }
    return messenger.openJob(targetAlert.job);
  }
  if(busy||document.querySelector('dialog[open]')||[...document.querySelectorAll('textarea,input:not([type]),input[type=text],input[type=search],input[type=email],input[type=password]')].some(i=>i.getClientRects().length&&i.value.trim()&&i.value!==i.defaultValue))return;
  if(category==='assignment')return returnToDefaultScreen(new Event('back'));
  if(category==='messages')return get('messengerLaunch').click();
  if(category==='reports')return profile.role==='supervisor'&&showView('operations','details');
  if(profile.role==='supervisor'){
    await showView('operations','glance');
    get('supervisorRequests').scrollIntoView();
    return;
  }
  if(profile.role==='admin'&&!operatorMultiUserControls)return;
  const target=[viewRole,'driver','patrol'].find(r=>['driver','patrol'].includes(r)&&profile.roles.includes(r));
  if(target){await showView(target);get('records').scrollIntoView();}
}
window.addEventListener('dispatch-alert',e=>void followAlert(e.detail));
navigator.serviceWorker?.addEventListener?.('message',e=>{if(e.data?.alert)void followAlert({category:e.data.alert,job:e.data.job});});
const accountOnly = document.documentElement.hasAttribute('data-account-only');
const views = { post: 'Officer', driver: 'Driver', patrol: 'Foot Patrol / Firewatch', supervisor: 'Supervisor', admin: 'Admin' };
const screens = { post: 'Service Requests', driver: 'Driver Activity', patrol: 'Foot Patrol / Firewatch Activity', glance: 'At a Glance',
  details: 'More Details', roster: 'Shift Roster', accounts: 'Manage Users Accounts', roles: 'Manage Account Permissions', options: 'Dashboard Configuration', audit: 'Audit Log', recent: 'Recent requests' };
const statuses = { Pending: 'pending', 'In progress': 'in-progress', Complete: 'complete' };
const activityColumns = ['ID', 'Type', 'Requested by', 'Location', 'Service / Action',
  'Assigned to', 'Status', 'Requested / Started', 'Claimed', 'Response confirmed', 'Completed', 'Duration', 'Notes'];
const newestFirst = (a, b) => new Date(b.created_at) - new Date(a.created_at) || b.id - a.id;
const get = id => document.getElementById(id);
const entry = get('entry');
const alertSound = setupAlertSound({get, currentUser: () => profile});
const unreadBadge = setupUnreadBadge(get);
const alerts = setupNotifications({get, shiftSince: () => shiftsUI.active(), currentUser: () => profile, playSound: alertSound.play});
const shiftRpc=(name,args)=>client.rpc(name,args).abortSignal(AbortSignal.timeout(8000));
const rosterAlerts=rosterStatus(get,shiftRpc,dispatchPushPublicKey,views);
const shiftsUI=shiftAlerts(get,()=>profile,alerts,shiftRpc,dispatchPushPublicKey,()=>{
  const post=officerWorkLocation();
  const patrol=viewRole==='patrol';
  return {role:viewRole,label:views[viewRole],work:screen===viewRole&&['post','driver','patrol'].includes(viewRole)&&canWork()&&!elevated(),
    post:patrol?notificationBuilding:post?.id,building:post?building.value:'',
    invalid:post?.buildings?.length&&!post.buildings.includes(building.value),
    place:patrol&&notificationBuilding?'Building '+patrolBuildingLink.dataset.buildingNumber:post?[post.label,building.value].filter(Boolean).join(' · '):'',
    choose:()=>{if(patrol)return openPatrolProfilePicker(get('selectPost'));
      if(screen!=='post')void showView('post').then(()=>location.focus());
      if(statementAction()){get('locationLabel').hidden=false;get('buildingLabel').hidden=!post?.buildings?.length;}
      (post?building:location).focus();
    }};
});
const dispatchNavigation = get('dispatchNavigation');
const operationsNavigation = get('operationsNavigation');
dispatchNavigation.onclick = event => {
  const button = event.target.closest('button[data-target]');
  if (!button) return;
  if (button.dataset.target === 'driver-help') {
    title.value = driverAction;
    title.onchange();
    notes.focus();
    entry.scrollIntoView({block: 'start'});
    return;
  }
  const heading = get(button.dataset.target).querySelector('h3');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({preventScroll: true});
    heading.scrollIntoView({block: 'start'});
  }
};
const { title, location, building, notes } = Object.fromEntries(
  ['title','location','building','notes'].map(name => [name, entry.elements.namedItem(name)])
);
const officerLocationDialog = get('officerLocationDialog');

const additionalActivityDialog = get('additionalActivityDialog');
// A local option value that cannot collide with job names stored in PostgreSQL.
const driverAction = 'Request Driver Assistance';
const assistanceBoxes = [...get('otherAssistance').querySelectorAll('input')];

function requestedRoles() {
  if (viewRole !== 'post' && !mobile(viewRole)) return [];
  if (title.value === driverAction) return ['driver'];
  if (title.value !== 'Other') return [];
  return assistanceBoxes.filter(box => box.checked).map(box => box.value);
}

let staffHasJobs = false;
let checkingActivityStart = false;
let officerLocation;
let restoreOfficerLocationOnLoad = false;
const say = (message, success = false) => {
  const notice = get('notice');
  notice.textContent = success ? '✓ ' + message : message;
  notice.classList.toggle('success', success);
};
const format = value => value ? new Date(value).toLocaleString() : '—';
const where = job => [job.location, job.building].filter(Boolean).join(' / ');
const firstClaim = job => [job.claimed_at, job.patrol_claimed_at, job.supervisor_claimed_at].filter(Boolean)
  .sort((a, b) => new Date(a) - new Date(b))[0];
const duration = job => Math.floor((new Date(job.completed_at) - new Date(firstClaim(job) || job.created_at)) / 60000) + ' min';
const time = value => value ? new Date(value).toLocaleTimeString('en-US',
  {hour: 'numeric', minute: '2-digit', second: '2-digit'}).replace(/\s/g, '') : '—';
const shifts = {morning: [6, 14], afternoon: [14, 22], overnight: [22, 30], day: [0, 24]};
const activityDateFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium'});
const shiftTimeFormat = new Intl.DateTimeFormat(undefined, {hour: 'numeric', minute: '2-digit'});
const activityPageSize = 30;
const jobColumns = '*,requester_profile,driver_profile';
const jobListColumns = jobColumns + ',unread_job_messages,driver_assistance_note,transport_job_notes';
const expandedJobs = new Set();
let activitySelection;
let pendingActivityDate;
let supervisorActivityKey;
let recentWeek;
let recentJob;
let recentErrorNotice = '';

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
  const shift = get('activityFilters').querySelector(`[name="activityShift"][value="${selection.shift}"]`);
  shift.checked = true;
  const [start, end] = shifts[selection.shift].map(hour => dateAt(selection.date, hour));
  get('activityShiftHours').textContent = selection.shift === 'day' ? 'Midnight to midnight'
    : selection.shift === 'overnight'
      ? shiftTimeFormat.format(start) + ' – ' + shiftTimeFormat.format(end) + ' next day'
      : shiftTimeFormat.formatRange(start, end);
  get('previousDate').disabled = get('nextDate').disabled = true;
  expandedJobs.clear();
  page = 0;
  previousRows = '';
  get('records').replaceChildren();
}
let client, profile, busy = false, generation = 0, previousRows = '';
const messenger = setupMessenger((name,args) => client.rpc(name,args), openCompletedJob,
  id => {
    updateUnreadBadges([{id,unread_job_messages:0}]);
    if (profile) void refreshUnreadBadge(profile);
  }, async ids=>{
    const {data,error}=await client.from('jobs').select('id,unread_job_messages').in('id',ids);
    if(error)throw error;
    return new Map(data.map(row=>[String(row.id),Number(row.unread_job_messages)||0]));
  },()=>syncBack());
const syncBack=setupBackNavigation(window,{
  away:()=>Boolean(profile&&screen&&screen!==(viewRole==='operations'?'glance':viewRole)),
  messagesOpen:()=>!get('messenger').hidden || communicationDialog.open,
  closeMessages:()=>communicationDialog.open?communicationDialog.close():messenger.close(),
  home:()=>returnToDefaultScreen(new Event('back'))
});
let viewRole, screen, catalog = [], catalogKey = '', operatorMultiUserControls = false;
let catalogState;
let auditPage = 0;
let selectedBlock;
let loadedSessionId;
let profileReturn;
const appUrl = new URL('./', window.location.href).href; // Registered root callback on the current host.
let recoveryToken = new URLSearchParams(window.location.hash.slice(1)).get('recovery_token');
let recoveryAuth;
let waitingForApproval = false;
const accountMenu = get('accountMenu');
const menuButton = accountMenu.querySelector('summary');
function setupWorkspaceKeyboard() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const workspace = document.querySelector('main');
  const header = workspace.querySelector('header');
  const compact = matchMedia('(max-width: 780px)');
  const editable = 'textarea, input:not([type]), input:is([type="text"], [type="search"], [type="email"], [type="password"], [type="tel"], [type="url"], [type="number"])';
  let frame;

  function fitWorkspace() {
    frame = undefined;
    const field = document.activeElement;
    const keyboardOpen = compact.matches && profile && workspace.contains(field) && field?.matches(editable) &&
      Math.abs(viewport.scale - 1) < .01 && window.innerHeight - viewport.height > 100;
    document.body.toggleAttribute('data-workspace-keyboard', Boolean(keyboardOpen));
    if (!keyboardOpen) {
      document.body.style.removeProperty('--workspace-visible-height');
      document.body.style.removeProperty('--workspace-viewport-top');
      return;
    }
    document.body.style.setProperty('--workspace-visible-height', viewport.height + 'px');
    document.body.style.setProperty('--workspace-viewport-top', viewport.offsetTop + 'px');
    const visibleTop = Math.max(viewport.offsetTop, header.getBoundingClientRect().bottom);
    const visibleBottom = viewport.offsetTop + viewport.height;
    const bounds = field.getBoundingClientRect();
    if (bounds.top < visibleTop || bounds.bottom > visibleBottom) {
      field.scrollIntoView({block: 'nearest', inline: 'nearest'});
    }
    const submit = field.form?.querySelector('button[type="submit"], button:not([type])');
    if (submit?.getClientRects().length) {
      const fieldTop = field.getBoundingClientRect().top;
      const submitBottom = submit.getBoundingClientRect().bottom;
      const overflow = submitBottom - visibleBottom + 8;
      if (overflow > 0 && fieldTop - overflow >= visibleTop + 8) workspace.scrollBy(0, overflow);
    }
  }

  function scheduleFit() {
    if (frame === undefined) frame = requestAnimationFrame(fitWorkspace);
  }
  viewport.addEventListener('resize', scheduleFit);
  viewport.addEventListener('scroll', scheduleFit);
  compact.addEventListener('change', scheduleFit);
  workspace.addEventListener('focusin', scheduleFit);
  workspace.addEventListener('focusout', scheduleFit);
}

setupWorkspaceKeyboard();
const optionManager = get('optionManager');
const editor = get('optionEditor');
const exportButton = get('exportExcel');
const fields = editor.elements;
const choicesFor = category => catalog.filter(option => option.category === category);
const elevated = () => profile?.role === 'supervisor' || profile?.role === 'admin';
const ownDriver = job => job.driver_session ? job.driver_session === profile.session_id : job.driver === profile.id;
const ownPatrol = job => job.patrol_session === profile.session_id;
const ownRequest = job => job.creator_session ? job.creator_session === profile.session_id : job.creator === profile.id;
const ownSupervisor = job => job.supervisor_session === profile.session_id;
const supervisorRequest = job => job.dispatch_role === 'supervisor' && job.kind === 'request';
const participates = job => [job.creator, job.driver, job.patrol, job.supervisor, job.deleted_by].includes(profile.id);
const canUseJobChat = job => elevated() || (participates(job) && !job.revoked_at);
const mobile = role => role === 'driver' || role === 'patrol';
const actionChoices = role => choicesFor('action').filter(option => [role, 'shared'].includes(option.eligibility));
const supervisorHome = () => profile?.role === 'supervisor' && viewRole === 'operations' && screen === 'glance';
const entryActions = () => supervisorHome() ? choicesFor('supervisor_action') : actionChoices(viewRole);
const statementAction = () => (viewRole === 'post' ? choicesFor('service') : entryActions())
  .some(option => option.label === title.value && option.is_statement);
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
  select.replaceChildren(new Option(select.dataset.placeholder || 'Choose…', ''), ...values.map(value => new Option(value)));
  if (values.includes(previous)) select.value = previous;
}

function syncLocation() {
  const action = entryActions().find(option => option.label === title.value);
  const transport = transportAction();
  const statement = statementAction();
  const show = !statement && (viewRole === 'post' || Boolean(action?.requires_location || transport));
  get('locationLabel').hidden = !show;
  location.required = show && !transport;
  if (!show && viewRole !== 'post') location.value = '';
  const post = choicesFor('location').find(option => option.label === location.value);
  const places = post?.buildings || [];
  options(building, places);
  get('buildingLabel').hidden = !show || places.length === 0;
  building.required = show && places.length > 0;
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
  title.dataset.placeholder = viewRole === 'post' ? 'Select a service' : 'Select an action';
  options(title, choices.map(option => option.label));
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
  const statement = staff && statementAction();
  const requesting = requestedRoles().length > 0;
  const activityInProgress = mobile(viewRole) && staffHasJobs && !statement && !requesting;
  const help = get('activityEntryHelp');
  help.hidden = !activityInProgress;
  if (activityInProgress) title.setAttribute('aria-describedby', help.id);
  else title.removeAttribute('aria-describedby');
  const other = staff && title.value === 'Other';
  get('otherAssistance').hidden = !other;
  if (!other) for (const box of assistanceBoxes) box.checked = false;
  get('dispatchDriver').disabled = !canWork() || ![...title.options].some(option => option.value === driverAction)
    || (viewRole === 'patrol' && !patrolBuildingLink.dataset.buildingNumber);
  get('reportNotice').hidden = !statement;
  notes.required = statement || (staff && title.value === driverAction);
  get('notesStatus').textContent = notes.required ? 'Required' : 'Optional';
  validateReportNotes();
  if (staff) {
    get('submitJob').textContent = requesting ? 'Send request'
      : statement ? 'Submit report' : viewRole === 'post' ? 'Send request' : 'Start activity';
    get('submitJob').disabled = !canWork() ||
      (viewRole === 'patrol' && !statement && !patrolBuildingLink.dataset.buildingNumber);
  }
}

function validateReportNotes() {
  notes.setCustomValidity(notes.required && !notes.value.trim() ? (title.value === driverAction ? 'Explain why driver assistance is needed.' : 'Enter notes for this report.') : '');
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
  if (!officerLocation) return false;
  if (officerLocation.confirmedAt >= periods(+now)[1].start) return true;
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
  stopTouchOptionSorting?.();
  const list = get('optionList');
  const search = get('optionSearch').value.trim().toLowerCase();
  list.replaceChildren();
  const choices = dashboardOptions();
  const visibleChoices = choices.filter(option => option.label.toLowerCase().includes(search));
  const visibleIds = visibleChoices.map(option => option.id);
  let draggedId;
  get('optionListTitle').textContent = optionDashboards[optionDashboard].list + ' (' + choices.length + ')';
  for (const [index, option] of visibleChoices.entries()) {
    const label = {shared:'Shared', driver:'Driver only', patrol:'Foot only'}[option.eligibility]
      || classificationLabels[option.classification];
    const badge = label ? node('span', label, 'option-badge ' + (option.eligibility || option.classification)) : null;
    const button = node('button', [option.notification_emoji,option.label].filter(Boolean).join(' '), 'option-row');
    button.type = 'button';
    button.dataset.optionId = option.id;
    button.draggable = visibleIds.length > 1;
    button.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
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
    if (badge) button.append(badge);
    button.onclick = () => openOptionEditor(option);
    list.append(button);
  }
  if (!list.children.length) list.append(node('p', 'No matching options.', 'muted'));
  if (visibleIds.length > 1) enableTouchOptionSorting(list, visibleIds);
}

let stopTouchOptionSorting;

function enableTouchOptionSorting(list, visibleIds) {
  const listeners = new AbortController();
  let drag;
  const clear = () => {
    if (!drag) return;
    clearTimeout(drag.hold);
    drag.row.classList.remove('dragging');
    if (drag.target) delete drag.target.dataset.drop;
    drag = undefined;
  };
  stopTouchOptionSorting = () => {
    clear();
    listeners.abort();
  };
  const on = (type, handler, passive = true) => {
    list.addEventListener(type, handler, {passive, signal: listeners.signal});
  };
  on('touchstart', event => {
    if (event.touches.length !== 1 || busy) return clear();
    const row = event.target.closest('.option-row');
    if (!row) return;
    const {identifier, clientX, clientY} = event.touches[0];
    drag = {row, identifier, clientX, clientY, active: false, hoverY: clientY};
    drag.hold = setTimeout(() => {
      drag.active = true;
      row.classList.add('dragging');
    }, 450);
  });
  on('contextmenu', event => {
    if (drag) event.preventDefault();
  }, false);
  on('touchmove', event => {
    if (!drag) return;
    const touch = [...event.touches].find(touch => touch.identifier === drag.identifier);
    if (!touch) return clear();
    if (!drag.active) {
      if (Math.hypot(touch.clientX - drag.clientX, touch.clientY - drag.clientY) > 10) clear();
      return;
    }
    if (!event.cancelable) return clear();
    event.preventDefault();
    const {clientX, clientY} = touch;
    if (list.scrollHeight > list.clientHeight) {
      const bounds = list.getBoundingClientRect();
      if (clientY < bounds.top + 28 && clientY < drag.hoverY) list.scrollBy(0, -24);
      if (clientY > bounds.bottom - 28 && clientY > drag.hoverY) list.scrollBy(0, 24);
    } else {
      if (clientY < 64 && clientY < drag.hoverY) window.scrollBy(0, -24);
      if (clientY > window.innerHeight - 64 && clientY > drag.hoverY) window.scrollBy(0, 24);
    }
    drag.hoverY = clientY;
    if (drag.target) delete drag.target.dataset.drop;
    const target = document.elementFromPoint(clientX, clientY)?.closest('.option-row');
    drag.target = target && target !== drag.row && list.contains(target) ? target : null;
    if (drag.target) {
      const rect = target.getBoundingClientRect();
      target.dataset.drop = clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    }
  }, false);
  on('touchend', event => {
    if (!drag || ![...event.changedTouches].some(touch => touch.identifier === drag.identifier)) return;
    const {row, target, active} = drag;
    const position = target && visibleIds.findIndex(id => String(id) === target.dataset.optionId)
      + Number(target.dataset.drop === 'after');
    const id = visibleIds.find(id => String(id) === row.dataset.optionId);
    if (active) event.preventDefault();
    clear();
    if (active && target) saveOptionOrder(visibleIds, id, position);
  }, false);
  on('touchcancel', clear);
}

async function saveOptionOrder(visibleIds, movedId, target) {
  if (busy || !elevated() || screen !== 'options' || catalogState !== 'shared') return;
  const source = visibleIds.indexOf(movedId);
  const destination = Math.min(target, visibleIds.length) - Number(source < target);
  if (source < 0 || source === destination) return;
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
      const moved = get('optionList').querySelector(`[data-option-id="${movedId}"]`);
      moved?.focus();
    }
  }
}

let radioAvailable=false;
const radioSymbols = ['None','🚗 Driver','🛡️ Patrol','⭐ Supervisor','🚨 Incident','👁️ Observation','📋 Report','📦 Delivery','🚻 Restroom','☕ Break','🤝 Assistance','📍 Location','⛽ Fuel','🚙 Travel','🔑 Access','🏢 Building','📣 Announcement','💬 Message','⚠️ Caution','🔔 Alert','🔦 Check','📝 Notes','🆘 Help','🚧 Barrier','🕒 Time','🔴 Red','🟠 Orange','🟡 Yellow','🟢 Green','🔵 Blue','🟣 Purple','Custom emoji…'];
const radioChoice=()=>get('radioSymbol').value==='custom'?get('radioCustom').value.trim():get('radioSymbol').value;
function validSymbol(value){
  return !value || (Array.from(value).length<=32 && /[\p{Extended_Pictographic}\p{Regional_Indicator}⃣]/u.test(value)
    && [...new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(value)].length===1);
}
function setupRadio(option,category){
  const box=get('radioSettings'),select=get('radioSymbol'),custom=get('radioCustom');
  box.hidden=!radioAvailable || !['action','service'].includes(category);
  if(box.hidden)return;
  const saved=option?.notification_emoji||'';
  select.replaceChildren(...radioSymbols.map((s,i)=>new Option(s,!i?'':s.startsWith('Custom')?'custom':s.split(' ')[0])));
  select.value=saved;
  if(select.selectedIndex<0)select.value='custom';
  custom.value=select.value==='custom'?saved:'';
  function preview(){
    get('radioCustomLabel').hidden=select.value!=='custom';
    const symbol=radioChoice();
    const name=fields.label.value.trim();
    const heading=option?.is_statement?'NEW REPORT':category==='action'?'JOB MESSAGE':
      /supervisor/i.test(name)?'SUPERVISOR REQUEST':'DRIVER REQUEST';
    get('radioHeading').textContent=[validSymbol(symbol)?symbol:'',heading].filter(Boolean).join(' ');
    get('radioSummary').textContent=(name||'Job type').toUpperCase()+(option?.is_statement?'':' | NORTH GATE');
  }
  select.onchange=custom.oninput=fields.label.oninput=preview;
  preview();
}

function editOption(option = null) {
  editingOption = option;
  const config = optionDashboards[optionDashboard];
  const action = config.category === 'action';
  const location = config.category === 'location';
  get('optionEditorTitle').textContent = option ? 'Edit ' + config.item : config.add;
  get('optionName').textContent = config.item + ' name';
  fields.label.value = option?.label ?? '';
  fields.label.oninput=null;
  setupRadio(option,config.category);
  fields.requiresLocation.checked = option?.requires_location ?? false;
  get('transportConfig').hidden = !option?.transport;
  for (const [key,name] of transportChoices) fields[name].checked = option?.transport_options?.[key] === true;
  fields.buildings.value = option?.buildings.join('\n') ?? '';
  fields.buildingNumber.value = option?.building_number ?? '';
  get('requiresLocationLabel').hidden = Boolean(option?.is_statement) || (!action && config.category !== 'supervisor_action');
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

const compactOptions = matchMedia('(max-width: 780px)');
let optionEditorSource;

function openOptionEditor(option = null) {
  if (busy) return;
  optionEditorSource = option?.id;
  editOption(option);
  optionManager.dataset.editorOpen = 'true';
  if (compactOptions.matches) {
    editor.scrollIntoView({block: 'start'});
    get('optionEditorTitle').focus({preventScroll: true});
  } else if (!option) {
    fields.label.focus({preventScroll: true});
  }
}

function backToOptions() {
  if (busy) return;
  delete optionManager.dataset.editorOpen;
  const row = get('optionList').querySelector(`[data-option-id="${optionEditorSource}"]`);
  const target = row || get('addOption');
  target.focus({preventScroll: true});
  target.scrollIntoView({block: 'nearest'});
}

function showOptionDashboard(dashboard) {
  optionDashboard = dashboard;
  delete optionManager.dataset.editorOpen;
  get('optionDashboardSelect').value = dashboard;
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
const patrolBuildingSearch = get('patrolBuildingSearch');
let patrolPickerVisit;
let patrolPickerTrigger;
let patrolPreviewPostId;

async function loadJobOptions() {
  const cols='id,category,label,requires_location,buildings,classification,eligibility,isBuildingPost,building_number,transport,transport_options,is_statement';
  const query=columns=>client.from('job_options').select(columns).order('sort_position',{nullsFirst:false}).order('id');
  const result=await query(cols+',notification_emoji');
  if(result.error?.message?.includes('notification_emoji')){radioAvailable=false;return query(cols);}
  if(!result.error)radioAvailable=true;
  return result;
}

const patrolBuildings = locations => locations.filter(post => post.category === 'location' &&
  post.isBuildingPost && post.building_number != null);

async function saveSelectedProfile(role, postId = null) {
  if (busy) return 'Another change is being saved. Try again.';
  busy = true;
  if (postId != null) notificationScope++;
  try {
    const {error} = await client.rpc('save_dispatch_profile', {p_role: role, p_post_id: postId});
    return error?.message;
  } catch {
    return 'Could not save your profile selection. Try again.';
  } finally {
    if (postId != null) notificationScope++;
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
  if (!open) patrolPickerTrigger = undefined;
  patrolProfilePicker.hidden = !open;
  for (const trigger of document.querySelectorAll('[aria-controls="patrolProfilePicker"]')) {
    trigger.setAttribute('aria-expanded', String(open));
  }
}

function closePatrolPickerAndRestoreFocus() {
  const profiles = get('profiles');
  const trigger = patrolPickerTrigger?.isConnected && !profiles.contains(patrolPickerTrigger)
    ? patrolPickerTrigger
    : profiles.open ? profiles.querySelector('[data-role="patrol"]') : profiles.querySelector('summary');
  setPatrolPickerOpen(false);
  trigger?.focus();
}

function filterPatrolBuildings() {
  const search = patrolBuildingSearch.value.trim().toLocaleLowerCase();
  let matches = 0;
  for (const button of patrolProfileBuildings.children) {
    button.hidden = !button.dataset.search.includes(search);
    if (!button.hidden) matches++;
  }
  get('patrolBuildingSearchEmpty').hidden = matches > 0 || !search;
}

async function openPatrolProfilePicker(trigger) {
  if (!profile?.roles.includes('patrol') || !patrolProfilePicker.hidden) return;
  setPatrolPickerOpen(true);
  patrolPickerTrigger = trigger;
  const visit = patrolPickerVisit;
  patrolProfileBuildings.replaceChildren();
  patrolBuildingSearch.value = '';
  get('patrolBuildingSearchLabel').hidden = true;
  get('patrolBuildingSearchEmpty').hidden = true;
  patrolProfileStatus.textContent = 'Loading buildings…';
  const close = get('closePatrolProfilePicker');
  close.focus();
  try {
    const available = await loadJobOptions();
    if (patrolPickerVisit !== visit) return;
    if (available.error) throw new Error('Patrol options unavailable');
    const posts = patrolBuildings(available.data);
    patrolProfileStatus.textContent = posts.length ? '' : 'No building posts are available.';
    for (const post of posts) {
      const button = node('button');
      button.type = 'button';
      button.dataset.search = (post.building_number + ' ' + post.label).toLocaleLowerCase();
      button.append(node('span', String(post.building_number), 'patrol-building-number'), node('span', post.label));
      if (viewRole === 'patrol' && patrolBuildingLink.dataset.buildingNumber === String(post.building_number)) {
        button.setAttribute('aria-current', 'true');
        button.append(node('span', 'Current', 'patrol-building-current'));
      }
      button.onclick = () => selectPatrolBuilding(post.id, visit, button);
      patrolProfileBuildings.append(button);
    }
    get('patrolBuildingSearchLabel').hidden = posts.length < 5;
    if (!matchMedia('(max-width: 600px)').matches && document.activeElement === close) {
      const current = patrolProfileBuildings.querySelector('[aria-current="true"]');
      (current || patrolProfileBuildings.querySelector('button'))?.focus();
    }
  } catch {
    if (patrolPickerVisit === visit) patrolProfileStatus.textContent = 'Could not load patrol buildings. Close the picker and try again.';
  }
}

async function selectPatrolBuilding(postId, visit, button) {
  if (busy || patrolPickerVisit !== visit) return;
  const session = loadedSessionId;
  patrolProfileBuildings.inert = true;
  patrolProfileStatus.textContent = 'Saving building…';
  const error = await saveSelectedProfile('patrol', postId);
  patrolProfileBuildings.inert = false;
  if (!profile?.roles.includes('patrol') || loadedSessionId !== session) return;
  if (error) {
    if (patrolPickerVisit === visit) {
      patrolProfileStatus.textContent = error;
      button.focus();
    } else {
      say(error);
    }
    return;
  }
  profile.selected_profile = 'patrol';
  patrolPreviewPostId = postId;
  closeMenus();
  if (viewRole === 'patrol') await refresh();
  else await showView('patrol');
  if (loadedSessionId === session) {get('screen').focus();void shiftsUI.updateAssignment();}
}

function queueHeading() {
  const heading = node('h3', viewRole === 'post' ? 'Your requests' : 'Request queue');
  heading.tabIndex = -1;
  return heading;
}

const queueCardSnapshots = new WeakMap();

function reconcileQueue(panel, jobs, render, context, headingText, emptyKey) {
  const existing = new Map([...panel.children].filter(card => card.dataset.jobId)
    .map(card => [card.dataset.jobId, card]));
  const heading = headingText ? panel.querySelector(':scope > h3') || node('h3', headingText) : null;
  if (heading) heading.tabIndex = -1;
  const desired = heading ? [heading] : [];
  for (const job of jobs) {
    const snapshot = JSON.stringify([context, job], omitUnreadCounts);
    const card = existing.get(String(job.id));
    if (card && queueCardSnapshots.get(card) === snapshot) desired.push(card);
    else {
      const next = render(job);
      next.dataset.jobId = job.id;
      next.tabIndex = -1;
      queueCardSnapshots.set(next, snapshot);
      desired.push(next);
    }
  }
  if (emptyKey) {
    const existingEmpty = panel.querySelector(':scope > .empty-state');
    const empty = existingEmpty?.dataset.emptyKey === emptyKey ? existingEmpty
      : emptyKey === 'supervisor' ? node('p', 'No open supervisor requests.', 'muted empty-state')
        : queueEmpty(emptyKey === 'building');
    empty.dataset.emptyKey = emptyKey;
    desired.push(empty);
  }
  const keep = new Set(desired);
  for (const child of [...panel.children]) if (!keep.has(child)) child.remove();
  let cursor = panel.firstElementChild;
  for (const child of desired) {
    if (child === cursor) cursor = cursor.nextElementSibling;
    else if (child.parentElement === panel && panel.moveBefore) panel.moveBefore(child, cursor);
    else panel.insertBefore(child, cursor);
  }
}

function restoreQueueFocus(panels, focused) {
  const card = focused?.closest('[data-job-id]');
  const action = focused?.dataset.queueAction;
  const helpWasOpen = Boolean(card?.querySelector('.officer-request-help[open]'));
  const sameJob = card && panels.flatMap(panel => [...panel.children])
    .find(candidate => candidate.dataset.jobId === card.dataset.jobId);
  if (helpWasOpen && sameJob?.querySelector('.officer-request-help')) {
    sameJob.querySelector('.officer-request-help').open = true;
  }
  const sameAction = action && sameJob && [...sameJob.querySelectorAll('[data-queue-action]:not(:disabled)')]
    .find(button => button.dataset.queueAction === action);
  const fallback = panels.map(panel => panel.querySelector(':scope > h3')).find(Boolean)
    || get('workspace').querySelector('#supervisorRequests:not([hidden]) > h3') || get('screen');
  const target = focused.isConnected && !focused.matches(':disabled') && !focused.closest('[hidden]')
    ? focused : sameAction || sameJob || fallback;
  if (target === fallback) target.tabIndex = -1;
  target.focus({preventScroll: true});
}

function preserveQueueFocus(panels, update) {
  const focused = document.activeElement;
  const wasInQueue = panels.some(panel => panel.contains(focused));
  update();
  if (wasInQueue && focused !== document.activeElement) restoreQueueFocus(panels, focused);
}

function queueDialogReturn(opener) {
  const panels = [get('records'), get('active'), get('otherJobs'),
    get('supervisorRequests').querySelector('.supervisor-request-cards')].filter(Boolean);
  if (!panels.some(panel => panel.contains(opener))) return () => {};
  return returnLostFocus(() => restoreQueueFocus(panels, opener));
}

function returnLostFocus(restore) {
  const person = profile;
  const currentScreen = screen;
  return () => requestAnimationFrame(() => {
    if (profile === person && screen === currentScreen && (document.activeElement === document.body ||
      document.activeElement?.closest('dialog:not([open])'))) restore();
  });
}

function focusActionTarget(...targets) {
  const target = targets.find(element => element?.isConnected && !element.matches(':disabled') &&
    !element.closest('[inert]') && element.getClientRects().length);
  if (!target) return;
  if (target.tabIndex < 0) target.tabIndex = -1;
  target.focus();
}

function actionDialogReturn(opener, getTargets) {
  return returnLostFocus(() => focusActionTarget(opener, ...getTargets()));
}

function showQueueNotice(state) {
  const records = get('records');
  const existing = records.querySelector('.queue-notice');
  if (existing?.dataset.state === state) return;
  existing?.remove();
  const notice = node('div', '', 'queue-notice');
  notice.dataset.state = state;
  const message = node('p', {
    loading: 'Loading requests…',
    error: 'Could not load requests.',
    stale: 'Could not refresh requests. Showing the last loaded queue.'
  }[state]);
  message.setAttribute('role', 'status');
  notice.append(message);
  const heading = records.querySelector('h3');
  if (state !== 'loading') {
    const retry = node('button', 'Retry', 'secondary');
    retry.type = 'button';
    retry.onclick = async () => {
      retry.disabled = true;
      heading.focus({preventScroll: true});
      try {
        await refresh();
      } finally {
        retry.disabled = false;
      }
    };
    notice.append(retry);
  }
  heading.after(notice);
}

function queueEmpty(needsBuilding) {
  if (!needsBuilding) return node('p', viewRole === 'post' ? 'You have no open requests.' : 'No requests are waiting.', 'empty-state');
  const card = node('div', '', 'empty-state queue-empty-building');
  const choose = node('button', 'Choose building', 'secondary');
  choose.type = 'button';
  choose.setAttribute('aria-controls', 'patrolProfilePicker');
  choose.setAttribute('aria-expanded', 'false');
  choose.onclick = () => openPatrolProfilePicker(choose);
  card.append(node('p', 'Choose a patrol building to see its requests.'), choose);
  return card;
}

function markAccountMenuScreen(currentScreen) {
  for (const [screenName, id] of [['recent', 'recentMenu'], ['roster', 'openShiftRoster'], ['profile', 'manageProfile']]) {
    const button = get(id);
    if (screenName === currentScreen) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

async function showView(role, nextScreen = role === 'operations' ? 'glance' : role, selection = currentSelection(), job) {
  if (additionalActivityDialog.open) additionalActivityDialog.close('no');
  clearRecentHistoryError();
  closeProfileSettings();
  patrolBuildingLink.hidden = role !== 'patrol';
  const keepEntry = role === viewRole && (nextScreen === 'recent' || screen === 'recent');
  if (screen !== nextScreen || viewRole !== role) {
    get('workspace').closest('main').scrollTop = 0;
    window.scrollTo(0, 0);
  }
  viewRole = role;
  screen = nextScreen;
  syncBack();
  shiftsUI.render();
  markAccountMenuScreen(screen);
  ++generation;
  previousRows = '';
  page = 0;
  recentJob = job;
  recentWeek = job ? weekStart(new Date(job.completedAt)) : undefined;
  const preview = elevated() && role !== 'operations';
  const operator = role === 'operations';
  operationsNavigation.hidden = !operator || !elevated();
  for (const button of operationsNavigation.querySelectorAll('button')) {
    button.hidden = button.hasAttribute('data-admin') && activeProfile !== 'admin';
    if (button.dataset.page === screen) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  get('workspace').hidden = false;
  get('workspace').dataset.screen = screen;
  dispatchNavigation.hidden = screen !== role || !['post', 'driver', 'patrol'].includes(role);
  dispatchNavigation.querySelector('[data-target="active"]').hidden = true;
  dispatchNavigation.querySelector('[data-target="records"]').textContent = role === 'post' ? 'My requests' : 'Request queue';
  const entryShortcut = dispatchNavigation.querySelector('[data-target="entry"]');
  entryShortcut.textContent = role === 'post' ? 'New request' : 'Start activity';
  entryShortcut.disabled = true;
  get('dispatchDriver').disabled = true;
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
  get('supervisorRequests').hidden = !supervisorHome();
  get('supervisorRequests').querySelector('.supervisor-request-cards')?.remove();
  get('supervisorRequestStatus').textContent = '';
  get('otherJobs').hidden = true;
  get('otherJobs').replaceChildren();
  get('records').replaceChildren();
  if (!operator && screen === role) {
    get('records').append(queueHeading());
    showQueueNotice('loading');
  }
  optionManager.hidden = screen !== 'options';
  get('moreDetails').hidden = screen !== 'glance';
  get('openShiftRoster').hidden = !elevated();
  get('shiftRoster').hidden = screen !== 'roster';
  if (screen === 'roster') delete get('rosterShift').dataset.start;
  get('activityFilters').hidden = screen !== 'glance' && screen !== 'details';
  if (!get('activityFilters').hidden) {
    get('activityDate').max = dateKey(new Date());
    selectActivity(selection);
  }
  exportButton.hidden = screen !== 'details';
  (mobile(role) ? get('records') : get('entryPosition')).after(entry);
  entry.hidden = screen !== 'post';
  staffHasJobs = false;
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

async function confirmAdditionalActivity(role, person, activity) {
  // Check the latest assignments, not just the last dashboard refresh.
  const query = client.from('jobs').select('id,title,location,building,claimed_at,patrol_claimed_at')
    .eq('status', 'In progress').order('created_at').order('id');
  if (role === 'patrol') {
    query.eq('patrol_session', person.session_id).is('patrol_finished_at', null);
  } else {
    query.or('driver_session.eq.' + person.session_id + ',and(driver_session.is.null,driver.eq.' + person.id + ')')
      .is('driver_finished_at', null);
  }
  const {data: jobs, error} = await query;
  if (profile !== person || viewRole !== role || screen !== role || title.value !== activity) return false;
  if (error) {
    say('Could not check your current jobs. Try starting the activity again.');
    return false;
  }
  if (!jobs.length) return true;
  get('additionalActivityName').textContent = activity;
  get('additionalActivityJobs').replaceChildren(...jobs.map(job => {
    const item = node('li');
    item.append(node('strong', job.title));
    const started = role === 'patrol' ? job.patrol_claimed_at : job.claimed_at;
    const details = [where(job), started ? 'Started ' + time(started) : ''].filter(Boolean).join(' · ');
    if (details) item.append(node('div', details, 'muted'));
    return item;
  }));
  additionalActivityDialog.returnValue = '';
  return new Promise(resolve => {
    additionalActivityDialog.addEventListener('close', () => resolve(additionalActivityDialog.returnValue === 'yes'), {once: true});
    additionalActivityDialog.showModal();
  });
}

const rosterDateTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
});

function rosterMembers(staff, showPost) {
  const list = node('ul');
  for (const person of staff) {
    const row = node('li');
    const identity = node('div', '', 'roster-identity');
    identity.append(node('strong', person.name));
    rosterAlerts.append(identity,person);
    if (person.overtime) identity.append(node('span', 'Possible overtime', 'roster-overtime'));
    row.append(identity);
    if (showPost && person.post) row.append(node('span', person.post, 'roster-post'));
    list.append(row);
  }
  return list;
}

async function refreshShiftRoster(current) {
  const [prior,p]=periods();
  const start=new Date(p.start),end=new Date(p.end);
  const status = get('rosterStatus');
  const groups = get('rosterGroups');
  const shortcuts = get('rosterShortcuts');
  const shiftLabel = get('rosterShift');
  const startKey = start.toISOString();
  if (shiftLabel.dataset.start !== startKey) {
    rosterAlerts.update([]);
    shiftLabel.dataset.start = startKey;
    get('rosterShiftName').textContent=p.label;
    shiftLabel.textContent=new Intl.DateTimeFormat('en-US',{timeZone:siteZone,month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'}).formatRange(start,end)+' ET';
    groups.replaceChildren();
    groups.setAttribute('aria-busy', 'true');
    shortcuts.hidden = true;
    status.textContent = 'Loading shift roster…';
  }
  const {data, error} = await client.rpc('current_shift_roster', {
    p_start: start.toISOString(), p_previous: new Date(prior.start).toISOString(),
    p_end: end.toISOString()
  });
  if (generation !== current || screen !== 'roster') return;
  groups.removeAttribute('aria-busy');
  if (error) {
    status.textContent = groups.childElementCount
      ? 'Could not refresh. Showing the last loaded roster.'
      : 'Could not load the shift roster. Retrying…';
    return;
  }
  const rosterNotice=data.some(p=>!p.staff_id)?'Alert status unavailable. Showing roster names.':'';
  if(status.textContent!==rosterNotice)status.textContent=rosterNotice;
  rosterAlerts.update(data);
  const snapshot = JSON.stringify([startKey, data]);
  if (snapshot === previousRows && groups.childElementCount) return;
  previousRows = snapshot;
  const focusedId = get('shiftRoster').contains(document.activeElement) && document.activeElement.id;
  groups.replaceChildren();
  shortcuts.replaceChildren();
  for (const [role, label, shortLabel] of [
    ['driver', 'Drivers', 'Drivers'], ['patrol', 'Foot Patrol / Firewatch', 'Patrol'], ['post', 'Officers by post', 'Officers']
  ]) {
    const section = node('section', '', 'roster-group');
    const heading = node('h2', label);
    heading.id = 'roster-heading-' + role;
    heading.tabIndex = -1;
    section.setAttribute('aria-labelledby', heading.id);
    section.append(heading);
    const staff = data.filter(person => person.role === role);
    const shortcut = node('button', '', 'secondary');
    shortcut.type = 'button';
    shortcut.id = 'roster-jump-' + role;
    shortcut.append(node('strong', String(staff.length)), node('span', shortLabel));
    shortcut.onclick = () => {
      heading.scrollIntoView({block: 'start'});
      heading.focus({preventScroll: true});
    };
    shortcuts.append(shortcut);
    if (!staff.length) {
      section.append(node('p', 'Nobody listed for this shift.', 'muted'));
    } else if (role === 'post') {
      const byPost = new Map();
      for (const person of staff) {
        const post = person.post || 'No post listed';
        if (!byPost.has(post)) byPost.set(post, []);
        byPost.get(post).push(person);
      }
      for (const [post, people] of byPost) {
        const assignment = node('div', '', 'roster-assignment');
        assignment.append(node('h3', post), rosterMembers(people, false));
        section.append(assignment);
      }
    } else {
      section.append(rosterMembers(staff, true));
    }
    groups.append(section);
  }
  shortcuts.hidden = false;
  if (focusedId) get(focusedId)?.focus({preventScroll: true});
}

const deletionLabel = job => 'Deleted by ' + (views[job.deleted_by_role] || 'Supervisor');
const deletionDetail = job => deletionLabel(job) + ' (' + job.deleted_by_name + ')';
const finishLabel = job => job.deleted_at ? deletionDetail(job)
  : job.revoked_at ? 'Revoked' : job.is_statement ? 'Reported' : 'Finished';

function badge(job, label = job.status) {
  if (job.deleted_at) return node('span', deletionDetail(job), 'tag revoked');
  if (job.revoked_at) return node('span', 'Revoked', 'tag revoked');
  return node('span', job.is_statement ? 'Reported' : label, 'tag ' + statuses[job.status]);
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
  if (supervisorRequest(job)) return [job.supervisor_name || 'Unassigned',
    ...(job.patrol_requested_at ? [job.patrol_name || 'Unassigned'] : []),
    ...(job.assistance_requested_at ? [jobPerson(job, true)] : [])].join(' / ');
  if (job.dispatch_role === 'supervisor') return jobPerson(job);
  if (job.dispatch_role !== 'patrol') return jobPerson(job, true);
  const names = node('span');
  names.append(job.patrol_name || 'Unassigned');
  if (job.assistance_requested_at) names.append(' / ', jobPerson(job, true));
  return names;
}

function selfJobName(name) {
  const label = node('span', '', 'job-self-name');
  const bold = node('strong');
  bold.append(name);
  label.append(bold, ' (You)');
  return label;
}

function jobContext(job, claimedByViewer = profile && ownDriver(job)) {
  const line = node('p', '', 'muted');
  const destination = where(job);
  const requestedByViewer = job.kind === 'request' && profile && ownRequest(job);
  if (requestedByViewer && job.location) {
    line.append(selfJobName(job.location), job.building ? ' / ' + job.building + ' · ' : ' · ');
  } else if (destination) {
    line.append(destination + ' · ');
  }
  const person = jobPerson(job);
  const highlightPerson = job.driver ? claimedByViewer : requestedByViewer && !job.location;
  line.append(highlightPerson ? selfJobName(person) : person);
  return line;
}

function glanceTime(timestamp, today) {
  return dateKey(new Date(timestamp)) === today ? time(timestamp) : format(timestamp);
}

function timeButton(label, timestamp, today) {
  return informationButton(today ? glanceTime(timestamp, today) : time(timestamp), label, format(timestamp));
}

const jobStartLabel = job => job.is_statement ? 'Submitted' : job.kind === 'request' ? 'Requested' : 'Started';

function responseSlots(job) {
  if (job.kind !== 'request') return [];
  return [
    {role: 'driver', label: views.driver, assignee: job.driver, claimedAt: job.claimed_at,
      finishedAt: job.driver_finished_at, confirmedAt: job.driver_response_confirmed_at},
    {role: 'patrol', label: views.patrol, assignee: job.patrol, claimedAt: job.patrol_claimed_at,
      finishedAt: job.patrol_finished_at, confirmedAt: job.patrol_response_confirmed_at}
  ];
}

function responseConfirmationEntries(job) {
  return responseSlots(job).filter(slot => slot.confirmedAt)
    .map(slot => [slot.label + ' response confirmed', slot.confirmedAt]);
}

function jobTimes(job, showFinished = true) {
  const today = screen === 'glance' ? dateKey(new Date()) : undefined;
  const line = node('p', '', 'muted job-times');
  const entries = [[jobStartLabel(job), job.created_at]];
  if (job.claimed_at && (job.kind === 'request' || Date.parse(job.claimed_at) !== Date.parse(job.created_at))) {
    entries.push(['Claimed', job.claimed_at]);
  }
  if (job.supervisor_requested_at) entries.push(['Supervisor requested', job.supervisor_requested_at]);
  if (viewRole === 'post' || elevated()) entries.push(...responseConfirmationEntries(job));
  if (showFinished && job.completed_at && !job.is_statement) entries.push([finishLabel(job), job.completed_at]);
  for (const [label, timestamp] of entries) {
    const entry = node('span', label + ' ');
    entry.append(timeButton(label, timestamp, today));
    line.append(entry);
  }
  return line;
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
let actionDialogPending = false;
dialog.addEventListener('close', () => { actionDialogPending = false; });
get('dialogCancel').onclick = () => dialog.close('cancel');
commentBody.addEventListener('input', () => {
  commentVisibilityLabel.hidden = !commentBody.value.trim();
});

function setupDialog(title, action, context = '') {
  // A native close event is queued after the dialog is no longer open.
  if (actionDialogPending || dialog.open) return false;
  dialogForm.reset();
  dialog.oncancel = null;
  get('dialogTitle').textContent = title;
  const description = get('dialogContext');
  description.textContent = context;
  description.hidden = !context;
  if (context) dialog.setAttribute('aria-describedby', description.id);
  else dialog.removeAttribute('aria-describedby');
  get('dialogCancel').textContent = action ? 'Cancel' : 'Close';
  get('dialogCancel').disabled = false;
  get('dialogSubmit').textContent = action;
  get('dialogSubmit').hidden = !action;
  get('dialogSubmit').disabled = false;
  get('commentFields').hidden = true;
  commentBody.required = false;
  commentVisibilityLabel.hidden = true;
  get('dialogError').textContent = '';
  dialog.returnValue = '';
  dialog.showModal();
  actionDialogPending = true;
  return true;
}

function confirmAction(title, action, context = '', returnFocus = queueDialogReturn(document.activeElement)) {
  if (!setupDialog(title, action, context)) return Promise.resolve(false);
  return new Promise(resolve => {
    dialog.onclose = () => {
      returnFocus();
      resolve(dialog.returnValue === 'accept');
    };
    dialogForm.onsubmit = event => {
      event.preventDefault();
      dialog.close('accept');
    };
  });
}

function finishJobDialog(job) {
  const role = supervisorRequest(job) && supervisorHome() ? 'supervisor' : viewRole;
  const supervisorJob = job.dispatch_role === 'supervisor' && job.kind === 'activity';
  const returnFocus = queueDialogReturn(document.activeElement);
  if (!setupDialog('Finish job', 'Finish job', job.title)) return;
  const token = Symbol();
  dialog.token = token;
  dialog.onclose = () => {
    dialog.token = null;
    returnFocus();
  };
  get('commentFields').hidden = false;
  const submit = get('dialogSubmit');
  const cancel = get('dialogCancel');
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  dialogForm.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const body = commentBody.value.trim();
    submit.disabled = cancel.disabled = true;
    submit.textContent = 'Finishing…';
    get('dialogError').textContent = '';
    try {
      const args = {
        p_id: job.id,
        p_body: body, p_private: get('commentVisibility').value === 'private'
      };
      const {error} = await (supervisorJob ? client.rpc('finish_supervisor_activity', args)
        : client.rpc('update_dispatch_slot', {...args, p_role: role, p_operation: 'finish'}));
      if (dialog.token !== token) return;
      if (error) { get('dialogError').textContent = error.message; return; }
      dialog.close();
      say('Work marked finished.', true);
      await refresh();
    } catch {
      if (dialog.token === token) get('dialogError').textContent = 'Could not finish the job. Try again.';
    } finally {
      if (dialog.token === token) {
        submit.disabled = cancel.disabled = false;
        submit.textContent = 'Finish job';
      }
    }
  };
}

const communicationDialog = get('communicationDialog');
const messageList = get('messageList');
const communicationHistory = get('communicationHistory');
const sendJobMessage = get('sendJobMessage');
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
  return communicationHistory.scrollHeight - communicationHistory.scrollTop - communicationHistory.clientHeight < 12;
}

async function markMessagesRead(current) {
  if (!current || current !== conversation || !communicationDialog.open || document.hidden ||
    !current.canMessage || !current.latest || current.reading ||
    current.readThrough === current.latest || !atEndOfConversation()) return;
  const through = current.latest;
  current.reading = true;
  try {
    const {error} = await client.rpc('read_job_messages', {p_id: current.job.id, p_through: through});
    if (!error && conversation === current && communicationDialog.open) {
      current.readThrough = through;
      if (through === current.latest) updateUnreadBadges([{id: current.job.id, unread_job_messages: 0}]);
      if (profile) void refreshUnreadBadge(profile);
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
      if (current.latest === undefined) messageList.replaceChildren();
      messageError.textContent = error.message;
      return;
    }
    if (current.loadError && messageError.textContent === current.loadError) messageError.textContent = '';
    current.loadError = null;
    const lastMessage = data.at(-1)?.message_id ?? null;
    if (lastMessage !== current.latest) {
      const follow = atEndOfConversation();
      if (current.latest == null || !data.some(message => message.message_id === current.latest)) messageList.replaceChildren();
      if (!data.length) messageList.append(node('p', 'No messages yet.', 'muted'));
      const latest = current.latest;
      const newMessages = latest == null ? data : data.slice(data.findIndex(message => message.message_id === latest) + 1);
      for (const message of newMessages) {
        const row = node('article', '', 'message ' + (message.mine ? 'message-own' : 'message-peer'));
        const meta = node('div', '', 'message-meta');
        meta.append(displayName(message.author_profile, message.author), node('small', format(message.created_at)));
        if (message.private) meta.append(node('span', 'Private', 'message-private'));
        row.append(meta, node('p', message.body, 'message-bubble'));
        messageList.append(row);
      }
      current.latest = lastMessage;
      if (follow || latest == null) {
        communicationHistory.scrollTop = communicationHistory.scrollHeight;
      }
    }
    await markMessagesRead(current);
  } finally { current.loading = false; }
}

get('closeCommunication').onclick = () => communicationDialog.close();
communicationDialog.onclose = () => {
  if (communicationDialog.open) return;
  syncBack();
  conversation?.returnFocus();
  conversation = null;
  messageForm.reset();
  messageList.replaceChildren();
};
communicationHistory.addEventListener('scroll', () => markMessagesRead(conversation));
function fitCommunicationViewport() {
  const viewport = window.visualViewport;
  if (!communicationDialog.open || !viewport) return;
  const follow = atEndOfConversation();
  communicationDialog.style.setProperty('--conversation-visible-height', viewport.height + 'px');
  communicationDialog.style.setProperty('--conversation-offset-top', viewport.offsetTop + 'px');
  if (follow) communicationHistory.scrollTop = communicationHistory.scrollHeight;
}
window.visualViewport?.addEventListener('resize', fitCommunicationViewport);
window.visualViewport?.addEventListener('scroll', fitCommunicationViewport);
messageForm.onsubmit = async event => {
  event.preventDefault();
  const current = conversation;
  const input = messageForm.elements.message;
  const draft = input.value;
  const body = draft.trim();
  if (!current?.canMessage || !body || current.sending) return;
  current.sending = true;
  sendJobMessage.disabled = true;
  sendJobMessage.textContent = 'Sending…';
  messageError.textContent = '';
  try {
    const args = {p_id: current.job.id, p_body: body, p_private: messageForm.elements.visibility.value === 'private'};
    let {error} = await client.rpc('send_dispatch_message', args);
    if (error?.code === 'PGRST202' || error?.message === 'Unknown tracker endpoint.') {
      ({error} = await client.rpc('comment_on_job', args));
    }
    if (conversation !== current || !communicationDialog.open) return;
    if (error) return (messageError.textContent = error.message);
    if (input.value === draft) input.value = '';
    communicationHistory.scrollTop = communicationHistory.scrollHeight;
    await refreshConversation(current);
    if (conversation === current && communicationDialog.open) input.focus();
  } catch {
    if (conversation === current && communicationDialog.open) messageError.textContent = 'Could not send the message. Try again.';
  } finally {
    current.sending = false;
    if (conversation === current) {
      sendJobMessage.disabled = false;
      sendJobMessage.textContent = 'Send';
    }
  }
};

function communicateButton(job) {
  const button = node('button', 'Communicate', 'secondary communicate-button');
  button.type = 'button';
  button.dataset.communicationJob = job.id;
  button.dataset.queueAction = 'communicate';
  const unread = node('span', '', 'unread-messages');
  unread.setAttribute('aria-hidden', 'true');
  button.append(unread);
  setUnreadBadge(button, Number(job.unread_job_messages || 0));
  button.onclick = () => {
    conversation = {job, canMessage: canUseJobChat(job), returnFocus: queueDialogReturn(button)};
    get('communicationTitle').textContent = job.title;
    messageForm.hidden = !conversation.canMessage;
    messageForm.reset();
    sendJobMessage.disabled = false;
    sendJobMessage.textContent = 'Send';
    messageError.textContent = '';
    messageList.replaceChildren(node('p', 'Loading messages…', 'muted'));
    const notes = get('transportConversationNotes');
    notes.replaceChildren();
    notes.hidden = !job.transport_job_notes?.length;
    if (!notes.hidden) {
      notes.append(node('h3', 'Transport notes'),
        ...job.transport_job_notes.map(note => node('p', note.body, 'job-notes')));
    }
    communicationDialog.showModal();
    syncBack();
    communicationHistory.scrollTop = 0;
    fitCommunicationViewport();
    refreshConversation();
  };
  return button;
}

function requestAssistance(job) {
  const person = profile;
  const dialog = get('assistanceDialog');
  const form = get('assistanceForm');
  const message = get('assistanceMessage');
  const error = get('assistanceError');
  const send = get('sendAssistance');
  const cancel = get('cancelAssistance');
  form.reset();
  get('assistanceJob').textContent = job.title;
  error.textContent = '';
  dialog.oncancel = event => { if (send.disabled) event.preventDefault(); };
  cancel.onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled) return;
    const body = message.value.trim() || null;
    send.disabled = cancel.disabled = true;
    send.textContent = 'Sending…';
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
      if (profile === person && isShiftTrigger('request_driver_assistance')) shiftsUI.requestOrClaim();
    } catch {
      error.textContent = 'Could not request assistance. Try again.';
    } finally {
      send.disabled = cancel.disabled = false;
      send.textContent = 'Send request';
    }
  };
  dialog.showModal();
}

function dispatchResponder(label, name, claimedAt, finishedAt, claimedByViewer) {
  const row = node('li', '', 'dispatch-responder');
  const identity = node('div', '', 'dispatch-responder-identity');
  identity.append(node('strong', label));
  if (name) identity.append(claimedByViewer ? selfJobName(name) : node('span', name, 'muted'));
  const claimed = Boolean(claimedAt || name);
  const state = finishedAt ? 'Finished' : claimed ? 'Claimed' : 'Waiting';
  const tone = finishedAt ? 'complete' : claimed ? 'in-progress' : 'pending';
  row.append(identity, node('span', state, 'tag ' + tone));
  const timestamp = finishedAt || claimedAt;
  if (timestamp) {
    const when = node('time', format(timestamp), 'dispatch-responder-time muted');
    when.dateTime = timestamp;
    row.append(when);
  }
  return row;
}

function dispatchDetails(card, job) {
  const supervisor = supervisorRequest(job);
  if (job.dispatch_role !== 'patrol' && !supervisor) return;
  const response = node('section', '', 'dispatch-response');
  response.setAttribute('aria-label', 'Responders');
  const list = node('ul', '', 'dispatch-responders');
  if (supervisor) {
    list.append(dispatchResponder(views.supervisor, job.supervisor_name, job.supervisor_claimed_at,
      job.supervisor_finished_at, profile && ownSupervisor(job)));
  }
  if (!supervisor || job.patrol_requested_at) {
    list.append(dispatchResponder(views.patrol, job.patrol_name, job.patrol_claimed_at, job.patrol_finished_at,
      profile && job.patrol && ownPatrol(job)));
  }
  response.append(list);
  if (job.assistance_requested_at) {
    list.append(dispatchResponder('Driver assistance', job.driver_name, job.claimed_at, job.driver_finished_at,
      profile && job.driver && ownDriver(job)));
    if (viewRole === 'driver' && !job.driver && job.driver_assistance_note) {
      const note = job.driver_assistance_note;
      const message = node('div', '', 'dispatch-assistance-note');
      message.append(node('strong', 'Driver assistance note'),
        node('small', note.author + ' · ' + format(note.created_at), 'muted'),
        node('p', note.body, 'job-notes'));
      response.append(message);
    }
  } else if (!supervisor && job.kind === 'request' && job.status !== 'Complete' && canWork() &&
    ((viewRole === 'post' && ownRequest(job)) || (viewRole === 'patrol' && ownPatrol(job)))) {
    const button = node('button', 'Request Driver Assistance', 'secondary');
    button.type = 'button';
    button.onclick = () => requestAssistance(job);
    response.append(button);
  }
  if (supervisor && supervisorHome() && ownSupervisor(job) && !job.supervisor_finished_at && job.status !== 'Complete') {
    const actions = node('div', '', 'driver-item-actions');
    for (const [role, label, available] of [
      ['driver', 'Request Driver', !job.assistance_requested_at],
      ['patrol', 'Request Foot Patrol', job.supervisor_building_request && !job.patrol_requested_at]
    ]) {
      if (!available) continue;
      const button = node('button', label, 'secondary driver-item-action');
      button.type = 'button';
      button.onclick = () => mutate('request_supervisor_support', {p_id: job.id, p_role: role},
        role === 'patrol' ? 'Foot Patrol requested.' : 'Driver requested.');
      actions.append(button);
    }
    if (actions.childElementCount) response.append(actions);
  }
  card.append(response);
}

function canManageOwnRequest(job) {
  return viewRole === 'post' && screen === 'post' && canWork() && job.kind === 'request' &&
    job.status !== 'Complete' && ownRequest(job) &&
    (!elevated() || (job.creator === profile.id && Boolean(job.creator_session)));
}

function officerRequestActions(job) {
  const menu = node('details', '', 'officer-request-help');
  const trigger = node('summary');
  trigger.dataset.queueAction = 'officer-help';
  trigger.setAttribute('aria-label', 'Help with ' + job.title);
  const icon = node('span', '?', 'officer-help-icon');
  icon.setAttribute('aria-hidden', 'true');
  trigger.append(icon, 'Help');
  const panel = node('div', '', 'menu-panel officer-help-panel');
  const revoke = node('button', 'Revoke Request', 'officer-revoke');
  const supervisor = node('button', supervisorRequest(job) ? 'Supervisor Requested' : 'Request Supervisor');
  revoke.type = supervisor.type = 'button';
  revoke.dataset.queueAction = 'revoke';
  supervisor.dataset.queueAction = 'supervisor-support';
  supervisor.disabled = supervisorRequest(job);
  const person = profile;
  const valid = () => profile === person && canManageOwnRequest(job);
  const claimedSlots = responseSlots(job).filter(slot => job.status === 'In progress' &&
    slot.assignee && slot.claimedAt && !slot.finishedAt && slot.confirmedAt !== undefined);
  for (const slot of claimedSlots) {
    const label = (slot.confirmedAt ? 'Response Confirmed' : 'Confirm Response') +
      (claimedSlots.length > 1 ? ' – ' + slot.label : '');
    const confirm = node('button', label, 'officer-confirm-response');
    confirm.type = 'button';
    confirm.dataset.queueAction = 'confirm-' + slot.role;
    confirm.disabled = Boolean(slot.confirmedAt);
    confirm.onclick = async () => {
      menu.open = false;
      trigger.focus();
      if (!valid() || busy || confirm.disabled) return;
      try {
        await mutate('confirm_officer_response', {p_id: job.id, p_role: slot.role, p_claimed_at: slot.claimedAt},
          'Response confirmed.');
      } catch {
        say('Could not confirm the response. Please try again.');
      }
    };
    panel.append(confirm);
  }
  revoke.onclick = async () => {
    menu.open = false;
    trigger.focus();
    if (!valid() || busy) return;
    if (await confirmAction('Revoke this request?', 'Revoke Request',
      'This removes the request from the response queues. Management will retain a record marked Revoked.') && valid()) {
      await mutate('officer_request_action', {p_id: job.id, p_action: 'revoke'}, 'Request revoked.');
    }
  };
  supervisor.onclick = async () => {
    menu.open = false;
    trigger.focus();
    if (!valid() || busy) return;
    await mutate('officer_request_action', {p_id: job.id, p_action: 'supervisor'}, 'Supervisor requested.');
  };
  menu.addEventListener('toggle', () => {
    if (menu.open) for (const other of document.querySelectorAll('.officer-request-help[open]')) {
      if (other !== menu) other.open = false;
    }
  });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open) {
      menu.open = false;
      trigger.focus();
      event.stopPropagation();
    }
  });
  panel.append(revoke, supervisor);
  menu.append(trigger, panel);
  return menu;
}

document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll('.officer-request-help[open]')) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});

function item(job) {
  const el = node('article', '', 'item');
  el.dataset.jobId = job.id;
  el.dataset.title = job.title;
  el.dataset.destination = where(job);
  el.tabIndex = -1;
  const header = node('div', '', 'officer-request-header');
  const identity = node('div');
  identity.append(badge(job), node('h4', job.title, 'job-card-title'));
  header.append(identity);
  if (canManageOwnRequest(job)) {
    header.append(officerRequestActions(job));
  }
  el.append(header, jobContext(job), jobTimes(job));
  if (job.notes) el.append(node('p', job.notes, 'job-notes'));
  dispatchDetails(el, job);
  el.append(communicateButton(job));
  return el;
}

function jobForCurrentRole(job) {
  if (supervisorHome() && supervisorRequest(job)) return {...job, claimed_at: null,
    driver: null, driver_name: null, driver_profile: null};
  return viewRole === 'patrol' ? {...job, claimed_at: job.patrol_claimed_at,
    driver: job.patrol, driver_name: job.patrol_name, driver_profile: null} : job;
}

function driverItem(job, action, handler, disabled, current = false) {
  const supervisorSlot = supervisorHome() && supervisorRequest(job);
  const owner = supervisorSlot ? job.supervisor_session : slotOwner(job);
  const finished = supervisorSlot ? job.supervisor_finished_at : slotFinished(job);
  const slotStatus = job.dispatch_role === 'supervisor' && job.kind === 'activity' ? job.status
    : job.status === 'Complete' || finished ? 'Complete'
    : owner ? 'In progress' : 'Pending';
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
  const slotJob = jobForCurrentRole(job);
  heading.append(status, node(current ? 'h3' : 'h4', job.title, 'job-card-title'),
    jobContext(slotJob, profile && ownSlot(job)), jobTimes(slotJob));
  card.append(heading);
  if (job.notes) card.append(node('p', job.notes, 'job-notes'));
  for (const note of job.transport_job_notes || []) card.append(node('p', note.body, 'job-notes'));
  dispatchDetails(card, job);
  const actions = node('div', '', 'driver-item-actions');
  if (!current && job.assistance_roles && job.creator === profile.id) {
    actions.append(node('span', 'You requested this assistance', 'muted'));
  } else if (action) {
    const button = node('button', action, 'driver-item-action');
    button.type = 'button';
    button.dataset.queueAction = current ? 'finish' : 'claim';
    button.disabled = disabled;
    button.onclick = handler;
    actions.append(button);
  }
  if (current && job.kind === 'request') {
    const drop = node('button', 'Drop Job', 'secondary driver-item-action');
    drop.type = 'button';
    drop.dataset.queueAction = 'drop';
    drop.disabled = disabled;
    drop.onclick = () => mutate('update_dispatch_slot',
      {p_id: job.id, p_role: supervisorSlot ? 'supervisor' : viewRole, p_operation: 'drop'}, 'Job returned to the queue.');
    actions.append(drop);
  }
  if (canUseJobChat(job)) actions.append(communicateButton(job));
  if (actions.childElementCount) card.append(actions);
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
  const [id, type, , location, title, , , started, , , completed, elapsed, notes] = activityValues(job);
  const panel = node('div', '', 'event-panel');
  const heading = node('div', '', 'event-heading');
  const identity = node('div');
  identity.append(node('p', `${id} · ${type}`, 'event-meta'), node('strong', title, 'event-title'));
  heading.append(identity, badge(job));

  const assignment = job.is_statement ? [['Reported by', jobPerson(job, false)]] : [['Location', location]];
  const timing = [[jobStartLabel(job), started]];
  if (job.kind === 'request') assignment.push(['Requested by', jobPerson(job, false)]);
  if (supervisorRequest(job)) {
    assignment.push([views.supervisor, job.supervisor_name || 'Unassigned']);
    if (job.supervisor_claimed_at) timing.push(['Supervisor claimed', format(job.supervisor_claimed_at)]);
    if (job.supervisor_finished_at) timing.push(['Supervisor finished', format(job.supervisor_finished_at)]);
  }
  if (!job.is_statement && (job.dispatch_role === 'patrol' || job.patrol_requested_at)) {
    assignment.push([views.patrol, job.patrol_name || 'Unassigned']);
    if (job.patrol_claimed_at) timing.push(['Patrol claimed', format(job.patrol_claimed_at)]);
    if (job.patrol_finished_at) timing.push(['Patrol finished', format(job.patrol_finished_at)]);
  }
  if (job.assistance_requested_at) assignment.push(['Driver assistance', jobPerson(job, true)]);
  else if (!job.is_statement && !supervisorRequest(job) && job.dispatch_role !== 'patrol') assignment.push(['Assigned to', jobPerson(job, true)]);
  if (job.claimed_at) timing.push([job.dispatch_role !== 'driver' ? 'Driver claimed' : 'Claimed', format(job.claimed_at)]);
  if (job.driver_finished_at && job.dispatch_role !== 'driver') timing.push(['Driver finished', format(job.driver_finished_at)]);
  if (job.supervisor_requested_at) timing.push(['Supervisor requested', format(job.supervisor_requested_at)]);
  timing.push(...responseConfirmationEntries(job).map(([label, timestamp]) => [label, format(timestamp)]));
  if (job.completed_at && !job.is_statement) {
    timing.push([finishLabel(job), completed]);
    if (!job.deleted_at) timing.push(['Duration', elapsed]);
  }

  panel.append(heading, eventSection('Assignment', assignment), eventSection('Timing', timing));
  if (job.notes?.trim()) {
    const note = node('section', '', 'event-section event-notes');
    note.append(node('h3', 'Notes'), node('p', notes));
    panel.append(note);
  }
  const actions = node('div', '', 'event-actions');
  if (elevated() && job.status !== 'Complete') {
    const remove = node('button', 'Delete', 'secondary delete-job');
    remove.type = 'button';
    remove.onclick = async () => {
      const person = profile;
      if (busy || dialog.open || screen !== 'glance' || !elevated()) return;
      const summary = [job.title, where(job), 'Created ' + format(job.created_at),
        'Created by ' + (job.requester_profile?.nickname || job.requester_profile?.full || job.requester),
        job.status].filter(Boolean).join(' · ');
      const returnFocus = actionDialogReturn(remove, () => [
        get('event-details-' + job.id)?.querySelector('.delete-job'),
        get('records').querySelector(':scope > h3')
      ]);
      if (await confirmAction('Are you sure you want to delete this job?', 'Yes, delete', summary, returnFocus) &&
        profile === person && screen === 'glance' && elevated()) {
        try {
          await save(() => client.rpc('delete_unfinished_job', {p_id: job.id}), 'Job deleted.');
        } finally { returnFocus(); }
      }
    };
    actions.append(remove);
  }
  actions.append(communicateButton(job));
  panel.append(actions);
  return panel;
}

function sheet(jobs, today, historyHasNext) {
  const table = activityTable(['', 'Created', 'Details', 'Assignee', 'Status'], 'compact-table');
  // Preserve the table structure for assistive technology when rows become grids.
  table.setAttribute('role', 'table');
  table.tHead.setAttribute('role', 'rowgroup');
  const header = table.tHead.rows[0];
  header.setAttribute('role', 'row');
  for (const heading of header.cells) heading.setAttribute('role', 'columnheader');
  header.cells[0].setAttribute('aria-label', 'Event details');
  const body = table.createTBody();
  body.setAttribute('role', 'rowgroup');
  for (const job of jobs) {
    const row = body.insertRow();
    const toggle = node('button', '', 'secondary row-toggle');
    toggle.type = 'button';
    row.insertCell().append(toggle);
    row.insertCell().append(timeButton(jobStartLabel(job), job.created_at, today));
    const service = row.insertCell();
    service.append(node('strong', job.title));
    const context = node('small');
    const destination = where(job);
    context.append(destination ? destination + ' ' : '', '(', jobPerson(job, job.kind !== 'request' && Boolean(job.driver)), ')');
    service.append(context);
    const assignee = node('span', 'Assigned to ', 'compact-assignee-label');
    assignee.setAttribute('aria-hidden', 'true');
    row.insertCell().append(assignee, job.is_statement ? '—' : jobAssignees(job));
    const status = row.insertCell();
    status.append(badge(job));
    const statusTime = !job.is_statement && (job.completed_at || firstClaim(job));
    if (statusTime) status.append(node('small', glanceTime(statusTime, today), 'muted'));
    for (const [label, timestamp] of responseConfirmationEntries(job)) {
      const confirmation = node('small', label + ' ', 'response-confirmation');
      confirmation.append(timeButton(label, timestamp, today));
      status.append(confirmation);
    }
    row.setAttribute('role', 'row');
    for (const cell of row.cells) cell.setAttribute('role', 'cell');
    const expanded = body.insertRow();
    expanded.className = 'compact-event-details';
    expanded.id = 'event-details-' + job.id;
    expanded.setAttribute('role', 'row');
    const cell = expanded.insertCell();
    cell.setAttribute('role', 'cell');
    cell.colSpan = header.cells.length;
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
  else wrap.append(node('p', historyHasNext === undefined ? 'No open jobs.' : 'No closed jobs for this selection.', 'empty-state'));
  if (historyHasNext !== undefined) appendPaging(wrap, page, historyHasNext);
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
  const assigned = supervisorRequest(job)
    ? [job.supervisor_name || '—', ...(job.assistance_requested_at ? [driver] : []),
      ...(job.patrol_requested_at ? [job.patrol_name || '—'] : [])].join(' / ')
    : supervisor ? requester : patrol
    ? [job.patrol_name || '—', ...(job.assistance_requested_at ? [driver] : [])].join(' / ') : driver;
  return [(request ? 'REQ-' : 'ACT-') + String(job.id).padStart(3, '0'),
    job.is_statement ? 'Report' : request ? 'Request' : supervisor ? 'Supervisor activity' : patrol ? 'Foot Patrol / Firewatch activity' : 'Driver activity',
    request || job.is_statement ? requester : '—', where(job) || '—',
    job.title, assigned, job.deleted_at || job.is_statement || job.revoked_at ? finishLabel(job) : job.status, format(job.created_at),
    request ? format(firstClaim(job)) : '-',
    responseConfirmationEntries(job).map(([label, timestamp]) => label + ': ' + format(timestamp)).join('; ') || '-',
    format(job.completed_at), job.completed_at && !job.is_statement && !job.deleted_at ? duration(job) : '-',
    job.notes || '—'];
}

function activitySummary(counts) {
  const wrap = node('section', '', 'sheet');
  wrap.append(node('h2', 'Activity for current selection'));
  const totals = node('div', '', 'activity-totals');
  for (const [status, count] of Object.entries(counts)) {
    const card = node('div', '', 'activity-total activity-row-' + (statuses[status] || 'revoked'));
    card.append(node('strong', String(count)), node('small', status));
    totals.append(card);
  }
  wrap.append(totals);
  return wrap;
}

function activityRecordCard(job, values) {
  const [id, type, , location, title, , , started, claimed, , completed, elapsed, notes] = values;
  const record = node('details', '', 'activity-record');
  record.dataset.activityRecordId = job.id;
  record.open = expandedJobs.has(job.id);
  record.ontoggle = () => {
    if (!record.isConnected) return;
    if (record.open) expandedJobs.add(job.id);
    else expandedJobs.delete(job.id);
  };
  const summary = node('summary', '', 'activity-record-summary');
  const identity = node('span', '', 'activity-record-identity');
  identity.append(node('small', id + ' · ' + type, 'muted'), node('strong', title));
  if (location !== '—') identity.append(node('span', location, 'muted'));
  summary.append(identity, badge(job));
  const assignment = job.is_statement ? [['Reported by', jobPerson(job, false)]]
    : [['Assigned to', jobAssignees(job)]];
  if (job.kind === 'request') assignment.unshift(['Requested by', jobPerson(job, false)]);
  const timing = [[jobStartLabel(job), started]];
  if (claimed !== '—') timing.push(['Claimed', claimed]);
  if (job.supervisor_requested_at) timing.push(['Supervisor requested', format(job.supervisor_requested_at)]);
  timing.push(...responseConfirmationEntries(job).map(([label, timestamp]) => [label, format(timestamp)]));
  if (job.completed_at && !job.is_statement) {
    timing.push([finishLabel(job), completed]);
    if (!job.deleted_at) timing.push(['Duration', elapsed]);
  }
  record.append(summary, eventSection('Assignment', assignment), eventSection('Timing', timing));
  if (job.notes?.trim()) {
    const section = node('section', '', 'event-section event-notes');
    section.append(node('h3', 'Notes'), node('p', notes));
    record.append(section);
  }
  const actions = node('div', '', 'event-actions');
  actions.append(communicateButton(job));
  record.append(actions);
  return record;
}

function detailedSheet(jobs, counts, hasNext) {
  const wrap = activitySummary(counts);
  if (jobs.length) {
    const table = activityTable([...activityColumns, 'Messages'], 'activity-table');
    const scroll = node('div', '', 'activity-scroll detailed-activity-scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Activity records for current selection');
    const body = table.createTBody();
    const cards = node('div', '', 'activity-record-cards');
    for (const job of [...jobs].sort(newestFirst)) {
      const row = body.insertRow();
      row.className = 'activity-row-' + (job.revoked_at || job.deleted_at ? 'revoked' : statuses[job.status]);
      const values = activityValues(job);
      cards.append(activityRecordCard(job, values));
      if (job.kind === 'request' || job.is_statement) values[activityColumns.indexOf('Requested by')] = jobPerson(job, false);
      values[activityColumns.indexOf('Assigned to')] = job.is_statement ? '—' : jobAssignees(job);
      values[activityColumns.indexOf('Status')] = badge(job);
      for (const value of values) row.insertCell().append(value);
      row.insertCell().append(communicateButton(job));
    }
    const hint = node('p', 'Scroll across to see every column.', 'activity-scroll-hint muted');
    hint.id = 'activityScrollHint';
    scroll.setAttribute('aria-describedby', hint.id);
    scroll.append(table);
    wrap.append(hint, scroll, cards);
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
    sheet['!cols'] = [12, 17, 22, 28, 28, 22, 15, 24, 24, 48, 24, 12, 40].map(wch => ({wch}));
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

function auditTable(title, columns, rows, className) {
  const section = node('section', '', 'sheet');
  section.append(node('h2', title));
  if (!rows.length) {
    section.append(node('p', 'No records.', 'empty-state'));
    return section;
  }
  const scroll = node('div', '', 'activity-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', title);
  const table = activityTable(columns, 'activity-table audit-table ' + className);
  // Keep table semantics when mobile rows use a grid.
  table.setAttribute('role', 'table');
  table.tHead.setAttribute('role', 'rowgroup');
  const header = table.tHead.rows[0];
  header.setAttribute('role', 'row');
  for (const th of header.cells) th.setAttribute('role', 'columnheader');
  const body = table.createTBody();
  body.setAttribute('role', 'rowgroup');
  for (const values of rows) {
    const row = body.insertRow();
    row.setAttribute('role', 'row');
    for (const [index, value] of values.entries()) {
      const cell = row.insertCell();
      cell.setAttribute('role', index === 0 ? 'rowheader' : 'cell');
      const label = node('span', columns[index], 'audit-field-label');
      label.setAttribute('aria-hidden', 'true');
      cell.append(label, value);
    }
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
    return [event.action, format(event.occurred_at), displayName(event.actor_profile, event.display_name || '—'),
      views[event.role] || event.role || '—', event.detail || '—', event.session_id || '—', event.ip || '—',
      String(event.job_id ?? '—'), actions];
  });
  const audit = auditTable('Recent events',
    ['Action', 'Time', 'Actor', 'Role', 'Details', 'Session', 'IP', 'Job ID', 'Actions'], rows, 'audit-events');
  const heading = audit.querySelector('h2');
  heading.tabIndex = -1;
  const focusedDirection = get('auditRecords').contains(document.activeElement) && document.activeElement.dataset.auditDirection;
  const paging = node('div', '', 'toolbar audit-pagination');
  if (auditPage > 0) {
    const newer = node('button', 'Newer events', 'secondary');
    newer.dataset.auditDirection = 'newer';
    newer.onclick = () => { auditPage--; refresh(); };
    paging.append(newer);
  }
  if (events.data.length > 50) {
    const older = node('button', 'Older events', 'secondary');
    older.dataset.auditDirection = 'older';
    older.onclick = () => { auditPage++; refresh(); };
    paging.append(older);
  }
  if (paging.childElementCount) audit.append(paging);
  get('auditRecords').replaceChildren(audit);
  const active = auditTable('Active blocks', ['Target', 'Type', 'Reason', 'Created', 'Expires', 'Action'],
    blocks.data.map(block => {
      const lift = node('button', 'Lift block', 'secondary');
      lift.id = 'lift-block-' + block.id;
      lift.onclick = async () => {
        const person = profile;
        if (screen !== 'audit' || person?.role !== 'admin') return;
        const returnFocus = actionDialogReturn(lift, () => [get(lift.id), get('activeBlocks').querySelector('h2')]);
        if (await confirmAction('Lift this block?', 'Lift block', '', returnFocus) &&
          profile === person && screen === 'audit') {
          try {
            await save(() => client.rpc('tracker_lift_block', {p_id: block.id}));
          } finally { returnFocus(); }
        }
      };
      return [block.ip || block.session_id, block.ip ? 'IP' : 'Session', block.reason,
        format(block.created_at), block.expires_at ? format(block.expires_at) : 'Never', lift];
    }), 'audit-blocks');
  const activeBlocks = get('activeBlocks');
  const focusedBlockAction = activeBlocks.contains(document.activeElement) ? document.activeElement : null;
  const activeHeading = active.querySelector('h2');
  activeHeading.tabIndex = -1;
  activeBlocks.replaceChildren(active);
  if (blocks.data.length) {
    for (const [from, to] of [[heading, activeHeading], [activeHeading, heading]]) {
      const controls = node('div', '', 'audit-heading');
      const jump = node('button', 'Go to ' + to.textContent.toLowerCase(), 'inline-link audit-jump');
      jump.type = 'button';
      jump.onclick = () => {
        to.scrollIntoView({block: 'start'});
        to.focus({preventScroll: true});
      };
      from.replaceWith(controls);
      controls.append(from, jump);
    }
  }
  if (focusedBlockAction?.id.startsWith('lift-block-')) {
    focusActionTarget(get(focusedBlockAction.id), activeHeading);
  } else if (focusedBlockAction?.matches('h2')) focusActionTarget(activeHeading);
  if (focusedDirection) heading.focus();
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

function completedJobCard(job) {
  const card = node('article', '', 'item completed-job');
  const heading = node('div', '', 'completed-job-heading');
  heading.append(node('h5', job.title, 'completed-job-title'));
  if (job.completed_at && !job.is_statement) {
    const label = finishLabel(job);
    const finished = node('p', label + ' ', 'completed-job-finished' + (job.revoked_at || job.deleted_at ? ' revoked-history' : ''));
    finished.append(timeButton(label, job.completed_at));
    heading.append(finished);
  }
  const roleJob = jobForCurrentRole(job);
  card.append(heading, jobContext(roleJob, profile && ownSlot(job)), jobTimes(roleJob, false));
  if (job.notes) card.append(node('p', job.notes, 'job-notes'));
  if (mobile(viewRole)) {
    for (const note of job.transport_job_notes || []) card.append(node('p', note.body, 'job-notes'));
  }
  dispatchDetails(card, job);
  if (canUseJobChat(job)) card.append(communicateButton(job));
  return card;
}

function missingRecentColumn(error, column) {
  return ['42703', 'PGRST204'].includes(error?.code) &&
    new RegExp('\\b' + column + '\\b', 'i').test(error.message || '');
}

function clearRecentHistoryError() {
  if (recentErrorNotice && get('notice').textContent === recentErrorNotice) say('');
  recentErrorNotice = '';
}

function recentHistoryError(error) {
  console.error('Recent requests query failed:', error);
  recentErrorNotice = missingRecentColumn(error, 'history_at')
    ? 'Recent requests require a database update. Contact an administrator.'
    : error?.code
      ? 'Could not load completed jobs (database error ' + error.code + '). Please try again.'
      : 'Could not refresh completed jobs. Please check your connection and try again.';
  say(recentErrorNotice);
}

async function loadRecentHistory({actor, start, end, target, historyPage}, participants) {
  const completed = (columns, options) => client.from('jobs').select(columns, options)
    .eq('status', 'Complete').or(participants.map(role => role + '.eq.' + actor).join(','));
  if (target) {
    // Fetch at most one ID so PostgREST can return a useful error body, unlike HEAD.
    const {count, error} = await completed('id', {count: 'exact'})
      .gte('history_at', start).lt('history_at', end)
      .or(`history_at.gt.${target.completedAt},and(history_at.eq.${target.completedAt},id.gt.${target.id})`).limit(1);
    if (error) return {error};
    historyPage = Math.floor(count / activityPageSize);
  }
  const [result, earlier, later] = await Promise.all([
    completed(jobListColumns).gte('history_at', start).lt('history_at', end)
      .order('history_at', {ascending: false}).order('id', {ascending: false})
      .range(historyPage * activityPageSize, (historyPage + 1) * activityPageSize),
    completed('history_at').lt('history_at', start).order('history_at', {ascending: false}).limit(1),
    completed('history_at').gte('history_at', end).order('history_at', {ascending: true}).limit(1)
  ]);
  return {result, earlier, later, historyPage, error: result.error || earlier.error || later.error};
}

async function refreshRecent(current) {
  const todayWeek = weekStart(new Date());
  const week = recentWeek || todayWeek;
  const target = recentJob;
  const query = {actor: profile.id, start: dateAt(week).toISOString(),
    end: dateAt(week, 7 * 24).toISOString(), target, historyPage: page};
  const participants = ['creator', 'driver', 'patrol', 'supervisor', 'deleted_by'];
  let history;
  // Preserve account filtering when opening history against an older schema.
  for (;;) {
    history = await loadRecentHistory(query, participants);
    if (current !== generation) return;
    const missing = participants.slice(3).find(column => missingRecentColumn(history.error, column));
    if (!missing) break;
    participants.splice(participants.indexOf(missing), 1);
  }
  if (history.error) return recentHistoryError(history.error);
  clearRecentHistoryError();
  const {result, earlier, later, historyPage} = history;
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
  const focusedDirection = records.contains(document.activeElement) && document.activeElement.dataset.weekDirection;
  const weeks = node('div', '', 'recent-weeks');
  const weekButton = (direction, text, label, next) => {
    const button = node('button', text, 'secondary');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.dataset.weekDirection = direction;
    button.disabled = !next;
    button.onclick = () => {
      recentWeek = next === todayWeek ? undefined : next;
      page = 0;
      refresh();
    };
    return button;
  };
  const range = node('span', activityDateFormat.formatRange(dateAt(week), dateAt(week, 6 * 24)));
  range.setAttribute('aria-live', 'polite');
  range.tabIndex = -1;
  const previous = weekButton('previous', '←', 'Previous week with jobs', previousWeek);
  const next = weekButton('next', '→', 'Next week', nextWeek);
  weeks.append(previous, range, next);
  records.replaceChildren(node('h3', 'Completed jobs'), weeks);
  if (focusedDirection && !target) {
    const button = focusedDirection === 'previous' ? previous : next;
    (button.disabled ? range : button).focus();
  }
  let focusedJob;
  let group;
  let lastDay;
  for (const job of jobs) {
    const day = dateKey(new Date(job.completed_at || job.history_at || job.created_at));
    if (day !== lastDay) {
      group = node('section', '', 'completed-day');
      group.append(node('h4', activityDateFormat.format(dateAt(day)), 'completed-day-heading'));
      records.append(group);
      lastDay = day;
    }
    const card = completedJobCard(job);
    group.append(card);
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

function jobsForView(query, access, role = viewRole) {
  if (role === 'post') return query.or('creator_session.eq.' + profile.session_id + ',and(creator_session.is.null,creator.eq.' + profile.id + ')');
  if (role === 'patrol') {
    query.or('dispatch_role.eq.patrol,patrol_requested_at.not.is.null');
    if (access.patrol_post_id == null) query.eq('patrol_session', profile.session_id);
    else query.eq('patrol_queue_job', true);
  }
  if (role === 'driver') {
    query.or('dispatch_role.eq.driver,assistance_requested_at.not.is.null');
  }
  return query;
}

async function loadOpenGlanceJobs(current) {
  const jobs = [];
  const batchSize = 200;
  let beforeId;
  while (current === generation) {
    const query = client.from('jobs').select(jobListColumns).neq('status', 'Complete')
      .order('id', {ascending: false}).limit(batchSize);
    if (beforeId !== undefined) query.lt('id', beforeId);
    const {data, error} = await query;
    if (error) return {error};
    jobs.push(...data);
    if (data.length < batchSize) break;
    beforeId = data.at(-1).id;
  }
  return {data: jobs.sort(newestFirst)};
}

async function refreshActivity(current) {
  const selection = activitySelection;
  const detailed = screen === 'details';
  const today = dateKey(new Date());
  const start = dateAt(selection.date);
  const tomorrow = dateAt(selection.date, 24);
  const recordsQuery = activityQuery(client.from('jobs').select(jobListColumns), selection);
  if (!detailed) recordsQuery.eq('status', 'Complete').is('deleted_at', null);
  const [records, earlier, later, revoked, deleted, open, ...totals] = await Promise.all([
    recordsQuery
      .order('created_at', {ascending: false}).order('id', {ascending: false})
      .range(page * activityPageSize, (page + 1) * activityPageSize),
    client.from('jobs').select('created_at').lt('created_at', start.toISOString())
      .order('created_at', {ascending: false}).limit(1),
    selection.date < today
      ? client.from('jobs').select('created_at').gte('created_at', tomorrow.toISOString())
        .lt('created_at', dateAt(today, 24).toISOString()).order('created_at').limit(1)
      : {data: []},
    activityQuery(client.from('jobs').select('id', {count: 'exact'}), selection)
      .not('revoked_at', 'is', null).limit(1),
    activityQuery(client.from('jobs').select('id', {count: 'exact', head: true}), selection)
      .not('deleted_at', 'is', null),
    detailed ? {data: []} : loadOpenGlanceJobs(current),
    ...Object.keys(statuses).map(status =>
      activityQuery(client.from('jobs').select('id', {count: 'exact', head: true}), selection)
        .eq('status', status))
  ]);
  if (generation !== current) return;
  if ([records, earlier, later, deleted, open, ...totals].some(result => result.error) ||
    (revoked.error && !missingRecentColumn(revoked.error, 'revoked_at'))) {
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
  if (!revoked.error) {
    counts.Complete = Math.max(0, counts.Complete - revoked.count);
    counts.Revoked = revoked.count;
  }
  counts.Complete = Math.max(0, counts.Complete - deleted.count);
  if (detailed) counts.Deleted = deleted.count;
  updateUnreadBadges([...records.data, ...open.data]);
  const key = JSON.stringify([today, page, records.data, open.data, counts], omitUnreadCounts);
  if (key === previousRows) return;
  previousRows = key;
  const jobs = records.data.slice(0, activityPageSize);
  const hasNext = records.data.length > activityPageSize;
  const focusedRecord = document.activeElement?.closest('.activity-record')?.dataset.activityRecordId;
  const content = detailed ? [detailedSheet(jobs, counts, hasNext)] : [
    node('h3', 'Open jobs'), sheet(open.data, today),
    activitySummary(counts), node('h3', 'Closed jobs'), sheet(jobs, today, hasNext)
  ];
  const recordsPanel = get('records');
  const focused = document.activeElement;
  const openHeading = !detailed && recordsPanel.firstElementChild;
  const focusedDeleteRow = !detailed && recordsPanel.contains(focused) && focused.matches('.delete-job')
    ? focused.closest('.compact-event-details') : null;
  recordsPanel.replaceChildren(...content);
  if (focusedDeleteRow || focused === openHeading) {
    focusActionTarget(focusedDeleteRow && get(focusedDeleteRow.id)?.querySelector('.delete-job'),
      recordsPanel.firstElementChild);
  }
  if (focusedRecord) recordsPanel.querySelector(`[data-activity-record-id="${focusedRecord}"] summary`)?.focus({preventScroll: true});
}

function renderSupervisorRequests(result) {
  const queue = get('supervisorRequests');
  const status = get('supervisorRequestStatus');
  if (result.error) {
    status.textContent = 'Could not refresh supervisor requests.';
    return;
  }
  const jobs = result.data;
  const waiting = jobs.filter(job => !job.supervisor_session).length;
  const message = waiting ? waiting + (waiting === 1 ? ' request waiting' : ' requests waiting') : '';
  if (status.textContent !== message) status.textContent = message;
  updateUnreadBadges(jobs);
  const key = JSON.stringify([dateKey(new Date()), jobs], omitUnreadCounts);
  if (queue.dataset.jobs === key && queue.querySelector('.supervisor-request-cards')) return;
  queue.dataset.jobs = key;
  const cards = queue.querySelector('.supervisor-request-cards') || node('div', '', 'supervisor-request-cards');
  if (!cards.parentElement) queue.append(cards);
  preserveQueueFocus([cards], () => reconcileQueue(cards, jobs, job => {
    if (!job.supervisor_session) return driverItem(job, 'Claim request', event => {
      if (!event.currentTarget?.isConnected || !supervisorHome() || !supervisorRequest(job)) return;
      const person = profile;
      return save(() => client.rpc('update_dispatch_slot',
        {p_id: job.id, p_role: 'supervisor', p_operation: 'claim'}), 'Request claimed.')
        .then(ok => {
          if (ok && profile === person) shiftsUI.requestOrClaim('Request claimed.');
          return ok;
        });
    }, false);
    if (ownSupervisor(job) && !job.supervisor_finished_at) {
      return driverItem(job, 'Finish job', () => finishJobDialog(job), false, true);
    }
    return driverItem(job);
  }, ['supervisor', profile.session_id], null, jobs.length ? null : 'supervisor'));
  updateJobTimers();
}

async function refreshSupervisorActivity(current) {
  const [available, activeJob, requests] = await Promise.all([
    loadJobOptions(),
    client.from('jobs').select(jobListColumns).eq('dispatch_role', 'supervisor')
      .eq('kind', 'activity').eq('creator', profile.id).eq('creator_session', profile.session_id)
      .eq('status', 'In progress').maybeSingle(),
    client.from('jobs').select(jobListColumns).eq('dispatch_role', 'supervisor').eq('kind', 'request')
      .neq('status', 'Complete').order('created_at').order('id')
  ]);
  if (generation !== current) return;
  renderSupervisorRequests(requests);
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
  const key = JSON.stringify([dateKey(new Date()), job], omitUnreadCounts);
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

let notificationPoll;
let notificationScope = 0;
let notificationBuilding;
let badgePoll;
let lastInboxCount;
async function refreshUnreadBadge(person) {
  if (badgePoll === person) return;
  badgePoll = person;
  try {
    const {data, error} = await client.rpc('dispatch_communicate_unread').abortSignal(AbortSignal.timeout(5000));
    if (!error && profile === person) {
      unreadBadge.set(data);
      if(lastInboxCount!==data){lastInboxCount=data;void messenger.refreshCounts();}
    }
  } catch { /* Keep the last verified count on transient errors. */ }
  finally { if (badgePoll === person) badgePoll = undefined; }
}

async function refreshNotifications(person) {
  const wantsRequests = alerts.enabled(person, 'requests');
  const wantsMessages = alerts.enabled(person, 'messages');
  if ((!wantsRequests && !wantsMessages) || notificationPoll === person) return;
  notificationPoll = person;
  const scope = notificationScope;
  const valid = () => profile === person && scope === notificationScope;
  const fetchEvents = rpc => async () => {
    if (!valid()) return [];
    const {data, error} = await client.rpc(rpc).abortSignal(AbortSignal.timeout(5000));
    return error ? [] : data;
  };
  try {
    await Promise.allSettled([
      wantsRequests && alerts.deliver(person, 'requests', fetchEvents('dispatch_request_alerts'), valid),
      wantsMessages && alerts.deliver(person, 'messages', fetchEvents('dispatch_message_alerts'), valid)
    ]);
  } finally {
    if (notificationPoll === person) notificationPoll = undefined;
  }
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
        alerts.render();
        for (const role of profile.roles) pendingProfileRoles.delete(role);
        renderProfiles();
        return;
      }
    }
    const {data} = await client.auth.getSession();
    if (profile === currentProfile) return showSession(data.session);
    return;
  }
  const oldControls=profile.managerControls,oldBuilding=profile.hasPatrolBuilding;
  if (notificationBuilding !== access.data.patrol_post_id) {
    notificationBuilding = access.data.patrol_post_id;
    notificationScope++;
  }
  if(profile.role==='admin'&&viewRole==='operations'){
    const controls=await client.rpc('operator_controls_enabled');
    if(current!==generation||profile!==currentProfile)return;
    profile.managerControls=operatorMultiUserControls=controls.data===true;
  }
  profile.hasPatrolBuilding=!!notificationBuilding;
  if(oldControls!==profile.managerControls||oldBuilding!==profile.hasPatrolBuilding)void alerts.render();
  void shiftsUI.load();
  void refreshNotifications(currentProfile);
  void refreshUnreadBadge(currentProfile);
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
  if(profile.managerControls!==operatorMultiUserControls){profile.managerControls=operatorMultiUserControls;void alerts.render();}
  profile.hasPatrolBuilding=!!notificationBuilding;
  shiftsUI.render();
  if (catalogState === 'shared' && controls.error) say('Could not load preview settings.');
  if (managing) return;
  if (result.error) {
    syncStaffEntryMode();
    showQueueNotice(previousRows || get('records').querySelector('.item, .empty-state') ? 'stale' : 'error');
    if (!canWork()) {
      get('submitJob').disabled = true;
      for (const button of get('active').querySelectorAll('button')) button.disabled = true;
      for (const button of get('records').querySelectorAll('.item button')) button.disabled = true;
      for (const card of document.querySelectorAll('#active > .item, #records > .item')) queueCardSnapshots.delete(card);
      previousRows = '';
    }
    return;
  }
  get('records').querySelector('.queue-notice')?.remove();
  const jobs = result.data;
  updateUnreadBadges(jobs);
  const key = JSON.stringify([jobs, canWork(), access.data.patrol_post_id], omitUnreadCounts);
  if (key === previousRows) return;
  previousRows = key;
  const records = get('records');
  const active = get('active');
  const isMobile = mobile(viewRole);
  const mine = isMobile ? jobs.filter(job => ownSlot(job) && !slotFinished(job)) : [];
  staffHasJobs = mine.length > 0;
  dispatchNavigation.querySelector('[data-target="active"]').hidden = !staffHasJobs;
  dispatchNavigation.querySelector('[data-target="entry"]').disabled = false;
  syncStaffEntryMode();
  entry.hidden = false;
  const visible = isMobile ? jobs.filter(job => !slotOwner(job)) : jobs;
  const otherJobs = get('otherJobs');
  const peers = isMobile ? jobs.filter(job => slotOwner(job) && !mine.includes(job)) : [];
  const context = [viewRole, canWork(), access.data.patrol_post_id];
  preserveQueueFocus([records, active, otherJobs], () => {
    reconcileQueue(active, mine, job => driverItem(job, 'Finish job', () => finishJobDialog(job), !canWork(), true),
      context, mine.length ? 'Your current jobs' : null);
    reconcileQueue(records, visible, job => isMobile
      ? driverItem(job, 'Claim request', () => mutate('update_dispatch_slot',
        {p_id: job.id, p_role: viewRole, p_operation: 'claim'}, 'Request claimed.'), !canWork())
      : item(job), context, viewRole === 'post' ? 'Your requests' : 'Request queue',
      visible.length ? null : viewRole === 'patrol' && access.data.patrol_post_id == null ? 'building' : 'empty');
    otherJobs.hidden = !peers.length;
    reconcileQueue(otherJobs, peers, job => driverItem(job), context, peers.length ? 'Current jobs' : null);
  });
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
  const person = profile;
  return save(() => client.rpc(name, args), success).then(ok => {
    // create_job is classified by the form below, which knows whether it is a statement.
    if (ok && profile === person && name !== 'create_job' && isShiftTrigger(name,args)) shiftsUI.requestOrClaim(success);
    return ok;
  });
}

function sessionId(session) {
  const payload = session?.access_token?.split('.')[1];
  if (!payload) return null;
  try { return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).session_id; }
  catch { return null; }
}

async function showSession(session) {
  messenger.reset(null);
  window.dispatchTheme.use(null);
  setPatrolPickerOpen(false);
  patrolBuildingLink.hidden = true;
  patrolBuildingLink.textContent = 'Choose building';
  patrolBuildingLink.setAttribute('aria-label', 'Choose patrol building');
  patrolPreviewPostId = undefined;
  if (officerLocationDialog.open) officerLocationDialog.close('cancel');

  if (additionalActivityDialog.open) additionalActivityDialog.close('no');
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
  const previousProfile = profile;
  get('personAlerts').close();
  profile = null;
  shiftsUI.reset();
  alerts.reset(previousProfile);
  unreadBadge.reset();
  viewRole = null;
  screen = null;
  syncBack();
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
  accountMenu.hidden = accountOnly || !session;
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
  if (accountOnly && new URLSearchParams(window.location.search).get('page') !== 'forgot-password') {
    window.location.replace('install.html');
    return;
  }
  if (!session || accountOnly) {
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
  profile.managerControls=false;
  try {
    officerLocation = JSON.parse(localStorage.getItem(officerLocationStorageKey()));
  } catch {
    // Start without a saved location when browser storage is unavailable.
  }
  messenger.reset(profile);
  alertSound.render();
  window.dispatchTheme.use(profile);
  get('manageProfile').hidden = false;
  say('');
  activeProfile = profile.roles.includes(profile.selected_profile) ? profile.selected_profile : profile.role;
  await showView(['admin','supervisor'].includes(activeProfile) ? 'operations' : activeProfile);
  if(pendingAlert)void followAlert(pendingAlert);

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
  submitAccountForm(login, async ({email, password}) => {
    const {error} = await client.auth.signInWithPassword({email, password});
    if (error && !login.hidden) say(error.message);
    if (!error) login.reset();
  });
  const logout = get('logout');
  logout.onclick = async () => {
    if (logout.disabled || !await shiftsUI.confirmLogout()) return;
    logout.disabled = true;
    logout.textContent = 'Signing out…';
    try {
      try { await shiftsUI.turnOff(); } catch { if(!await shiftsUI.confirmLogout(true))return; }
      const {error} = await client.auth.signOut({scope: 'local'});
      if (error) say(error.message);
      else {
        accountMenu.open = false;
        say('Signed out.');
      }
    } catch {
      say('Could not sign out. Try again.');
    } finally {
      logout.disabled = false;
      logout.textContent = 'Sign out';
      if (accountMenu.open) {
        accountMenu.open = false;
        menuButton.focus();
      }
    }
  };
  get('profiles').ontoggle = () => {
    if (get('profiles').open) loadPendingProfileRoles().catch(() => {});
    else if (patrolPickerTrigger?.dataset.role === 'patrol') setPatrolPickerOpen(false);
  };
  get('profiles').querySelector('summary').addEventListener('click', () => {
    if (!get('profiles').open) setPatrolPickerOpen(false);
  });
  get('closePatrolProfilePicker').onclick = closePatrolPickerAndRestoreFocus;
  patrolBuildingSearch.oninput = filterPatrolBuildings;
  accountMenu.addEventListener('toggle', () => {
    if (accountMenu.open) setPatrolPickerOpen(false);
  });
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
  operationsNavigation.onclick = event => {
    const button = event.target.closest('button[data-page]');
    if (!button || button.hidden || button.hasAttribute('aria-current') || viewRole !== 'operations') return;
    const page = button.dataset.page;
    if (button.hasAttribute('data-admin') && activeProfile !== 'admin') return;
    navigate(page, ['glance', 'details'].includes(page) ? activitySelection : undefined);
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
  for (const type of ['click', 'focusin']) document.addEventListener(type, event => {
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
  get('optionDashboardSelect').onchange = event => {
    if (!busy) showOptionDashboard(event.target.value);
    else event.target.value = optionDashboard;
  };
  get('optionSearch').oninput = drawOptionList;
  get('addOption').onclick = () => openOptionEditor();
  get('backToOptions').onclick = backToOptions;
  get('cancelOption').onclick = () => {
    if (compactOptions.matches) backToOptions();
    else showOptionDashboard(optionDashboard);
  };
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
      requires_location: !existing?.is_statement &&
        (category === 'action' || category === 'supervisor_action') && fields.requiresLocation.checked,
      classification: category === 'location' ? type : null, eligibility: category === 'action' ? type : null,
      building_number: buildingPost ? Number(number) : null};
    if (!get('radioSettings').hidden) {
      const symbol=radioChoice();
      if(!validSymbol(symbol)||(!symbol&&get('radioSymbol').value==='custom')){
        error.textContent='Choose one emoji or select None.';return;
      }
      values.notification_emoji=symbol;
    }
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
      if (category === 'action' && type !== 'shared' && type !== dashboard) {
        const editorOpen = optionManager.dataset.editorOpen;
        showOptionDashboard(type);
        if (editorOpen) optionManager.dataset.editorOpen = editorOpen;
      }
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
    const person = profile;
    const dashboard = optionDashboard;
    const returnFocus = actionDialogReturn(get('removeOption'), () => [fields.label, get('addOption')]);
    if (!existing || !await confirmAction('Remove "' + existing.label + '"?', 'Remove option', '', returnFocus) ||
      profile !== person || screen !== 'options' || optionDashboard !== dashboard ||
      editingOption !== existing || !elevated() || catalogState !== 'shared') return;
    try {
      const saved = await save(() => client.from('job_options').delete().eq('id', existing.id).select('id').single());
      if (screen !== 'options' || editingOption !== existing) return;
      if (saved) {
        editOption();
        get('optionSuccess').textContent = existing.label + ' removed.';
      } else get('optionError').textContent = get('notice').textContent;
    } finally { returnFocus(); }
  };
  for (const box of assistanceBoxes) box.onchange = syncStaffEntryMode;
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
  notes.oninput = validateReportNotes;
  for (const [,name] of transportChoices) entry.elements[name].onchange = syncTransportNotes;
  entry.onsubmit = async event => {
    event.preventDefault();
    const role = viewRole;
    const supervisor = supervisorHome();
    const person = profile;
    if (get('submitJob').disabled || busy || checkingActivityStart || officerLocationDialog.open || additionalActivityDialog.open) return;
    const assistance = requestedRoles();
    const statement = statementAction();
    if (!entry.reportValidity()) return;
    if (mobile(role) && !statement && !assistance.length) {
      if (!canWork()) return;
      const selection = [title.value, location.value, building.value, notes.value];
      const patrolNumber = patrolBuildingLink.dataset.buildingNumber;
      checkingActivityStart = true;
      try {
        if (!await confirmAdditionalActivity(role, person, selection[0])) return;
      } catch {
        if (profile === person && viewRole === role && screen === role) say('Could not check your current jobs. Try again.');
        return;
      } finally { checkingActivityStart = false; }
      if (profile !== person || viewRole !== role || screen !== role || !canWork() || busy ||
        get('submitJob').disabled || !entry.reportValidity() ||
        [title.value, location.value, building.value, notes.value].some((value, index) => value !== selection[index]) ||
        (role === 'patrol' && patrolBuildingLink.dataset.buildingNumber !== patrolNumber)) return;
    }
    if (role === 'post' && !statement && !await confirmOfficerLocation(person)) return;
    if (assistance.join() !== requestedRoles().join() || !entry.reportValidity()) return;
    const submittedFrom = generation;
    const requestCards = () => [...get('records').querySelectorAll('[data-job-id]')];
    const existingIds = new Set(requestCards().map(card => card.dataset.jobId));
    const job = {
      p_title: title.value, p_location: statement ? '' : location.value, p_building: statement ? '' : building.value,
      p_notes: notes.value.trim()
    };
    const destination = where({location: job.p_location, building: job.p_building});
    const confirmation = statement ? 'Report submitted. Supervisors with active job request alerts will be notified.' : role === 'post' || assistance.length
      ? `Request sent for ${job.p_title}${destination ? ' at ' + destination : ''}.`
      : 'Activity started.';
    const transport = transportAction();
    const form = entry.elements;
    const isDispatchRequest = assistance.length > 0 || !statement && (transport
      ? isShiftTrigger('start_transport',{p_driver:form.transportDriver.checked,p_patrol:form.transportPatrol.checked})
      : isShiftTrigger('create_job',{p_view:role,isStatement:statement}));
    const saved = await (transport ? save(() => client.rpc('start_transport', {
      p_option: transport.id, p_post: choicesFor('location').find(post => post.label === location.value)?.id ?? null,
      p_building: building.value || form.exactBuilding.value, p_notes: job.p_notes,
      p_driver: form.transportDriver.checked, p_patrol: form.transportPatrol.checked,
      p_cover: form.transportCoverage.checked, p_rest: form.transportRest.checked,
      p_driver_note: form.driverNote.value, p_patrol_note: form.patrolNote.value, p_cover_note: form.coverNote.value
    }), 'Transport job posted.') : supervisor ? save(() => client.rpc('start_supervisor_activity', job), confirmation)
      : mutate('create_job', {...job, p_view: role, ...(assistance.length ? {p_assistance: assistance} : {})}, confirmation));
    if (saved && profile === person && isDispatchRequest) shiftsUI.requestOrClaim(transport?'Transport job posted.':confirmation);
    if (saved && profile === person && viewRole === role && generation === submittedFrom + 1) {
      if (role === 'post') {
        title.value = '';
        notes.value = '';
        syncStaffEntryMode();
        syncLocation();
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
  setPatrolPickerOpen(false);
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
    const {pendingLabel} = button.dataset;
    const label = button.textContent;
    button.disabled = true;
    if (pendingLabel) button.textContent = pendingLabel;
    if (ready) form.inert = true;
    say('');
    try {
      await submit(values);
    } catch (error) {
      say(accountEmailError(error));
    } finally {
      if (ready) form.inert = false;
      if (pendingLabel) button.textContent = label;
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
  if (accountOnly && ['login','signup'].includes(id)) {
    window.location.replace('install.html');
    return;
  }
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
  const feedback = form.querySelector('[data-password-feedback]');
  const updateFeedback = () => {
    if (!feedback) return;
    const {password, confirmation} = form.elements;
    const mismatch = !confirmation.disabled && confirmation.value !== '' && confirmation.value !== password.value;
    feedback.textContent = mismatch ? 'Passwords do not match.' : '';
    if (mismatch) confirmation.setAttribute('aria-invalid', 'true');
    else confirmation.removeAttribute('aria-invalid');
  };
  if (feedback) form.addEventListener('input', updateFeedback);
  toggle.onclick = () => {
    setPasswordVisibility(toggle, get(toggle.dataset.passwordToggle).type === 'password');
    updateFeedback();
    updateSubmit?.();
  };
  form.onreset = () => {
    setPasswordVisibility(toggle, false);
    queueMicrotask(() => {
      updateFeedback();
      updateSubmit?.();
    });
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
  const shades = get('displayShadePicker');
  const dark = get('displayDark');
  const controls = get('displayControls');
  const status = get('displayStatus');
  palette.append(node('span', '', 'display-shade'));
  for (const family of theme.families) palette.append(node('span', family, 'display-family'));
  for (const [index, colors] of theme.swatches.entries()) {
    const shade = node('button', theme.shades[index], 'secondary');
    shade.type = 'button';
    shade.dataset.shade = index;
    shade.onclick = () => showShade(index);
    shades.append(shade);
    palette.append(node('span', theme.shades[index], 'display-shade'));
    for (const [family, color] of colors.entries()) {
      const label = node('label', '', 'display-swatch');
      label.title = color.name;
      label.dataset.shade = index;
      const sample = node('span', '', 'display-swatch-color');
      sample.style.setProperty('--swatch', color.value);
      sample.setAttribute('aria-hidden', 'true');
      const familyLabel = node('span', theme.families[family], 'display-swatch-family');
      familyLabel.setAttribute('aria-hidden', 'true');
      const input = node('input');
      input.type = 'radio';
      input.name = 'displayColor';
      input.value = color.id;
      input.setAttribute('aria-label', color.name);
      label.append(sample, familyLabel, input);
      palette.append(label);
    }
  }

  function showShade(index) {
    palette.dataset.shade = index;
    for (const shade of shades.querySelectorAll('button')) {
      shade.setAttribute('aria-pressed', String(Number(shade.dataset.shade) === index));
    }
  }

  function show(preferences, message = '') {
    const color = theme.colors.get(preferences.display_color) || theme.colors.get(theme.defaults.display_color);
    dark.checked = preferences.display_dark === true;
    for (const input of palette.querySelectorAll('input')) input.checked = input.value === color.id;
    status.textContent = message || color.name + ' · ' + (dark.checked ? 'Dark mode' : 'Light mode');
  }

  controls.onchange = async event => {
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
    if (event.target.name === 'displayColor') showShade(Number(event.target.closest('label').dataset.shade));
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

  return preferences => {
    const index = theme.swatches.findIndex(colors => colors.some(color => color.id === preferences.display_color));
    showShade(index < 0 ? theme.shades.indexOf('Normal') : index);
    show(preferences);
  };
}

function setupProfileSettings() {
  const settings = get('profileSettings');
  const showDisplaySettings = setupDisplaySettings();
  const sections = get('profileSections');
  function showSection(section) {
    settings.dataset.section = section;
    for (const button of sections.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.section === section));
    }
  }
  sections.onclick = event => {
    const button = event.target.closest('button[data-section]');
    if (button) showSection(button.dataset.section);
  };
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
    syncBack();
    markAccountMenuScreen(screen);
    patrolBuildingLink.hidden = true;
    get('workspace').hidden = true;
    get('home').hidden = false;
    showDisplaySettings(profile);
    alerts.render();
    alertSound.render();
    shiftsUI.render();
    showSection(settings.dataset.section);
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
    get('managerNavigation').querySelector('button:not([hidden])')?.focus();
  };
  get('toggleTools').onclick = () => drawer(!get('drawer').classList.contains('expanded'));
  get('drawer').querySelector('nav').addEventListener('click', () => drawer(false));
  document.addEventListener('pointerdown', event => {
    const inProfiles = get('profiles').contains(event.target);
    const inPatrolPicker = patrolProfilePicker.contains(event.target);
    if (!inProfiles && !inPatrolPicker) get('profiles').open = false;
    if (!inProfiles && !inPatrolPicker && !event.target.closest('[aria-controls="patrolProfilePicker"]')) {
      setPatrolPickerOpen(false);
    }
    if (!get('drawer').contains(event.target)) drawer(false);
    if (!event.target.closest('.approval')) document.querySelector('.choices')?.remove();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (!patrolProfilePicker.hidden) {
      closePatrolPickerAndRestoreFocus();
      return;
    }
    const profiles = get('profiles');
    const restoreProfileFocus = profiles.open && profiles.contains(document.activeElement);
    const restoreToolsFocus = get('drawer').classList.contains('expanded') &&
      get('drawer').contains(document.activeElement);
    closeMenus();
    if (restoreProfileFocus) profiles.querySelector('summary').focus();
    if (restoreToolsFocus) get('toggleTools').focus();
  });
}

function renderProfiles() {
  const picker = get('profiles');
  if (viewRole !== 'operations') activeProfile = viewRole;
  else if (!['admin','supervisor'].includes(activeProfile)) activeProfile = profile.role;
  const admin = activeProfile === 'admin';
  get('drawer').hidden = get('tools').hidden = viewRole !== 'operations';
  get('accountsMenu').hidden = viewRole !== 'operations';
  get('auditMenu').hidden = !admin;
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
    if (activeProfile === role) {
      button.setAttribute('aria-current', 'true');
      const current = node('small', 'Current', 'profile-current-label');
      current.setAttribute('aria-hidden', 'true');
      button.append(current);
    }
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
      button.onclick = async () => {
        if (busy) return;
        closeMenus();
        if (role === activeProfile && role === profile.selected_profile) return;
        const session = loadedSessionId;
        const error = await saveSelectedProfile(role);
        if (!profile?.roles.includes(role) || loadedSessionId !== session) return;
        if (error) return say(error);
        profile.selected_profile = role;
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

function statusIcon(state, label, handler, mobileLabel = label) {
  const icon = node(handler ? 'button' : 'span', '', 'status-icon ' + state);
  const mark = node('span', {approved:'✓', pending:'○', changing:'●', blocked:'⊘', missing:'×'}[state], 'status-mark');
  mark.setAttribute('aria-hidden', 'true');
  icon.append(mark, node('span', mobileLabel, 'account-mobile-label'));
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
  if (busy || !elevated() || screen !== 'accounts') return;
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
  if (busy || !elevated() || screen !== 'accounts') return;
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
  get('reviewRequestedRoles').textContent = person.roles.map(role => views[role]).join(', ') || 'None';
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
    submit.textContent = 'Approving…';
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
      submit.textContent = 'Approve account';
      form.inert = false;
    }
  };
  dialog.showModal();
}

function approvalCell(cell, person) {
  cell.className = 'approval';
  if (!person.approved) {
    cell.append(statusIcon('pending', 'Review ' + person.full, () => reviewAccount(person), 'Review account'));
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
  }, person.blocked ? 'Blocked · Change access' : 'Approved · Change access'));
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
  const heading = node('h2', 'Role requests');
  heading.id = 'roleRequestsHeading';
  heading.tabIndex = -1;
  section.setAttribute('aria-labelledby', heading.id);
  section.append(heading);
  if (error || !requests.length) {
    section.append(node('p', error ? 'Could not load role requests.' : 'No pending role requests.', 'muted'));
    return section;
  }
  for (const [index, request] of requests.entries()) {
    const row = node('article', '', 'role-review-row');
    const details = node('div', '', 'role-review-details');
    const role = views[request.role];
    const date = node('time', format(request.requested_at), 'muted');
    date.dateTime = request.requested_at;
    details.append(node('h3', request.name), node('span', role, 'role-review-role'), date);
    const actions = node('div', '', 'role-review-actions');
    const approve = node('button', 'Approve');
    const deny = node('button', 'Deny', 'secondary');
    for (const button of [approve, deny]) {
      const approving = button === approve;
      const action = approving ? 'Approve' : 'Deny';
      button.type = 'button';
      button.setAttribute('aria-label', action + ' ' + role + ' access for ' + request.name);
      button.onclick = async () => {
        if (busy || screen !== 'roles' || !elevated()) return;
        const restoreFocus = document.activeElement === button;
        approve.disabled = deny.disabled = true;
        button.textContent = approving ? 'Approving…' : 'Denying…';
        try {
          const params = {p_user_id: request.user_id, p_role: request.role};
          if (!approving) params.p_requested_at = request.requested_at;
          await save(() => client.rpc(approving ? 'approve_tracker_role' : 'deny_tracker_role', params),
            role + ' access ' + (approving ? 'approved' : 'denied') + ' for ' + request.name + '.');
        } catch {
          say('Could not ' + action.toLowerCase() + ' the request. Try again.');
        } finally {
          button.textContent = action;
          approve.disabled = deny.disabled = false;
          if (restoreFocus && screen === 'roles' && document.activeElement === document.body) {
            const remaining = get('directory').querySelectorAll('.role-review-row');
            const next = remaining[Math.min(index, remaining.length - 1)]?.querySelector('button');
            (button.isConnected ? button : next || get(heading.id))?.focus();
          }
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
  const table = node('table', '', accounts ? 'accounts-table' : 'permissions-table');
  const thead = table.createTHead();
  const header = thead.insertRow();
  // Retain table semantics when directory rows are laid out as cards.
  table.setAttribute('role', 'table');
  thead.setAttribute('role', 'rowgroup');
  header.setAttribute('role', 'row');
  const columns = accounts ? {email:'Email', full:'Full name', nickname:'Nickname',
    roles:'Roles', verified:'Email confirmed', approved:'Admin confirmed'}
    : {full:'Full name', nickname:'Nickname', supervisor:'Supervisor', driver:'Driver',
      patrol:'Foot Patrol / Firewatch', post:'Officer'};
  if (!(sortField in columns)) sortField = 'full';
  for (const [key,label] of Object.entries(columns)) {
    const th = node('th');
    th.scope = 'col';
    th.setAttribute('role', 'columnheader');
    if (sortField === key) th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
    const button = node('button', label + (sortField === key ? ascending ? ' ↑' : ' ↓' : ''));
    button.id = 'directorySort-' + key;
    button.onclick = () => {
      ascending = sortField !== key || !ascending;
      sortField = key;
      renderDirectory(data, accounts, requests);
      get(button.id)?.focus();
    };
    th.append(button);
    header.append(th);
  }
  if (accounts) {
    const remove = node('th', 'Delete account');
    remove.scope = 'col';
    remove.setAttribute('role', 'columnheader');
    header.append(remove);
  }
  const value = person => {
    if (sortField === 'approved') return person.blocked ? 'blocked' : person.approved ? 'approved' : 'pending';
    if (sortField in views) return String(person.roles.includes(sortField));
    return String(person[sortField] ?? '');
  };
  data.sort((a,b) => value(a).localeCompare(value(b)) * (ascending ? 1 : -1));
  const body = table.createTBody();
  body.setAttribute('role', 'rowgroup');
  for (const person of data) {
    if (accounts && !showUnverified && !person.verified) continue;
    const row = body.insertRow();
    row.setAttribute('role', 'row');
    if (accounts) {
      const email = row.insertCell();
      email.className = 'account-email';
      email.textContent = person.email;
    }
    const fullName = row.insertCell();
    fullName.textContent = person.full;
    const nickname = row.insertCell();
    nickname.append(person.nickname ? displayName(person) : '—');
    if (accounts) {
      fullName.className = 'account-name';
      fullName.setAttribute('role', 'rowheader');
      nickname.className = person.nickname ? 'account-nickname' : 'account-nickname account-no-nickname';
      if (person.nickname) nickname.prepend(node('span', 'Nickname: ', 'account-mobile-label'));
      const roles = row.insertCell();
      roles.className = 'account-roles';
      roles.append(node('span', 'Roles: ', 'account-mobile-label'), person.roles.map(role => views[role]).join(', ') || 'None');
      const emailStatus = row.insertCell();
      const accessStatus = row.insertCell();
      if (!person.verified) {
        emailStatus.append(statusIcon('missing','Email unconfirmed'));
        accessStatus.append(statusIcon('missing','Waiting for email confirmation', null, 'Approval unavailable'));
      } else {
        emailStatus.append(person.email_change_pending
          ? statusIcon('changing','New email awaiting confirmation')
          : statusIcon('approved','Email confirmed'));
        approvalCell(accessStatus, person);
      }
      const remove = node('button', 'Delete account', 'delete-account');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Delete Account for ' + person.email);
      remove.onclick = () => deleteAccount(person);
      const actions = row.insertCell();
      actions.className = 'account-delete';
      actions.append(remove);
      for (const cell of row.cells) {
        if (cell !== fullName) cell.setAttribute('role', 'cell');
      }
    } else {
      fullName.setAttribute('role', 'rowheader');
      fullName.className = 'permission-name';
      if (person.roles.includes('supervisor')) {
        fullName.append(node('small', 'Supervisor includes the other roles.', 'permission-inherited'));
      }
      nickname.setAttribute('role', 'cell');
      nickname.className = 'permission-nickname';
      if (!person.nickname) nickname.classList.add('permission-no-nickname');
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
        const cell = row.insertCell();
        cell.setAttribute('role', 'cell');
        const label = node('label', '', 'permission-toggle');
        label.append(box, node('span', views[role], 'permission-role-label'));
        cell.append(label);
      }
    }
  }
  panel.replaceChildren();
  if (!accounts) panel.append(renderRoleRequests(requests?.data ?? [], requests?.error));
  if (accounts) {
    const filter = node('label', '', 'accounts-filter');
    const box = node('input');
    box.id = 'includeUnverifiedAccounts';
    box.type = 'checkbox';
    box.checked = showUnverified;
    box.onchange = () => {
      showUnverified = box.checked;
      renderDirectory(data, accounts, requests);
      get(box.id)?.focus();
    };
    filter.append(box, 'Include accounts awaiting email confirmation');
    panel.append(filter);
  }
  if (body.rows.length) {
    const sort = node('div', '', 'directory-sort');
    const field = node('label', 'Sort by');
    const select = node('select');
    select.id = 'permissionSortField';
    for (const [key, label] of Object.entries(columns)) select.add(new Option(label, key, false, key === sortField));
    select.onchange = () => {
      sortField = select.value;
      ascending = true;
      renderDirectory(data, accounts, requests);
      get(select.id)?.focus();
    };
    const direction = node('button', ascending ? '↑' : '↓', 'secondary');
    direction.id = 'permissionSortDirection';
    direction.type = 'button';
    direction.setAttribute('aria-label', ascending ? 'Ascending, change to descending' : 'Descending, change to ascending');
    direction.onclick = () => {
      ascending = !ascending;
      renderDirectory(data, accounts, requests);
      get(direction.id)?.focus();
    };
    field.append(select);
    sort.append(field, direction);
    panel.append(sort);
  }
  panel.append(body.rows.length ? table : node('p', 'No matching accounts yet.'));
}
