// Starts Dispatch Hub, or sends a phone browser to the install page first.
// The operational module is only imported when the entry policy allows it.
import {readEnvironment, entryFor} from './install-policy.js';

const decision = entryFor(readEnvironment(), location);
if (decision.action === 'install') location.replace('install.html');
else {
  if (decision.reason === 'account-link') {
    document.documentElement.dataset.accountOnly = '';
    for (const link of document.querySelectorAll('.access-secondary[href="?"]')) {
      link.textContent = 'Back to installation';
      link.href = 'install.html';
    }
    document.querySelector('#resetComplete p').textContent = 'Sign in with your new password from your browser or Home Screen.';
  }
  await import('./shell.js');
  try {
    await import('./app.js');
  } catch (error) {
    const notice = document.createElement('p');
    notice.textContent = 'Dispatch Hub could not start. Check the connection and app configuration, then reload.';
    document.body.replaceChildren(notice);
    document.documentElement.removeAttribute('data-boot');
    throw error;
  }
  document.documentElement.removeAttribute('data-boot');
}
