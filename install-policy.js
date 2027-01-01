// Decides whether a visit opens Dispatch Hub or the install page. Pure functions, no side effects.
// This is a workflow rule, not access control: a browser can misreport every signal below.
// Sign-in, account approval and the server's row rules remain the only protection for data.

/** Collects the browser's own signals. */
export function readEnvironment(view = window) {
  const {navigator} = view;
  const mode = name => view.matchMedia('(display-mode: ' + name + ')').matches;
  return {
    userAgent: navigator.userAgent,
    platformHint: navigator.userAgentData?.platform,
    touchPoints: navigator.maxTouchPoints || 0,
    installed: ['standalone', 'minimal-ui'].some(mode) || navigator.standalone === true
  };
}

/** Names the platform and browser family. iPadOS reports a Mac, so touch points tell them apart. */
export function classify({userAgent = '', platformHint, touchPoints = 0}) {
  const apple = /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
  const android = !apple && (/Android/.test(userAgent) || platformHint === 'Android');
  const platform = apple ? 'ios' : android ? 'android' : 'desktop';
  // In-app browsers (mail, social and chat apps) usually cannot add to the Home Screen.
  const embedded = /FBAN|FBAV|Instagram|Line\/|MicroMessenger|GSA\/|; wv\)/.test(userAgent) ||
    (apple && !/Safari\//.test(userAgent));
  const browser = embedded ? 'in-app'
    : apple ? /CriOS/.test(userAgent) ? 'chrome' : /EdgiOS/.test(userAgent) ? 'edge' : /FxiOS/.test(userAgent) ? 'firefox' : 'safari'
    : /Firefox\//.test(userAgent) ? 'firefox' : /SamsungBrowser/.test(userAgent) ? 'samsung' : /EdgA?\//.test(userAgent) ? 'edge' : 'chrome';
  return {platform, browser};
}

// Account links arrive by email and always open in a browser, never in an installed iPhone app.
// Blocking them would leave a phone-only user unable to reset a password.
export function isAccountLink({search = '', hash = ''} = {}) {
  return new URLSearchParams(search).get('page') === 'forgot-password' ||
    new URLSearchParams(hash.replace(/^#/, '')).has('recovery_token');
}

export function entryFor(environment, url) {
  const {platform, browser} = classify(environment);
  if (platform === 'desktop') return {action: 'open', reason: 'desktop', platform, browser};
  if (environment.installed) return {action: 'open', reason: 'installed', platform, browser};
  if (isAccountLink(url)) return {action: 'open', reason: 'account-link', platform, browser};
  // Let the existing Supabase client handle callback URLs in place.
  // No credentials are moved to the install page. Server approval still applies.
  const query = new URLSearchParams(url.search || '');
  const fragment = new URLSearchParams((url.hash || '').replace(/^#/, ''));
  if (fragment.has('access_token') || fragment.has('error') || query.has('code') || query.has('error'))
    return {action: 'open', reason: 'auth-callback', platform, browser};
  if(platform==='android' && ['reports','requests','messages','assignment'].includes(query.get('alert'))) return {action:'open', reason:'notification', platform, browser};
  if (query.get('browser') === '1') return {action: 'open', reason: 'browser', platform, browser};
  return {action: 'install', reason: 'phone-browser', platform, browser};
}
