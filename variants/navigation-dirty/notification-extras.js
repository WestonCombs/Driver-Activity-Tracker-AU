import {canReceive} from './notifications.js';

export function badgeText(count) { return count > 20 ? '20+' : String(count || ''); }

export function setupUnreadBadge(get) {
  const badge = get('messengerUnreadBadge');
  const button = get('messengerLaunch');
  let previous = null;
  return {
    set(value) {
      const count = Number(value);
      if (!Number.isSafeInteger(count) || count < 0) return;
      badge.hidden = !count;
      badge.textContent = badgeText(count);
      button.setAttribute('aria-label', count ? `Open messages, ${count} unread Communicate ${count === 1 ? 'message' : 'messages'}` : 'Open messages');
      if (previous !== null && count > previous) {
        badge.classList.remove('pulse');
        void badge.offsetWidth;
        badge.classList.add('pulse');
      }
      previous = count;
    },
    reset() {
      previous = null;
      badge.hidden = true;
      badge.textContent = '';
      badge.classList.remove('pulse');
      button.setAttribute('aria-label', 'Open messages');
    }
  };
}

export function setupAlertSound({get, currentUser}) {
  const input = get('notificationSound');
  let context;
  const key = user => `dispatch-alert-sound:${user.id}`;
  function enabled(user) {
    try { return Boolean(user && localStorage.getItem(key(user)) === '1'); }
    catch { return false; }
  }
  function render() {
    input.checked = enabled(currentUser());
    input.disabled = !currentUser() || !(window.AudioContext || window.webkitAudioContext);
  }
  function unlock() {
    if (!enabled(currentUser())) return;
    const Constructor = window.AudioContext || window.webkitAudioContext;
    if (!Constructor) return;
    try {
      context ??= new Constructor();
      if (context.state !== 'running') void context.resume().catch(() => {});
    } catch { /* Audio is optional; never interrupt notification delivery. */ }
  }
  input.onchange = () => {
    const user = currentUser();
    if (!user) return;
    try { localStorage.setItem(key(user), input.checked ? '1' : '0'); }
    catch { /* Fail closed if preferences cannot be saved. */ }
    render();
    unlock();
  };
  window.addEventListener('pointerdown', unlock, {passive: true});
  window.addEventListener('keydown', unlock);
  return {render, play(user) {
    if (currentUser()?.id !== user.id || !enabled(user) || context?.state !== 'running') return;
    try {
      const tone = context.createOscillator();
      const gain = context.createGain();
      const now = context.currentTime;
      tone.frequency.value = 760;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(.08, now + .025);
      gain.gain.exponentialRampToValueAtTime(.001, now + .19);
      tone.connect(gain).connect(context.destination);
      tone.start(now); tone.stop(now + .2);
    } catch { /* Keep the alert visible even if audio fails. */ }
  }};
}

