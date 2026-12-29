// Presentation around the existing app: which view is showing, the shift rule and the dock's current item.
// It reads the DOM that app.js maintains and never calls the server.
const get = id => document.getElementById(id);

// The three site shifts, as in app.js: 6 to 14, 14 to 22, 22 to 6.
export const shifts = [
  {name: '1st shift', from: 6, hours: '6 AM to 2 PM', until: '2 PM'},
  {name: '2nd shift', from: 14, hours: '2 PM to 10 PM', until: '10 PM'},
  {name: '3rd shift', from: 22, hours: '10 PM to 6 AM', until: '6 AM'}
];
export function shiftAt(now) {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const passed = (minutes - 360 + 1440) % 1440;
  const left = 480 - passed % 480;
  return {...shifts[Math.floor(passed / 480)], elapsed: (480 - left) / 480, left};
}
const spoken = left => [left >= 60 && Math.floor(left / 60) + ' h', left % 60 && left % 60 + ' min'].filter(Boolean).join(' ');

export function renderShiftRule(host, now = new Date()) {
  const {name, hours, until, elapsed, left} = shiftAt(now);
  if (!host.firstChild) {
    host.setAttribute('role', 'img');
    const [title, scale, mark, rest] = ['strong', 'span', 'span', 'span'].map(tag => document.createElement(tag));
    scale.className = 'shift-rule-scale';
    mark.className = 'shift-rule-now';
    rest.className = 'shift-rule-left';
    scale.append(mark);
    host.append(title, scale, rest);
  }
  host.children[0].textContent = name;
  host.children[2].textContent = spoken(left) + ' left';
  host.style.setProperty('--elapsed', elapsed);
  host.setAttribute('aria-label', name + ', ' + hours + ', ' + spoken(left) + ' left until ' + until);
}

const rule = get('shiftRule');
renderShiftRule(rule);
setInterval(() => renderShiftRule(rule), 15000);

const workspace = get('workspace'), settings = get('profileSettings');
const operations = get('operationsNavigation'), dispatch = get('dispatchNavigation'), drawer = get('drawer');
function syncView() {
  const view = !settings.hidden ? 'settings' : !workspace.hidden ? 'workspace' : 'signin';
  document.body.dataset.view = view;
  drawer.toggleAttribute('data-here', view === 'workspace' && ['accounts', 'roles', 'options', 'audit'].includes(workspace.dataset.screen));
  // Settings replaces the page, so the rail must be able to return to the page it came from.
  if (view === 'settings') for (const item of operations.querySelectorAll('[aria-current]')) item.removeAttribute('aria-current');
}
new MutationObserver(syncView).observe(document.querySelector('main'), {subtree: true, attributes: true, attributeFilter: ['hidden', 'data-screen']});
syncView();

// Marks the section nearest the top, so the dock answers "where am I" on a long queue.
function syncSection() {
  if (dispatch.hidden) return;
  const sections = [...dispatch.querySelectorAll('[data-target]:not([hidden], [data-target="duty"])')]
    .map(button => ({button, box: get(button.dataset.target)?.getBoundingClientRect()})).filter(item => item.box?.height);
  const line = innerHeight * .4;
  const current = sections.filter(item => item.box.top <= line).sort((a, b) => b.box.top - a.box.top)[0] || sections[0];
  for (const {button} of sections) button.toggleAttribute('data-in-view', button === current?.button);
}
let frame;
const schedule = () => { frame ??= requestAnimationFrame(() => { frame = undefined; syncSection(); }); };
addEventListener('scroll', schedule, {passive: true});
addEventListener('resize', schedule);
new MutationObserver(schedule).observe(workspace, {childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-screen']});

// A status message stays in the page but stops covering it after a few seconds.
const notice = get('notice');
let settle;
new MutationObserver(() => {
  clearTimeout(settle);
  notice.classList.remove('settled');
  settle = setTimeout(() => notice.classList.add('settled'), 6000);
}).observe(notice, {childList: true, characterData: true, subtree: true});
