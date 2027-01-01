import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import vm from 'node:vm';
import {setupNotifications} from '../notifications.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

function browser(t, hidden = true) {
  const user = {id: 'synthetic', roles: ['driver', 'patrol']};
  const preferences = 'dispatch-notifications:synthetic';
  const store = new Map();
  const sessionStore = new Map();
  const locks = new Map();
  const nodes = new Map();
  const shown = new Map();
  const posts = [];
  const listeners = {};
  const ready = deferred();
  const registering = deferred();
  const requests = {value: 'requests', checked: false};
  const messages = {value: 'messages', checked: false};
  let current = user;
  const registration = {
    getNotifications: async ({tag}) => tag ? (shown.has(tag) ? [shown.get(tag)] : []) : [...shown.values()],
    showNotification: async (title, details) => {
      posts.push({title, ...details});
      shown.set(details.tag, {tag:details.tag,close: () => shown.delete(details.tag)});
    }
  };
  const globals = {
    document: {hidden, baseURI: 'https://synthetic.invalid/app/'},
    isSecureContext: true,
    Notification: {permission: 'granted'},
    window: {Notification: {}, addEventListener: (name, callback) => { listeners[name] = callback; }},
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value)
    },
    sessionStorage: {
      getItem: key => sessionStore.get(key) ?? null,
      setItem: (key, value) => sessionStore.set(key, value),
      removeItem: key => sessionStore.delete(key)
    },
    navigator: {
      locks: {request(name, options, callback) {
        if (typeof options === 'function') callback = options;
        const held = locks.get(name);
        if (held && options?.ifAvailable) return Promise.resolve().then(() => callback(null));
        const result = (held ?? Promise.resolve()).then(() => callback({name}));
        const settled = result.catch(() => {});
        locks.set(name, settled);
        void settled.then(() => { if (locks.get(name) === settled) locks.delete(name); });
        return result;
      }},
      serviceWorker: {
        ready: ready.promise,
        register() { registering.resolve(); return Promise.resolve(registration); },
        getRegistration: async () => registration
      }
    }
  };
  for (const [name, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {value, configurable: true});
    t.after(() => descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]);
  }
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, {hidden: true, replaceChildren(value) { this.textContent = value; }});
    return nodes.get(id);
  };
  const controls = get('notificationControls');
  controls.querySelectorAll = () => [requests, messages];
  const sounds = [];
  const setup = shiftSince => setupNotifications({get, shiftSince, currentUser: () => current, playSound: person => sounds.push(person.id)});
  const alerts = setup();
  const idle = async () => { while (locks.size) await Promise.all(locks.values()); };
  async function toggle(input, checked) {
    input.checked = checked;
    controls.onchange({target: input});
    await idle();
  }
  return {user, preferences, store, shown, posts, sounds, ready, registering, requests, messages,
    alerts, idle, toggle, setup, get, listeners, registration, switchAccount: account => { current = account; }};
}

const event = id => ({event_id: id, occurred_at: new Date().toISOString()});

test('supervisor opts in to both types and each fresh visible alert invokes sound once', async t => {
  const b = browser(t, false);
  b.user.role = 'supervisor'; b.user.roles = ['supervisor'];
  assert.equal(b.alerts.enabled(b.user,'requests'),false);
  await b.toggle(b.requests,true);
  await b.toggle(b.messages,true);
  const request=event('supervisor-request'), message=event('supervisor-message');
  await b.alerts.deliver(b.user,'requests',async()=>[request],()=>true);
  await b.alerts.deliver(b.user,'messages',async()=>[message],()=>true);
  await b.alerts.deliver(b.user,'messages',async()=>[message],()=>true);
  assert.equal(b.sounds.length,2);
  await b.toggle(b.messages,false);
  await b.alerts.deliver(b.user,'messages',async()=>[event('new')],()=>true);
  assert.equal(b.sounds.length,2);
});

test('a hidden tab without browser permission leaves the event for a visible tab', async t => {
  const b = browser(t);
  Notification.permission = 'denied';
  await b.toggle(b.requests, true);
  const peer = b.setup();
  const request = event('visible-peer');
  const fetchEvents = async () => [request];

  await b.alerts.deliver(b.user, 'requests', fetchEvents, () => true);
  assert.equal(b.get('dispatchAlert').hidden, true);
  assert.equal(b.store.has(b.preferences + ':seen'), false);

  document.hidden = false;
  await peer.deliver(b.user, 'requests', fetchEvents, () => true);
  assert.equal(b.get('dispatchAlertRequests').hidden, true);
});

