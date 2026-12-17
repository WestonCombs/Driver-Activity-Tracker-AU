(() => {
  const palette = {
    Purple: ['#3e2474', '#6038a4', '#be9df0'],
    Green: ['#105239', '#187a50', '#8edaac'],
    Red: ['#812631', '#b93646', '#f4a3a6'],
    Blue: ['#144371', '#226bb0', '#98caf5'],
    Orange: ['#854016', '#c26120', '#f6bd8b'],
    Pink: ['#81254f', '#aa3770', '#f3add0'],
    Yellow: ['#70520b', '#d6aa2d', '#f8e491']
  };
  const shades = ['Dark', 'Normal', 'Light'];
  const families = Object.keys(palette);
  const swatches = shades.map((shade, index) => families.map(family => ({
    id: family.toLowerCase() + (shade === 'Normal' ? '' : '-' + shade.toLowerCase()),
    name: shade === 'Normal' ? family : shade + ' ' + family.toLowerCase(),
    value: palette[family][index]
  })));
  const colors = new Map(swatches.flat().map(color => [color.id, color]));
  const defaults = { display_color: 'purple', display_dark: false };
  const root = document.documentElement;
  let account = null;

  function onAccent(hex) {
    const channels = hex.slice(1).match(/../g).map(value => parseInt(value, 16) / 255)
      .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    const luminance = .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
    return luminance > .179 ? '#16121c' : '#ffffff';
  }

  function apply() {
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const dark = account ? account.display_dark : minutes < 420 || minutes > 1140;
    const color = colors.get(account?.display_color) || colors.get(defaults.display_color);
    const ink = onAccent(color.value);
    root.toggleAttribute('data-dark', dark);
    root.toggleAttribute('data-light-accent', ink !== '#ffffff');
    root.style.setProperty('--accent', color.value);
    root.style.setProperty('--on-accent', ink);
  }

  function tick() {
    if (!account) apply();
    setTimeout(tick, 60000 - Date.now() % 60000);
  }

  window.dispatchTheme = {
    families, shades, swatches, colors, defaults,
    use(preferences) {
      account = preferences ? {...defaults, ...preferences} : null;
      apply();
    }
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !account) apply(); });
  tick();
})();
