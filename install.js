// The install greeting. Explains the one route that works in the browser the visitor is using.
import {readEnvironment, classify, entryFor} from './install-policy.js';

const get = id => document.getElementById(id);
const environment = readEnvironment();
const {platform, browser} = classify(environment);

// Nothing to install here: a computer, or the installed app itself.
if (entryFor(environment, {}).action === 'open') location.replace('index.html');

const status = get('status');
const share = '<span class="glyph share" role="img" aria-label="Share"></span>';
const more = '<span class="glyph more" role="img" aria-label="More"></span>';
const add = '<span class="glyph add" aria-hidden="true"></span>';
const toggle = '<span class="glyph toggle" aria-hidden="true"></span>';

const guides = {
  safari: ['In Safari', [
    `Tap ${share} Share. If you do not see it, tap ${more} first`,
    `Scroll down and tap ${add} <b>Add to Home Screen</b>`,
    `If shown, keep ${toggle} <b>Open as Web App</b> on, then tap <b>Add</b>`,
    'Open Dispatch Hub from its new icon and sign in'
  ]],
  iosOther: ['In this browser', [
    `Open the browser's ${share} Share menu`,
    `Scroll down and tap ${add} <b>Add to Home Screen</b>. If it is missing, open this page in Safari`,
    `If shown, keep ${toggle} <b>Open as Web App</b> on, then tap <b>Add</b>`,
    'Open Dispatch Hub from its new icon and sign in'
  ]],
  chrome: ['Or from the browser menu', [
    `Tap ${more} beside the address bar`,
    `Tap ${add} <b>Install app</b>, <b>Add to Home screen</b> or <b>Install and create shortcut</b>. Choose <b>Install</b> if offered. A shortcut alone may reopen this tab`,
    'Open Dispatch Hub from its new icon and sign in'
  ]],
  androidOther: ['In this browser', [
    'Open the browser menu',
    `Tap ${add} <b>Install</b> or <b>Add to Home screen</b>. The name depends on the browser`,
    'Open Dispatch Hub from its new icon and sign in'
  ]],
  embedded: ['Open this page in your browser first', [
    'Tap <b>Copy link</b> above',
    platform === 'ios' ? 'Open Safari and paste it into the address bar' : 'Open Chrome and paste it into the address bar',
    'Follow the steps shown there'
  ]]
};
const guide = browser === 'in-app' ? guides.embedded
  : platform === 'ios' ? browser === 'safari' ? guides.safari : guides.iosOther
  : browser === 'chrome' ? guides.chrome : guides.androidOther;

document.body.dataset.platform = platform;
get('stepsTitle').textContent = guide[0];
get('steps').innerHTML = guide[1].map(step => '<li><span>' + step + '</span></li>').join('');
get('phoneTime').textContent = new Date().toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'}).replace(/\s?[AP]M/i, '');
for (const item of document.querySelectorAll('[data-platform="ios"]')) if (item !== document.body) item.hidden = platform !== 'ios';

const button = get('install');
if (browser === 'in-app') {
  button.textContent = 'Copy link';
  get('action').hidden = false;
  button.onclick = async () => {
    const link = new URL('./', location.href).href;
    try { await navigator.clipboard.writeText(link); status.textContent = 'Link copied'; }
    catch { status.textContent = link; }
  };
} else if (platform === 'android') {
  // The browser decides when installation is available, so the button appears only then.
  // Each event can be used once and only from a tap.
  let available;
  addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    available = event;
    get('action').hidden = false;
  });
  button.onclick = async () => {
    if (!available) return;
    const event = available;
    available = undefined;
    button.disabled = true;
    try {
      const {outcome} = await event.prompt() ?? await event.userChoice;
      if (outcome === 'accepted') { status.textContent = 'Installation requested. Open the icon when it appears.'; return; }
      status.textContent = 'Not installed. You can use the browser menu below instead';
    } catch {
      status.textContent = 'The browser did not open its install window. Use the browser menu below';
    } finally {
      button.disabled = false;
      if (!available) get('action').hidden = true;
    }
  };
  addEventListener('appinstalled', installed);
}

function installed() {
  get('title').textContent = 'Open Dispatch Hub from your Home Screen';
  get('lead').textContent = 'Your phone is adding the icon now. It can take a few seconds to appear. Open it there and sign in.';
  status.textContent = '';
  get('action').hidden = true;
  document.querySelector('.steps').hidden = true;
  document.body.dataset.installed = '';
  get('title').focus();
}

// Recheck on return without assuming a previous installation still exists.
addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && document.body.hasAttribute('data-installed')) location.reload();
});