test('a rejected system notification leaves the event available for in-app delivery', async t => {
  const b = browser(t);
  b.registration.showNotification = async () => { throw new Error('synthetic delivery failure'); };
  b.ready.resolve(b.registration);
  await b.toggle(b.requests, true);
  const request = event('failed-system-alert');
  const fetchEvents = async () => [request];

  await b.alerts.deliver(b.user, 'requests', fetchEvents, () => true);
  assert.equal(b.get('dispatchAlert').hidden, true);
  assert.deepEqual(JSON.parse(b.store.get(b.preferences + ':seen')), {});

  document.hidden = false;
  await b.alerts.deliver(b.user, 'requests', fetchEvents, () => true);
  assert.equal(b.get('dispatchAlertRequests').hidden, true);
});

test('a candidate that loses eligibility while the worker starts never posts', async t => {
  const b = browser(t);
  await b.toggle(b.requests, true);
  for (const change of ['building', 'operator controls', 'claim', 'revocation', 'deletion']) {
    let data = [event(change)];
    let reads = 0;
    const firstRead = deferred();
    const work = b.alerts.deliver(b.user, 'requests', async () => {
      reads++;
      firstRead.resolve();
      return data;
    }, () => true);
    await firstRead.promise;
    data = [];
    if (change === 'building') await b.registering.promise;
    b.ready.resolve(b.registration);
    await work;
    assert.equal(reads, 2, change);
  }
  assert.equal(b.posts.length, 0);
});

test('cross-tab replacement consent invalidates an in-flight message at the same timestamp', async t => {
  const b = browser(t);
  await b.toggle(b.messages, true);
  const candidate = event('message');
  const work = b.alerts.deliver(b.user, 'messages', async () => [candidate], () => true);
  await b.registering.promise;
  const first = JSON.parse(b.store.get(b.preferences)).messages;
  b.store.set(b.preferences, JSON.stringify({messages: 0}));
  b.listeners.storage({key: b.preferences});
  b.store.set(b.preferences, JSON.stringify({messages: {...first, id: 'replacement'}}));
  b.listeners.storage({key: b.preferences});
  b.ready.resolve(b.registration);
  await work;
  assert.equal(b.posts.length, 0);
});

test('system notification already being posted is closed after a session reset', async t => {
  const b = browser(t);
  const posting = deferred();
  const finishPosting = deferred();
  const show = b.registration.showNotification;
  b.registration.showNotification = async (...args) => {
    posting.resolve();
    await finishPosting.promise;
    await show(...args);
  };
  b.ready.resolve(b.registration);
  await b.toggle(b.messages, true);
  const candidate = event('late-post');
  const work = b.alerts.deliver(b.user, 'messages', async () => [candidate], () => true);
  await posting.promise;
  b.switchAccount(null);
  b.alerts.reset(b.user);
  finishPosting.resolve();
  await work;
  await b.idle();
  assert.equal(b.shown.size, 0);
});

test('opt-out, another tab’s opt-out, and session reset close posted alerts', async t => {
  const b = browser(t);
  b.ready.resolve(b.registration);
  assert.equal(b.alerts.enabled(b.user, 'requests'), false);
  await b.toggle(b.requests, true);
  assert.equal(b.alerts.enabled(b.user, 'messages'), false);
  const deliver = id => b.alerts.deliver(b.user, 'requests', async () => [event(id)], () => true);
  await deliver('first');
  assert.equal(b.shown.size, 1);
  assert.deepEqual(b.posts[0], {title: 'AU Dispatch Hub', body: 'A new job request is available.', tag: 'dispatch-requests:synthetic'});
  await b.toggle(b.requests, false);
  assert.equal(b.shown.size, 0);
  await b.toggle(b.requests, true);
  await deliver('second');
  b.store.delete(b.preferences);
  b.listeners.storage({key: b.preferences});
  await b.idle();
  assert.equal(b.shown.size, 0);
  await b.toggle(b.requests, true);
  await deliver('third');
  b.switchAccount({id: 'next', roles: ['driver']});
  b.alerts.reset(b.user);
  await b.idle();
  assert.equal(b.shown.size, 0);
});

