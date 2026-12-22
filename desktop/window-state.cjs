const fs = require('node:fs');
const path = require('node:path');

function visibleBounds(bounds, screen) {
  const valid = bounds && ['x', 'y', 'width', 'height'].every(
    key => Number.isSafeInteger(bounds[key]) && Math.abs(bounds[key]) < 100000) &&
    bounds.width > 0 && bounds.height > 0;
  const work = (valid ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea;
  const width = Math.min(work.width, valid ? Math.max(360, bounds.width) : 1280);
  const height = Math.min(work.height, valid ? Math.max(280, bounds.height) : 840);
  const x = valid ? bounds.x : work.x + Math.floor((work.width - width) / 2);
  const y = valid ? bounds.y : work.y + Math.floor((work.height - height) / 2);
  return {
    x: Math.max(work.x, Math.min(x, work.x + work.width - width)),
    y: Math.max(work.y, Math.min(y, work.y + work.height - height)),
    width, height,
  };
}

function readPlacement(profile, screen) {
  let state;
  try {
    const filename = path.join(profile, 'window-state.json');
    const stat = fs.lstatSync(filename);
    if (stat.isFile() && stat.size <= 1024) state = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch { /* First launch, corrupted record or unavailable drive. */ }
  return { bounds: visibleBounds(state?.bounds, screen), maximized: state?.maximized === true };
}

function rememberPlacement(window, profile, screen, placement, log) {
  let last = placement;
  let fullscreen = false;
  let timer;
  const capture = () => {
    if (fullscreen || window.isFullScreen() || window.isMinimized()) return;
    last = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
  };
  const restore = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (window.isDestroyed() || window.isFullScreen() || window.isMinimized()) return;
      const bounds = visibleBounds(last.bounds, screen);
      const current = window.getNormalBounds();
      if (['x', 'y', 'width', 'height'].some(key => Math.abs(current[key] - bounds[key]) > 3)) {
        if (window.isMaximized()) window.unmaximize();
        window.setBounds(bounds);
      }
      if (last.maximized !== window.isMaximized()) {
        if (last.maximized) window.maximize();
        else window.unmaximize();
      }
      fullscreen = false;
      capture();
    }, 100);
  };
  const entering = () => { fullscreen = true; clearTimeout(timer); };
  const displayChange = () => {
    if (!window.isFullScreen() && !fullscreen) restore();
  };
  for (const event of ['moved', 'resized', 'maximize', 'unmaximize']) window.on(event, capture);
  window.on('enter-full-screen', entering);
  window.on('leave-full-screen', restore);
  window.webContents.on('enter-html-full-screen', entering);
  window.webContents.on('leave-html-full-screen', restore);
  screen.on('display-removed', displayChange);
  screen.on('display-metrics-changed', displayChange);
  window.on('close', () => {
    capture();
    const filename = path.join(profile, 'window-state.json');
    const temp = filename + '.' + process.pid + '.pending';
    try {
      fs.writeFileSync(temp, JSON.stringify(last), { flag: 'wx' });
      fs.renameSync(temp, filename);
    } catch { log('window-state-save-failed'); }
  });
  window.once('closed', () => {
    clearTimeout(timer);
    screen.removeListener('display-removed', displayChange);
    screen.removeListener('display-metrics-changed', displayChange);
  });
  if (last.maximized) window.maximize();
}

module.exports = { visibleBounds, readPlacement, rememberPlacement };