export function setupBackgroundPush({get, currentUser, rpc, publicKey}) {
  const requests = get('pushRequests'), messages = get('pushMessages');
  const save = get('pushSave'), disable = get('pushDisable'), status = get('pushStatus');
  let registration, busy = false, active = false, ready = false, revision = 0;
  const supported = () => typeof isSecureContext !== 'undefined' && isSecureContext &&
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const current = user => user && currentUser()?.session_id === user.session_id;
  const call = async (name, args) => {
    const {data, error} = await rpc(name, args);
    if (error) throw new Error('Background notification settings could not be saved or checked.');
    return data;
  };
  function update() {
    const user = currentUser();
    requests.disabled = busy || !ready || !canReceive(user, 'requests');
    messages.disabled = busy || !ready || !canReceive(user, 'messages');
    save.disabled = busy || !ready || (!requests.checked && !messages.checked);
    disable.disabled = busy || !registration || !user;
    save.textContent = active ? 'Save background notification settings' : 'Enable background notifications';
  }
  async function render() {
    if (busy) return;
    const user = currentUser(), run = ++revision;
    ready = false; active = false;
    requests.checked = messages.checked = false;
    update();
    if (!user) return;
    if (!supported() || !publicKey) {
      status.textContent = !publicKey ? 'Background notifications are not configured yet.' : 'Background notifications are unavailable on this browser/device.';
      return;
    }
    status.textContent = 'Checking background notification settings…';
    try {
      let reg = await navigator.serviceWorker.register('./notification-worker.js');
      if (!reg.active && (reg.installing || reg.waiting)) {
        let timeout;
        try { reg = await Promise.race([navigator.serviceWorker.ready,
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Worker not ready')), 5000); })]); }
        finally { clearTimeout(timeout); }
      }
      if (!current(user) || run !== revision) return;
      registration = reg;
      const subscription = await reg.pushManager.getSubscription();
      const saved = subscription ? await call('dispatch_push_preferences', {p_endpoint: subscription.endpoint}) : null;
      if (!current(user) || run !== revision) return;
      active = Boolean(saved?.requests || saved?.messages);
      requests.checked = Boolean(saved?.requests) && canReceive(user, 'requests');
      messages.checked = Boolean(saved?.messages) && canReceive(user, 'messages');
      ready = Notification.permission !== 'denied';
      status.textContent = !ready ? 'Notification permission is blocked. Change it in browser settings.' :
        active ? 'Background notifications are enabled on this device.' : 'Background notifications are off on this device.';
    } catch { if (current(user) && run === revision) status.textContent = 'Could not verify background notifications. Try reopening Settings.'; }
    finally { if (run === revision) update(); }
  }
  requests.onchange = messages.onchange = update;
  save.onclick = async () => {
    const user = currentUser();
    if (!ready || busy || !registration || !user) return;
    const selected = {requests: requests.checked && canReceive(user, 'requests'), messages: messages.checked && canReceive(user, 'messages')};
    if (!selected.requests && !selected.messages) return;
    busy = true; update();
    let created;
    try {
      if (await Notification.requestPermission() !== 'granted') throw new Error('Notification permission was not granted.');
      if (!current(user)) return;
      let sub = await registration.pushManager.getSubscription();
      if (!sub) {
        sub = created = await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: publicKey});
      }
      if (!current(user)) throw new Error('Account changed.');
      await call('save_dispatch_push', {p_subscription: sub.toJSON(), p_session: user.session_id,
        p_requests: selected.requests, p_messages: selected.messages});
      if (!current(user)) throw new Error('Account changed.');
      active = true;
      status.textContent = 'Background notifications are enabled on this device.';
    } catch (error) {
      if (created) await created.unsubscribe().catch(() => {});
      if (current(user)) status.textContent = `${error.message} If this device already has a subscription, turn off background notifications and try again.`;
    } finally { busy = false; if (current(user)) update(); else if (currentUser()) void render(); }
  };
  async function turnOff(user = currentUser()) {
    if (!user || !('serviceWorker' in navigator)) return true;
    const reg = registration ?? await navigator.serviceWorker.getRegistration(new URL('./', document.baseURI));
    if (!reg?.pushManager) return true;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return true;
    // Revoke both the delivery endpoint and server consent. Either success prevents future delivery.
    const outcomes = await Promise.allSettled([
      sub.unsubscribe(), call('remove_dispatch_push', {p_endpoint: sub.endpoint, p_session: user.session_id})
    ]);
    return (outcomes[0].status === 'fulfilled' && outcomes[0].value === true) ||
      (outcomes[1].status === 'fulfilled' && outcomes[1].value === true);
  }
  disable.onclick = async () => {
    const user = currentUser();
    if (busy || !user) return;
    busy = true; update();
    try {
      if (!await turnOff(user)) throw new Error('Could not turn off background notifications. Revoke permission in your browser settings and try again.');
      active = false; requests.checked = messages.checked = false;
      if (current(user)) status.textContent = 'Background notifications are off on this device.';
    } catch (error) { if (current(user)) status.textContent = error.message; }
    finally { busy = false; if (current(user)) update(); else if (currentUser()) void render(); }
  };
  return {render, turnOff, reset() { ++revision; active = ready = false; update(); }};
}