test('visible tabs deduplicate a route event and still deliver later support for the same job', async t => {
  const b = browser(t, false);
  const otherTab = b.setup();
  await b.toggle(b.requests, true);
  let announcements = 0;
  b.get('announceDispatchRequests').replaceChildren = () => { announcements++; };
  const first = event('42:100');
  await Promise.all([b.alerts, otherTab].map(alerts =>
    alerts.deliver(b.user, 'requests', async () => [first, first], () => true)));
  const readSeen = () => JSON.parse(b.store.get(b.preferences + ':seen'));
  assert.deepEqual(Object.keys(readSeen()), ['requests:42:100']);
  assert.equal(b.get('dispatchAlertRequests').hidden, true);
  assert.equal(announcements, 1);
  await b.alerts.deliver(b.user, 'requests', async () => [first, event('42:110')], () => true);
  assert.deepEqual(Object.keys(readSeen()), ['requests:42:100', 'requests:42:110']);
  assert.equal(announcements, 2);
  assert.equal(b.posts.length, 0);
});

test('a full recent-event batch is delivered once across tabs and newer support remains eligible', async t => {
  const b = browser(t, false);
  const otherTab = b.setup();
  await b.toggle(b.requests, true);
  const batch = Array.from({length: 100}, (_, index) => event((index + 1) + ':100'));
  let announcements = 0;
  b.get('announceDispatchRequests').replaceChildren = () => { announcements++; };
  await Promise.all([b.alerts, otherTab].map(alerts =>
    alerts.deliver(b.user, 'requests', async () => batch, () => true)));
  assert.equal(announcements, 1);
  const newerSupport = event('1:110');
  await b.alerts.deliver(b.user, 'requests', async () => [newerSupport, ...batch.slice(1)], () => true);
  assert.equal(announcements, 2);
  assert.equal(Object.keys(JSON.parse(b.store.get(b.preferences + ':seen'))).length, 101);
});

test('message read, reassignment, and sign-out during final confirmation suppress delivery', async t => {
  const b = browser(t, false);
  await b.toggle(b.messages, true);
  for (const change of ['read', 'reassignment', 'sign-out']) {
    const candidate = event(change);
    const confirmation = deferred();
    const started = deferred();
    let calls = 0;
    const work = b.alerts.deliver(b.user, 'messages', async () => {
      if (++calls === 1) return [candidate];
      started.resolve();
      return confirmation.promise;
    }, () => true);
    await started.promise;
    if (change === 'sign-out') {
      b.switchAccount(null);
      b.alerts.reset(b.user);
    }
    confirmation.resolve(change === 'sign-out' ? [candidate] : []);
    await work;
    assert.equal(b.get('dispatchAlertMessages').hidden, true);
    assert.equal(b.store.has(b.preferences + ':seen'), false);
  }
  await b.idle();
});

