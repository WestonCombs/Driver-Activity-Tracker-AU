export function setupPwaInstall(get, openHelp) {
  const controls = get('mobileInstall');
  const button = get('installDispatchHub');
  const installedStatus = get('installedDispatchHub');
  const feedback = get('installFeedback');
  const standalone = matchMedia('(display-mode: standalone)');
  const manifestUrl = document.querySelector('link[rel=manifest]')?.href;
  const agent = navigator.userAgent;
  const apple = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1);
  const android = /Android/.test(agent) || navigator.userAgentData?.platform === 'Android';
  const mobile = apple || android || navigator.userAgentData?.mobile === true;
  const platform = apple ? 'iphone' : android ? 'android' : undefined;
  let pendingPrompt;
  let installationReported = false;
  let relatedInstall = false;
  let detectionRun = 0;

  const inApp = () => standalone.matches || navigator.standalone === true;

  function render() {
    const installed = inApp() || relatedInstall || installationReported;
    const hadFocus = document.activeElement === button;
    controls.hidden = !mobile;
    button.hidden = installed;
    installedStatus.hidden = !installed;
    installedStatus.textContent = inApp() ? 'Dispatch Hub is open as an app.'
      : relatedInstall ? 'This browser found Dispatch Hub installed.'
        : installationReported ? 'Your browser accepted the installation. Open Dispatch Hub from your Home Screen when it appears.' : '';
    if (installed) pendingPrompt = undefined;
    if (installed && hadFocus) get('setupTitle').focus();
  }

  async function detectRelatedInstall() {
    if (!mobile || inApp() || !manifestUrl || typeof navigator.getInstalledRelatedApps !== 'function') return;
    const run = ++detectionRun;
    try {
      const apps = await navigator.getInstalledRelatedApps();
      if (run !== detectionRun || !Array.isArray(apps)) return;
      relatedInstall = apps.some(app => {
        if (app?.platform !== 'webapp' || typeof app.url !== 'string' || !app.url) return false;
        try { return new URL(app.url, manifestUrl).href === manifestUrl; }
        catch { return false; }
      });
      render();
    } catch {
      // A failed lookup supplies no installation signal.
    }
  }

  window.addEventListener('beforeinstallprompt', event => {
    if (!mobile || apple || typeof event.prompt !== 'function') return;
    event.preventDefault();
    if (!button.hidden) pendingPrompt = event;
  });
  window.addEventListener('appinstalled', () => {
    if (!mobile) return;
    installationReported = true;
    feedback.textContent = '';
    render();
  });
  standalone.addEventListener('change', render);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void detectRelatedInstall();
  });

  button.onclick = async () => {
    if (!mobile || button.hidden || button.disabled || !button.closest('dialog')?.open) return;
    feedback.textContent = '';
    const prompt = pendingPrompt;
    pendingPrompt = undefined;
    if (!prompt) {
      openHelp(platform, button);
      if (!platform) feedback.textContent = 'Choose the iPhone or Android guide below to install manually.';
      return;
    }
    button.disabled = true;
    try {
      const result = await prompt.prompt() ?? await prompt.userChoice;
      if (!button.hidden) {
        feedback.textContent = result?.outcome === 'accepted'
          ? 'Installation was accepted in your browser.'
          : '';
      }
    } catch {
      if (button.getClientRects().length && !button.hidden) openHelp(platform, button);
    } finally {
      button.disabled = false;
    }
  };
  render();
  void detectRelatedInstall();
}
