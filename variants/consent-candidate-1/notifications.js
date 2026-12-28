const types = {
  requests: 'A new job request is available.',
  messages: 'There is new activity in a job conversation.'
};
export const notificationWindowMs = 10 * 60 * 1000;

export function setupNotifications({get, currentUser}) {
  const controls = get('notificationControls');
  const status = get('notificationStatus');
  const permission = get('notificationPermission');
  const banner = get('dispatchAlert');
  const messages = {requests: get('dispatchAlertRequests'), messages: get('dispatchAlertMessages')};
  const announcements = {requests: get('announceDispatchRequests'), messages: get('announceDispatchMessages')};
  const startedAt = Date.now();
  let worker;
  let sessionRevision = 0;
  const preferenceRevisions = {requests: 0, messages: 0};
  const pending = new Map();
  const failedOptOut = new Set();
  const tag = (user, type) => 'dispatch-' + type + ':' + user.id;
  const deliveryLock = 'dispatch-notification-delivery';

  const key = user => 'dispatch-notifications:' + user.id;
  const intentKey = (user, type) => key(user) + ':' + type;
  const revocationKey = (user, type) => key(user) + ':revoked:' + type;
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
  function preference(user, type) {
    const saved = read(key(user))[type];
    const revoked = revocation(user, type);
    if (revoked === undefined) return;
    if ((saved?.revocation ?? null) === revoked) return saved;
  }
  const optedInAt = value => Number(value?.since ?? value) || 0;
  const consentId = value => value?.id ?? value;
  function optOutFailed(user, type) {
    if (failedOptOut.has(intentKey(user, type))) return true;
    try { return sessionStorage.getItem(revocationKey(user, type)) !== null; }
    catch { return false; }
  }
  function clearFailedOptOut(user, type) {
    failedOptOut.delete(intentKey(user, type));
    try { sessionStorage.removeItem(revocationKey(user, type)); }
    catch { /* The shared preference is authoritative when the tab's storage is unavailable. */ }
  }
  const enabled = (user, type) => !optOutFailed(user, type) && optedInAt(preference(user, type));
  function canReceive(user, type) {
    const roles = user?.roles || [];
    return type === 'requests' ? roles.some(role => role === 'driver' || role === 'patrol') :
      roles.some(role => role === 'post' || role === 'driver' || role === 'patrol');
  }

  function render() {
    const user = currentUser();
    for (const input of controls.querySelectorAll('input')) {
      const allowed = canReceive(user, input.value) && Boolean(navigator.locks);
      input.disabled = !allowed;
      input.checked = allowed && Boolean(enabled(user, input.value));
      if (!input.checked) clear(input.value);
    }
    const available = browserAvailable();
    permission.disabled = !user || !available || !navigator.locks || Notification.permission !== 'default';
    status.textContent = !navigator.locks ? 'This browser does not support dispatch alerts.' :
      !available ? 'In-app alerts are available. Browser alerts require a supported browser and a secure connection.' :
      Notification.permission === 'granted' ? 'Browser permission granted. Choose which alerts to receive.' :
      Notification.permission === 'denied' ? 'Browser alerts are blocked. You can change permission in browser settings. In-app alerts are available.' :
      'Choose your in-app alerts, and allow browser alerts if you want system notifications.';
  }

  controls.onchange = event => {
    const input = event.target;
    const user = currentUser();
    if (!canReceive(user, input.value) || !navigator.locks) return;
    const checked = input.checked;
    const type = input.value;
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
        failedOptOut.add(preferenceKey);
        try { sessionStorage.setItem(revocationKey(user, type), revoked); }
        catch { /* Keep suppressing alerts in this page if the tab cannot persist the failure. */ }
        render();
        status.textContent = 'This browser could not save your alert preferences.';
        // If the marker write failed, also try disabling the saved consent under its lock.
        void navigator.locks.request(key(user), () => {
          const preferences = JSON.parse(localStorage.getItem(key(user))) || {};
          preferences[type] = {since: 0, id: revoked};
          localStorage.setItem(key(user), JSON.stringify(preferences));
          clearFailedOptOut(user, type);
          if (currentUser()?.id === user.id) render();
        }).catch(() => {});
      }
      closeSystemAlert(user, type);
      return;
    }

    const revoked = revocation(user, type);
    const previous = consentId(read(key(user))[type]);
    const intent = Symbol();
    pending.set(preferenceKey, intent);
    void navigator.locks.request(key(user), () => {
      if (pending.get(preferenceKey) !== intent) return;
      let writeFailed = false;
      try {
        const activeUser = currentUser();
        if (sessionRevision !== session || activeUser?.id !== user.id || !canReceive(activeUser, type)) return;
        if (revoked === undefined) throw new Error('Alert revocation storage is unavailable');
        if (revocation(user, type) !== revoked) return;
        const preferences = JSON.parse(localStorage.getItem(key(user))) || {};
        if (consentId(preferences[type]) !== previous) return;
        preferences[type] = {since: Date.now(), id: crypto.randomUUID(), revocation: revoked};
        localStorage.setItem(key(user), JSON.stringify(preferences));
        clearFailedOptOut(user, type);
      } catch {
        writeFailed = true;
      } finally {
        pending.delete(preferenceKey);
        if (currentUser()?.id === user.id) {
          render();
          if (writeFailed) status.textContent = 'This browser could not save your alert preferences.';
        }
      }
    }).catch(() => {
      if (pending.get(preferenceKey) !== intent) return;
      pending.delete(preferenceKey);
      if (currentUser()?.id === user.id) {
        render();
        status.textContent = 'This browser could not save your alert preferences.';
      }
    });
  };

  permission.onclick = async () => {
    try { await Notification.requestPermission(); }
    catch {
      status.textContent = 'The browser could not request notification permission.';
      return;
    }
    render();
  };
  get('dismissDispatchAlert').onclick = () => {
    const hadFocus = banner.contains(document.activeElement);
    for (const type of Object.keys(types)) clear(type);
    if (hadFocus) get('screen').focus({preventScroll: true});
  };
  window.addEventListener('focus', render);
  window.addEventListener('storage', event => {
    const user = currentUser();
    if (!user || (event.key !== null && event.key !== key(user) &&
      !Object.keys(types).some(type => event.key === revocationKey(user, type)))) return;
    render();
    for (const type of Object.keys(types)) {
      if (!enabled(user, type)) closeSystemAlert(user, type);
    }
  });

  function clear(type) {
    messages[type].hidden = true;
    messages[type].textContent = '';
    announcements[type].textContent = '';
    banner.hidden = Object.values(messages).every(message => message.hidden);
  }

  function closeSystemAlert(user, type) {
    if (!user || !navigator.locks || !('serviceWorker' in navigator)) return;
    void navigator.locks.request(deliveryLock, async () => {
      const registration = await navigator.serviceWorker.getRegistration(new URL('./', document.baseURI));
      const displayed = await registration?.getNotifications({tag: tag(user, type)});
      for (const alert of displayed ?? []) alert.close();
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
    const initial = preference(user, type);
    const since = optedInAt(initial);
    if (!since) return;
    const revision = preferenceRevisions[type];
    const session = sessionRevision;
    const eligible = () => sessionRevision === session && preferenceRevisions[type] === revision &&
      !pending.has(preferenceKey) && !optOutFailed(user, type) && valid() && canReceive(user, type) &&
      consentId(preference(user, type)) === consentId(initial);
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
    if (document.hidden && browserAvailable() && Notification.permission === 'granted') {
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
        // Fall back to delivery in the app.
      }
    }
    await navigator.locks.request(deliveryLock, async () => {
      if (!eligible() || !unseen(candidates, read(storageKey)).length) return;
      const ids = new Set(candidates.map(event => event.event_id));
      const confirmed = (await fetchEvents()).filter(event => ids.has(event.event_id));
      if (!eligible()) return;
      const recent = Date.now() - notificationWindowMs;
      const seen = Object.fromEntries(Object.entries(read(storageKey)).filter(([, time]) => time >= recent));
      const fresh = unseen(confirmed, seen);
      if (!fresh.length) return;
      for (const event of fresh) seen[type + ':' + event.event_id] = Date.parse(event.occurred_at);
      try { localStorage.setItem(storageKey, JSON.stringify(seen)); }
      catch { return; }
      if (registration && document.hidden && Notification.permission === 'granted') {
        try {
          await registration.showNotification('AU Dispatch Hub', {body: types[type], tag: tag(user, type)});
          return;
        } catch {
          if (!eligible()) return;
        }
      }
      messages[type].textContent = types[type];
      messages[type].hidden = false;
      banner.hidden = false;
      announcements[type].replaceChildren(types[type]);
    });
  }

  return {render, reset, deliver, enabled: (user, type) =>
    Boolean(navigator.locks && canReceive(user, type) && enabled(user, type))};
}