test('expiry during worker startup drops the old candidate', async t => {
  const b = browser(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await b.toggle(b.messages, true);
  const candidate = {event_id: 'old', occurred_at: new Date(now).toISOString()};
  const work = b.alerts.deliver(b.user, 'messages', async () => [candidate], () => true);
  await b.registering.promise;
  now += 600001;
  b.ready.resolve(b.registration);
  await work;
  assert.equal(b.posts.length, 0);
});

test('SQL rollout contract uses server eligibility, event ordering and a schema reload', async () => {
  const sql = await readFile(new URL('../supabase/dispatch-request-alerts.sql', import.meta.url), 'utf8');
  assert.match(sql, /perform public\.account_status\(\)/);
  assert.match(sql, /has_dispatch_role\('driver'\)/);
  assert.match(sql, /has_dispatch_role\('patrol'\)[\s\S]*patrol_post\(\) is not null/);
  assert.match(sql, /j\.patrol is null and public\.patrol_queue_job\(j\)/);
  assert.match(sql, /revoked_at is null and j\.deleted_at is null/);
  assert.match(sql, /select distinct j\.id::text \|\| ':' \|\| extract\(epoch from route\.requested_at\)::text,\s+route\.requested_at/);
  assert.match(sql, /order by 2 desc, 1 desc\s+limit 100/);
  assert.match(sql, /from public,anon;\s+grant execute .* to authenticated;/);
  assert.match(sql, /notify pgrst, 'reload schema';\s+commit;/);
});

test('gateway serves all three rollout RPCs through the existing authenticated POST path', async () => {
  const source = await readFile(new URL('../gateway/worker.js', import.meta.url), 'utf8');
  const calls = [];
  const context = {URL, Response, Headers, fetch: async (url, options) => {
    calls.push({url, options});
    return Response.json([]);
  }};
  const gateway = vm.runInNewContext(source.replace('export default', 'gateway ='), context);
  const env = {APP_ORIGIN: 'https://synthetic.invalid', SUPABASE_URL: 'https://upstream.invalid', GATEWAY_SECRET: 'fixture'};
  for (const rpc of ['dispatch_request_alerts', 'dispatch_message_alerts', 'send_dispatch_message',
    'dispatch_communicate_unread', 'dispatch_push_preferences', 'save_dispatch_push', 'remove_dispatch_push']) {
    const body = JSON.stringify(rpc === 'send_dispatch_message'
      ? {p_id: 42, p_body: 'Synthetic message', p_private: false}
      : {});
    const request = {url: env.APP_ORIGIN + '/rest/v1/rpc/' + rpc, method: 'POST', cf: {}, body,
      headers: new Headers({Origin: env.APP_ORIGIN, Authorization: 'Bearer synthetic',
        apikey: 'synthetic-key', 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1'})};
    const callsBefore = calls.length;
    const preflight = await gateway.fetch({...request, method: 'OPTIONS', cf: undefined}, env);
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), env.APP_ORIGIN);
    assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'POST');
    assert.equal((await gateway.fetch({...request, method: 'GET'}, env)).status, 405);
    assert.equal((await gateway.fetch({...request, cf: undefined}, env)).status, 503);
    assert.equal(calls.length, callsBefore);

    const response = await gateway.fetch(request, env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), env.APP_ORIGIN);
    assert.deepEqual(await response.json(), []);
    const call = calls.at(-1);
    assert.equal(call.url.origin, env.SUPABASE_URL);
    assert.equal(call.url.pathname, '/rest/v1/rpc/' + rpc);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.body, body);
    assert.equal(call.options.headers.get('authorization'), 'Bearer synthetic');
    assert.equal(call.options.headers.get('apikey'), 'synthetic-key');
    assert.equal(call.options.headers.get('content-type'), 'application/json');
    assert.equal(call.options.headers.get('x-tracker-gateway'), env.GATEWAY_SECRET);
    assert.equal(call.options.headers.get('x-tracker-ip'), '192.0.2.1');
  }
  for (const rpc of ['claim_dispatch_push', 'dispatch_push_delivery', 'expire_dispatch_push']) {
    const request = {url: env.APP_ORIGIN + '/rest/v1/rpc/' + rpc, method: 'POST',
      headers: new Headers({Origin: env.APP_ORIGIN})};
    assert.equal((await gateway.fetch(request, env)).status,404);
  }
  assert.equal(calls.length, 7);
});

test('opt-out and sign-out close alerts only for the affected account', async t => {
  const b = browser(t);
  const other = {id: 'other-synthetic', roles: ['driver']};
  b.ready.resolve(b.registration);
  await b.toggle(b.requests, true);
  assert.equal(b.alerts.enabled(b.user, 'requests'), true);
  await b.alerts.deliver(b.user, 'requests', async () => [event('first-account')], () => true);

  b.switchAccount(other);
  await b.toggle(b.requests, true);
  assert.equal(b.alerts.enabled(other, 'requests'), true);
  await b.alerts.deliver(other, 'requests', async () => [event('other-account')], () => true);
  assert.equal(b.shown.size, 2);

  await b.toggle(b.requests, false);
  assert.deepEqual([...b.shown.keys()], ['dispatch-requests:synthetic']);
  b.switchAccount(null);
  b.alerts.reset();
  await b.idle();
  assert.equal(b.shown.size, 1);
  b.alerts.reset(b.user);
  await b.idle();
  assert.equal(b.shown.size, 0);
});

test('an opt-out queued during sign-out stays disabled on the next session', async t => {
  const b = browser(t, false);
  await b.toggle(b.requests, true);
  const release = deferred();
  const held = navigator.locks.request(b.preferences, () => release.promise);
  b.requests.checked = false;
  b.get('notificationControls').onchange({target: b.requests});
  b.switchAccount(null);
  b.alerts.reset(b.user);
  release.resolve();
  await held;
  await b.idle();
  b.switchAccount(b.user);
  assert.equal(b.alerts.enabled(b.user, 'requests'), false);
});

test('an opt-in queued during sign-out does not enable alerts for the next session', async t => {
  const b = browser(t, false);
  const release = deferred();
  const held = navigator.locks.request(b.preferences, () => release.promise);
  b.requests.checked = true;
  b.get('notificationControls').onchange({target: b.requests});
  b.switchAccount(null);
  b.alerts.reset(b.user);
  release.resolve();
  await held;
  await b.idle();
  b.switchAccount(b.user);
  assert.equal(b.alerts.enabled(b.user, 'requests'), false);
});

