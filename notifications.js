const types = {
  requests: 'A new job request is available.',
  messages: 'There is new activity in a job conversation.'
};
export function canReceive(user, type) {
  if (user?.role === 'supervisor') return type === 'requests' || type === 'messages';
  if (type === 'requests' && user?.role === 'admin' && user.managerControls === false) return false;
  if (type==='requests' && user?.role==='post' && user.hasPatrolBuilding===false) return false;
  const roles = user?.roles || [];
  return type === 'requests' ? roles.some(role => role === 'driver' || role === 'patrol') :
    roles.some(role => ['post', 'driver', 'patrol', 'supervisor'].includes(role));
}
export const notificationWindowMs = 10 * 60 * 1000;

export function setupNotifications({get, shiftSince, currentUser, playSound = () => {}}) {
  const controls = get('notificationControls');
  const status = get('notificationStatus');
  const reportList=get('dispatchReports');
  const banner = get('dispatchAlert');
  const messages = {requests: get('dispatchAlertRequests'), messages: get('dispatchAlertMessages')};
  const announcements = {requests: get('announceDispatchRequests'), messages: get('announceDispatchMessages')};
  const startedAt = Date.now();
  let worker;
  let sessionRevision = 0;
  const preferenceRevisions = {requests: 0, messages: 0};
  const pending = new Map();
  const failedOptOut = new Map();
  const fallbackRevocations = new Map();
  const fallbackReads = new Map();
  let fallbackStorage;
  let fallbackAccessDenied = false;
  try { fallbackStorage = window.indexedDB; }
  catch { fallbackAccessDenied = true; }
  let database;
  let channel;
  try { if (window.BroadcastChannel) channel = new window.BroadcastChannel('dispatch-alert-revocations'); }
  catch { /* Storage checks still apply if cross-tab messaging is unavailable. */ }
  const tag = (user, type) => 'dispatch-' + type + ':' + user.id;
  const deliveryLock = 'dispatch-notification-delivery';

  const key = user => 'dispatch-notifications:' + user.id;
  const intentKey = (user, type) => key(user) + ':' + type;
  const revocationKey = (user, type) => key(user) + ':revoked:' + type;
  const guardKey = (user, type) => revocationKey(user, type) + ':write';
  const unsavedWarning = 'This browser could not confirm that your opt-out was saved. Affected alerts are paused in this tab.';

  function fallbackRecord(name, token) {
    database ??= new Promise((resolve, reject) => {
      const request = fallbackStorage.open('dispatch-alert-consent', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('revocations');
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Alert consent storage is blocked'));
    }).catch(() => {
      database = undefined;
    });
    return database.then(db => new Promise((resolve, reject) => {
      if (!db) return reject(new Error('Alert consent storage is unavailable'));
      const transaction = db.transaction('revocations', token ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('revocations');
      const request = token ? store.put(token, name) : store.get(name);
      transaction.oncomplete = () => resolve(token ?? request.result ?? null);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    }));
  }

  async function lookupFallback(user, type) {
    if (!fallbackStorage) return fallbackAccessDenied ? undefined : null;
    const name = intentKey(user, type);
    const token = await fallbackRecord(name).catch(() => undefined);
    const previous = fallbackRevocations.get(name);
    fallbackRevocations.set(name, token);
    if (token) {
      clearFailedOptOut(user, type, token);
      if (previous !== token && !enabled(user, type)) closeSystemAlert(user, type);
    }
    return token;
  }

  function refreshFallback(user) {
    if (!user || !fallbackStorage) return;
    const reads = [];
    for (const type of Object.keys(types)) {
      if (!canReceive(user, type)) continue;
      const name = intentKey(user, type);
      if (!fallbackReads.has(name)) {
        const refresh = lookupFallback(user, type).finally(() => {
          fallbackReads.delete(name);
          if (currentUser()?.id === user.id) render();
        });
        fallbackReads.set(name, refresh);
      }
      reads.push(fallbackReads.get(name));
    }
    return Promise.all(reads);
  }
  function read(name) {
    try { return JSON.parse(localStorage.getItem(name)) || {}; }
    catch { return {}; }
  }
  function browserAvailable() {
    return isSecureContext && 'Notification' in window && 'serviceWorker' in navigator;
  }
  function revocation(user, type) {
    try { return localStorage.getItem(revocationKey(user, type)); }
    catch { return undefined; }
  }
  function preference(user, type, fallback) {
    const saved = read(key(user))[type];
    const revoked = revocation(user, type);
    if (revoked === undefined || fallback === undefined) return;
    if ((saved?.revocation ?? null) === revoked && (saved?.fallbackRevocation ?? null) === fallback) return saved;
  }
  const optedInAt = value => Number(value?.since ?? value) || 0;
  const consentId = value => value?.id ?? value;
  function unsavedToken(user, type) {
    const token = failedOptOut.get(intentKey(user, type));
    if (token) return token;
    try { return sessionStorage.getItem(revocationKey(user, type)); }
    catch { return null; }
  }
  const optOutFailed = (user, type) => Boolean(unsavedToken(user, type));
  function clearFailedOptOut(user, type, token) {
    const name = intentKey(user, type);
    if (!token || failedOptOut.get(name) === token) failedOptOut.delete(name);
    try {
      const name = revocationKey(user, type);
      if (!token || sessionStorage.getItem(name) === token) sessionStorage.removeItem(name);
    }
    catch { /* The shared preference is authoritative when the tab's storage is unavailable. */ }
  }
  const cachedFallback = (user, type) =>
    fallbackStorage || fallbackAccessDenied ? fallbackRevocations.get(intentKey(user, type)) : null;
  function enabled(user, type) {
    return !optOutFailed(user, type) && optedInAt(preference(user, type, cachedFallback(user, type)));
  }
  const hasUnsavedOptOut = user => user && Object.keys(types).some(type => optOutFailed(user, type));

  function render() {
    const user = currentUser();
    for (const input of controls.querySelectorAll('input')) {
      const allowed = canReceive(user, input.value) && Boolean(navigator.locks);
      input.disabled = !allowed || (Boolean(fallbackStorage) && !fallbackRevocations.has(intentKey(user, input.value)));
      input.checked = allowed && Boolean(enabled(user, input.value));
      if (!input.checked) clear(input.value);
    }
    const available = browserAvailable();
    status.textContent = hasUnsavedOptOut(user) ? unsavedWarning :
      user && (fallbackAccessDenied || Object.keys(types).some(type => fallbackRevocations.has(intentKey(user, type)) &&
        cachedFallback(user, type) === undefined)) ? 'Alert preferences could not be verified. Alerts are paused in this tab.' :
      !navigator.locks ? 'This browser does not support dispatch alerts.' :
      !available ? 'In-app alerts are available. Browser alerts require a supported browser and a secure connection.' :
      Notification.permission === 'granted' ? 'Browser permission granted. Choose which alerts to receive.' :
      Notification.permission === 'denied' ? 'Browser alerts are blocked. You can change permission in browser settings. In-app alerts are available.' :
      'Browser permission alone does not enable shift alerts.';
  }

  function sync() {
    const ready = refreshFallback(currentUser());
    render();
    return ready;
  }

  async function verifiedFallback(user, type) {
    return navigator.locks.request(guardKey(user, type), {ifAvailable: true, mode: 'shared'}, lock => {
      if (lock) return lookupFallback(user, type);
    }).catch(() => undefined);
  }

  function announce(user, type, token, saved) {
    try { channel?.postMessage({id: user.id, type, token, saved}); }
    catch { /* The Web Lock and durable storage checks are independent of this signal. */ }
  }

  function recoverOptOut(user, type, token) {
    const name = intentKey(user, type);
    failedOptOut.set(name, token);
    try { sessionStorage.setItem(revocationKey(user, type), token); }
    catch { /* Keep the current page paused even without session storage. */ }
    announce(user, type, token, false);
    render();

    void navigator.locks.request(guardKey(user, type), async () => {
      try {
        if (!fallbackStorage) throw new Error('Backup storage is unavailable');
        await fallbackRecord(name, token);
        fallbackRevocations.set(name, token);
      } catch {
        await navigator.locks.request(key(user), () => {
          const preferences = JSON.parse(localStorage.getItem(key(user))) || {};
          preferences[type] = {since: 0, id: token};
          localStorage.setItem(key(user), JSON.stringify(preferences));
        });
      }
      clearFailedOptOut(user, type, token);
      announce(user, type, token, true);
      if (currentUser()?.id === user.id) sync();
    }).catch(() => {});
  }

  async function set(user,type,checked) {
    if (!user || user !== currentUser()) return false;
    if (!canReceive(user,type) || !navigator.locks) return false;

    ++preferenceRevisions[type];
    const session = sessionRevision;
    const preferenceKey = intentKey(user, type);
    if (!checked) {
      pending.delete(preferenceKey);
      const revoked = crypto.randomUUID();
      try {
        // Publish before waiting for a lock. Older consent cannot match this marker.
        localStorage.setItem(revocationKey(user, type), revoked);
        clearFailedOptOut(user, type);
        render();
      } catch {
        recoverOptOut(user, type, revoked);
      }
      closeSystemAlert(user, type);
      return !enabled(user,type) && !optOutFailed(user,type);
    }

    const revoked = revocation(user, type);
    const fallback = cachedFallback(user, type);
    const unsaved = unsavedToken(user, type);
    const previous = consentId(read(key(user))[type]);
    const intent = Symbol();
    pending.set(preferenceKey, intent);
    await navigator.locks.request(key(user), async () => {
      if (pending.get(preferenceKey) !== intent) return;
      let writeFailed = false;
      try {
        const confirmed = await verifiedFallback(user, type);
        if (confirmed === undefined) throw new Error('Alert revocation storage is unavailable');
        if (confirmed !== fallback || pending.get(preferenceKey) !== intent) return;
        const activeUser = currentUser();
        if (sessionRevision !== session || activeUser?.id !== user.id || !canReceive(activeUser, type)) return;
        if (revoked === undefined) throw new Error('Alert revocation storage is unavailable');
        if (revocation(user, type) !== revoked) return;
        const preferences = JSON.parse(localStorage.getItem(key(user))) || {};
        if (consentId(preferences[type]) !== previous) return;
        preferences[type] = {since: Date.now(), id: crypto.randomUUID(), revocation: revoked, fallbackRevocation: fallback};
        localStorage.setItem(key(user), JSON.stringify(preferences));
        clearFailedOptOut(user, type);
        if (unsaved) announce(user, type, unsaved, true);
      } catch {
        writeFailed = true;
      } finally {
        if (pending.get(preferenceKey) === intent) pending.delete(preferenceKey);
        if (currentUser()?.id === user.id) {
          render();
          if (writeFailed && !hasUnsavedOptOut(user)) status.textContent = 'This browser could not save your alert preferences.';
        }
      }
    }).catch(() => {
      if (pending.get(preferenceKey) !== intent) return;
      pending.delete(preferenceKey);
      if (currentUser()?.id === user.id) {
        render();
        if (!hasUnsavedOptOut(user)) status.textContent = 'This browser could not save your alert preferences.';
      }
    });
    return user===currentUser() && Boolean(enabled(user,type));
  }
  controls.onchange = async ({target}) => {
    const ok=await set(currentUser(),target.value,target.checked);
    if (ok) controls.dispatchEvent?.(new Event('preferencesaved'));
    else if(!hasUnsavedOptOut(currentUser())) status.textContent='Changes not saved. Check your connection and try again.';
  };

  get('dismissDispatchAlert').onclick = () => {
    const hadFocus = banner.contains(document.activeElement);
    for (const type of Object.keys(types)) clear(type);
    if (hadFocus) get('screen').focus({preventScroll: true});
  };
  if (channel) channel.onmessage = ({data}) => {
    if (typeof data?.id !== 'string' || !Object.hasOwn(types, data.type) || typeof data.token !== 'string') return;
    const user = {id: data.id};
    const {type, token} = data;
    const name = intentKey(user, type);
    if (data.saved === true) {
      fallbackRevocations.delete(name);
      clearFailedOptOut(user, type, token);
    } else {
      failedOptOut.set(name, token);
      pending.delete(name);
      closeSystemAlert(user, type);
    }
    if (currentUser()?.id === user.id) sync();
  };
  window.addEventListener('focus', sync);
  window.addEventListener('storage', event => {
    const user = currentUser();
    if (!user || (event.key !== null && event.key !== key(user) &&
      !Object.keys(types).some(type => event.key === revocationKey(user, type)))) return;
    sync();
    for (const type of Object.keys(types)) {
      if (!enabled(user, type)) closeSystemAlert(user, type);
    }
  });

  function clear(type) {
    messages[type].hidden = true;
    messages[type].textContent = '';
    announcements[type].textContent = '';
    if(type==='requests'&&reportList){
      reportList.textContent='';
      reportList.hidden=true;
    }
    banner.hidden = Object.values(messages).every(message => message.hidden)&&reportList?.hidden!==false;
  }

  function closeSystemAlert(user, type) {
    if (!user || !navigator.locks || !('serviceWorker' in navigator)) return;
    void navigator.locks.request(deliveryLock, async () => {
      const registration = await navigator.serviceWorker.getRegistration(new URL('./', document.baseURI));
      const prefix=tag(user,type);
      const displayed=await registration?.getNotifications({});
      for (const alert of displayed ?? []) {
        if (alert.tag===prefix || alert.tag?.startsWith(prefix+':')) alert.close();
      }
    }).catch(() => {});
  }

  function reset(user) {
    sessionRevision++;
    for (const type of Object.keys(types)) {
      clear(type);
      closeSystemAlert(user, type);
    }
  }

  async function deliver(user, type, fetchEvents, valid) {
    const preferenceKey = intentKey(user, type);
    if (!navigator.locks || pending.has(preferenceKey) || optOutFailed(user, type)) return;
    const revision = preferenceRevisions[type];
    const session = sessionRevision;
    const fallback = await verifiedFallback(user, type);
    const initial = preference(user, type, fallback);
    const shift = shiftSince?.();
    if (shiftSince && !shift) return;
    const since = Math.max(optedInAt(initial), shift || 0);
    if (!optedInAt(initial)) return;
    if (!since) return;
    const eligible = () => (!shiftSince || shiftSince() === shift) && sessionRevision === session && preferenceRevisions[type] === revision &&
      !pending.has(preferenceKey) && !optOutFailed(user, type) && valid() && canReceive(user, type) &&
      consentId(preference(user, type, cachedFallback(user, type))) === consentId(initial);
    if (!eligible()) return;
    const storageKey = key(user) + ':seen';
    const unseen = (events, seen) => {
      const now = Date.now();
      const cutoff = Math.max(startedAt, since, now - notificationWindowMs);
      return events.filter(event => {
        const occurred = Date.parse(event.occurred_at);
        return occurred >= cutoff && occurred <= now && !seen[type + ':' + event.event_id];
      });
    };
    const candidates = unseen(await fetchEvents(), read(storageKey));
    if (!candidates.length || !eligible()) return;

    let registration;
    if (!shiftSince && document.hidden && browserAvailable() && Notification.permission === 'granted') {
      try {
        worker ??= navigator.serviceWorker.register('./notification-worker.js').catch(error => {
          worker = undefined;
          throw error;
        });
        let timeout;
        try {
          registration = await Promise.race([worker.then(() => navigator.serviceWorker.ready),
            new Promise(resolve => { timeout = setTimeout(resolve, 3000); })]);
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        // A visible tab can still deliver in the app.
      }
    }
    await navigator.locks.request(deliveryLock, async () => {
      if (!eligible() || !unseen(candidates, read(storageKey)).length) return;
      const ids = new Set(candidates.map(event => event.event_id));
      const confirmed = (await fetchEvents()).filter(event => ids.has(event.event_id));
      if (await verifiedFallback(user, type) !== fallback) return;
      if (!eligible()) return;
      const recent = Date.now() - notificationWindowMs;
      const seen = Object.fromEntries(Object.entries(read(storageKey)).filter(([, time]) => time >= recent));
      const fresh = unseen(confirmed, seen);
      if (!fresh.length) return;
      const reports = type === 'requests' ? fresh.filter(e => String(e.event_id).startsWith('report:')).length : 0;
      const describe=e=>e.radio?.title && e.radio?.body ? e.radio.title+'\n'+e.radio.body : '';
      const detailed=fresh.map(describe).filter(Boolean).join('\n');
      const body = detailed || (reports === 0 ? types[type] : reports === fresh.length
        ? 'A new report is available in the activity log.' : 'New job requests and reports are available.');
      const systemAlert = document.hidden && registration && Notification.permission === 'granted';
      // Leave the event unseen for any tab that can display it.
      if (document.hidden && !systemAlert) return;
      for (const event of fresh) seen[type + ':' + event.event_id] = Date.parse(event.occurred_at);
      try { localStorage.setItem(storageKey, JSON.stringify(seen)); }
      catch { return; }
      if (systemAlert) {
        try {
          await registration.showNotification('AU Dispatch Hub', {body, tag: tag(user, type)});
          return;
        } catch {
          if (document.hidden || !eligible()) {
            for (const event of fresh) delete seen[type + ':' + event.event_id];
            try { localStorage.setItem(storageKey, JSON.stringify(seen)); }
            catch { /* Keep the existing record if storage becomes unavailable. */ }
            return;
          }
        }
      }
      const navigate=detail=>window.dispatchEvent(new CustomEvent('dispatch-alert',{detail}));
      if(reports&&reportList?.append){
        for(const report of fresh.filter(e=>type==='requests' && String(e.event_id).startsWith('report:'))){
          const button=document.createElement('button');
          button.className='alert-link';
          button.textContent=describe(report)||'A new report is available in the activity log.';
          button.onclick=()=>navigate('reports');
          reportList.append(button);
        }
        reportList.hidden=false;
      }
      if(reports<fresh.length||!reportList?.append){
        messages[type].onclick=()=>navigate(type);
        messages[type].textContent=reportList?.append?(fresh.filter(e=>!String(e.event_id).startsWith('report:')).map(describe).filter(Boolean).join('\n')||types[type]):body;
        messages[type].hidden=false;
      }
      banner.hidden = false;
      announcements[type].replaceChildren(body);
      playSound(user);
    });
  }

  return {set,render: sync, reset, deliver, enabled(user, type) {
    if (!navigator.locks || !canReceive(user, type)) return false;
    if (fallbackStorage && !fallbackRevocations.has(intentKey(user, type))) refreshFallback(user);
    return Boolean(enabled(user, type));
  }};
}
