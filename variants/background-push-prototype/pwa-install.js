export function setupPwaInstall(get, openHelp) {
  const controls = get('mobileInstall');
  const button = get('installDispatchHub');
  const installedStatus = get('installedDispatchHub');
  const feedback = get('installFeedback');
  const modes = matchMedia('(display-mode: standalone), (display-mode: fullscreen), (display-mode: minimal-ui)');
  const agent = navigator.userAgent;
  const apple = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);
  const android = /Android/.test(agent) || navigator.userAgentData?.platform === 'Android';
  const mobile = apple || android || navigator.userAgentData?.mobile === true;
  const platform = apple ? 'iphone' : android ? 'android' : undefined;
  let pendingPrompt;
  let installed = false;

  function render() {
    const inApp = modes.matches || navigator.standalone === true;
    controls.hidden = !mobile;
    button.hidden = inApp || installed;
    installedStatus.hidden = !inApp;
  }

  window.addEventListener('beforeinstallprompt', event => {
    if (!mobile || apple || typeof event.prompt !== 'function') return;
    event.preventDefault();
    pendingPrompt = event;
  });
  window.addEventListener('appinstalled', () => {
    if (!mobile) return;
    pendingPrompt = undefined;
    installed = true;
    feedback.textContent = 'Dispatch Hub was installed. Open it from your Home Screen.';
    const hadFocus = document.activeElement === button;
    render();
    if (hadFocus) get('setupTitle').focus();
  });
  modes.addEventListener('change', render);

  button.onclick = async () => {
    if (!mobile || button.hidden || button.disabled || !button.closest('dialog')?.open) return;
    feedback.textContent = '';
    const prompt = pendingPrompt;
    pendingPrompt = undefined;
    if (!prompt) {
      openHelp(platform, button);
      return;
    }
    button.disabled = true;
    try {
      const result = await prompt.prompt() ?? await prompt.userChoice;
      if (!installed) {
        feedback.textContent = result?.outcome === 'accepted'
          ? 'Installation was accepted in your browser. Look for Dispatch Hub on your Home Screen.'
          : '';
      }
    } catch {
      if (button.getClientRects().length && !installed) openHelp(platform, button);
    } finally {
      button.disabled = false;
    }
  };
  render();
}