test('opt-out is visible to a peer before the preference lock opens and survives a fresh instance', async t => {
  const b = browser(t, false);
  await b.toggle(b.requests, true);
  const peer = b.setup();
  const release = deferred();
  const held = navigator.locks.request(b.preferences, () => release.promise);
  try {
    b.requests.checked = false;
    b.get('notificationControls').onchange({target: b.requests});
    assert.equal(peer.enabled(b.user, 'requests'), false);
    assert.equal(b.setup().enabled(b.user, 'requests'), false);
    peer.render();
    assert.equal(b.requests.checked, false);
    await peer.deliver(b.user, 'requests', async () => assert.fail('revoked consent fetched events'), () => true);
  } finally {
    release.resolve();
    await held;
    await b.idle();
  }
});

test('a later opt-in invalidated by sign-out leaves the opt-out durable', async t => {
  const b = browser(t, false);
  await b.toggle(b.requests, true);
  const release = deferred();
  const held = navigator.locks.request(b.preferences, () => release.promise);
  for (const checked of [false, true]) {
    b.requests.checked = checked;
    b.get('notificationControls').onchange({target: b.requests});
  }
  b.switchAccount(null);
  b.alerts.reset(b.user);
  release.resolve();
  await held;
  await b.idle();
  b.switchAccount(b.user);
  assert.equal(b.setup().enabled(b.user, 'requests'), false);
  await b.toggle(b.requests, true);
  assert.equal(b.alerts.enabled(b.user, 'requests'), true);
});

test('a failed revocation marker write falls back to the saved preference without affecting other alert types', async t => {
  const b = browser(t, false);
  await b.toggle(b.requests, true);
  await b.toggle(b.messages, true);
  const write = localStorage.setItem;
  localStorage.setItem = (key, value) => {
    if (key === b.preferences + ':revoked:requests') throw new Error('synthetic quota error');
    write(key, value);
  };
  await b.toggle(b.requests, false);
  const reloaded = b.setup();
  assert.equal(reloaded.enabled(b.user, 'requests'), false);
  assert.equal(reloaded.enabled(b.user, 'messages'), true);
});

test('a peer opt-out invalidates an opt-in queued against older consent', async t => {
  const b = browser(t, false);
  await b.toggle(b.requests, true);
  const peer = b.setup();
  const peerChange = b.get('notificationControls').onchange;
  const release = deferred();
  const held = navigator.locks.request(b.preferences, () => release.promise);
  b.requests.checked = true;
  peerChange({target: b.requests});
  b.setup();
  b.requests.checked = false;
  b.get('notificationControls').onchange({target: b.requests});
  release.resolve();
  await held;
  await b.idle();
  assert.equal(peer.enabled(b.user, 'requests'), false);
});

test('shift gate suppresses banners and sound before opt-in and on expiry during delivery',async t=>{
  const b=browser(t,false);
  let since=0;
  const scoped=b.setup(()=>since);
  await b.toggle(b.requests,true);
  await scoped.deliver(b.user,'requests',()=>assert.fail('inactive fetch'),()=>true);
  since=Date.now();
  const request=event('pending');
  let calls=0;
  await scoped.deliver(b.user,'requests',async()=>{if(++calls===2) since=0; return [request];},()=>true);
  assert.equal(calls,2);
  assert.equal(b.sounds.length,0);
  assert(b.get('dispatchAlert').hidden);
  since=Date.now();
  await scoped.deliver(b.user,'requests',async()=>[event('allowed')],()=>true);
  assert.equal(b.sounds.length,1);
});
test('supervisor report announcements respect shift consent, deduplicate and retain concurrent requests', async t => {
  const b = browser(t, false);
  b.user.role = 'supervisor';
  b.user.roles = ['supervisor'];
  await b.toggle(b.requests,true);
  let since = 0;
  const alerts = b.setup(() => since);
  const deliver = (...events) => alerts.deliver(b.user,'requests',async()=>events,()=>true);
  await deliver(event('report:1'));
  assert.equal(b.sounds.length,0);
  since = Date.now();
  const report = event('report:2');
  await deliver(report);
  await deliver(report);
  assert.equal(b.sounds.length,1);
  assert.equal(b.get('announceDispatchRequests').textContent,'A new report is available in the activity log.');
  await deliver(event('report:3'),event('4:123'));
  assert.match(b.get('announceDispatchRequests').textContent,/job requests and reports/);
});
