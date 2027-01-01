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
  window.addEventListener('storage',event=>{const person=currentUser();if(person&&event.key===key(person))render();});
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
