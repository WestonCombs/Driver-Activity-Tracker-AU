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
  function read(name) {
    try { return JSON.parse(localStorage.getItem(name)) || {}; }
    catch { return {}; }
  }
  function browserAvailable() {
    return isSecureContext && 'Notification' in window && 'serviceWorker' in navigator;
  }
  const preference = (user, type) => read(key(user))[type];
  const optedInAt = value => Number(value?.since ?? value) || 0;
  const consentId = value => value?.id ?? value;
  const enabled = (user, type) => optedInAt(preference(user, type));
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
      input.checked = allowed && !failedOptOut.has(intentKey(user, input.value)) && Boolean(enabled(user, input.value));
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
    const intent = Symbol();
    pending.set(preferenceKey, intent);
    if (!checked) {
      clear(type);
      closeSystemAlert(user, type);
    }
    void navigator.locks.request(key(user), () => {
      if (pending.get(preferenceKey) !== intent) return;
      try {
        // A queued opt-out belongs to the account even if the session ends before the write.
        if (checked && (sessionRevision !== session || currentUser()?.id !== user.id)) return;
        const preferences = read(key(user));
        preferences[type] = checked ? {since: Date.now(), id: crypto.randomUUID()} : 0;
        localStorage.setItem(key(user), JSON.stringify(preferences));
        failedOptOut.delete(preferenceKey);
      } catch {
        if (!checked) failedOptOut.add(preferenceKey);
        if (currentUser()?.id === user.id) {
          render();
          status.textContent = 'This browser could not save your alert preferences.';
        }
      } finally {
        pending.delete(preferenceKey);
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
    if (!user || (event.key !== key(user) && event.key !== null)) return;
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
    if (!navigator.locks || pending.has(preferenceKey) || failedOptOut.has(preferenceKey)) return;
    const initial = preference(user, type);
    const since = optedInAt(initial);
    if (!since) return;
    const revision = preferenceRevisions[type];
    const session = sessionRevision;
    const eligible = () => sessionRevision === session && preferenceRevisions[type] === revision &&
      !pending.has(preferenceKey) && !failedOptOut.has(preferenceKey) && valid() && canReceive(user, type) &&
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
    Boolean(navigator.locks && canReceive(user, type) && !failedOptOut.has(intentKey(user, type)) && enabled(user, type))};
}
