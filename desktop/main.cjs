const { app, BrowserWindow, dialog, Menu, session, ipcMain, screen } = require('electron');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { randomBytes } = require('node:crypto');
const { appendFileSync, mkdirSync, existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { verifyRuntime } = require('./runtime.cjs');
const { HOST, PORT, ORIGIN, createDesktopServer } = require('./desktop-server.cjs');
const { readPlacement, rememberPlacement } = require('./window-state.cjs');
const { registerDesktopDownloads } = require('./native-downloads.cjs');
const { waitForSmokeClose } = require('./smoke-control.cjs');
const { observeRenderer } = require('./renderer-acceptance.cjs');
const { observeFullscreen } = require('./fullscreen-acceptance.cjs');
const { observeCanary } = require('./canary-acceptance.cjs');
const {
  observeBusiness, createIntegrationSaveDialog, prepareIntegrationFixtures, serveIntegrationMedia,
} = require('./integration-acceptance.cjs');

const smoke = process.argv.find((arg) => /^--libretv-smoke=[a-f0-9]{32}$/.test(arg))?.split('=')[1];
const integration = smoke && process.argv.find((arg) => /^--libretv-integration=(initial|restart)$/.test(arg))?.split('=')[1];
const profile = smoke
  ? path.join(app.getPath('temp'), 'LibreTVDesktop-smoke', smoke)
  : path.join(app.getPath('appData'), 'LibreTVDesktop');
const sessionPath = path.join(profile, 'Session');
const partition = 'persist:libretv-desktop-v1';
let window;
let desktop;
let closeDownloads;
let nextApp;
let logPath;
let shuttingDown = false;
let shutdownFinished = false;
let exitCode = 0;

function log(stage, details = {}) {
  try {
    appendFileSync(logPath, JSON.stringify({ time: new Date().toISOString(), pid: process.pid, stage, ...details }) + '\n');
  } catch (error) {
    console.warn('Unable to write desktop diagnostics:', error.code);
  }
}

function configureNext() {
  process.env.NODE_ENV = 'production';
  process.env.NEXT_TELEMETRY_DISABLED = '1';
  process.env.PASSWORD = randomBytes(32).toString('base64url');
  process.env.PROXY_SECRET = randomBytes(32).toString('base64url');
  process.env.LIVE_ALLOW_PRIVATE = 'false';
  for (const name of [
    'DOCKER_BUILD', 'DEFAULT_SOURCES', 'DEFAULT_LIVE_SOURCES', 'DEFAULT_SUBSCRIPTIONS',
    'DEFAULT_RECOMMEND_SOURCE', 'DEFAULT_IMAGE_MODE', 'FALLBACK_CORS_PROXY',
    'LIBRETV_DESKTOP_INITIAL_SOURCES',
  ]) {
    delete process.env[name];
  }
  const initialSources = path.join(__dirname, 'desktop-initial-sources.json');
  if (existsSync(initialSources)) {
    process.env.LIBRETV_DESKTOP_INITIAL_SOURCES = readFileSync(initialSources, 'utf8');
  }
  return process.env.PASSWORD;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: HOST, port: PORT, exclusive: true }, resolve);
  });
}

async function shutdown() {
  shuttingDown = true;
  const listener = desktop?.server;
  const started = performance.now();
  const pendingStages = new Set();
  const completedStages = [];
  const failedStages = [];
  let deadlineReached = false;
  let timer;
  const progress = (name, status) => log('shutdown-stage', {
    name, status, elapsedMs: Math.round(performance.now() - started),
    ...desktop?.drainStatus(), downloads: closeDownloads?.pendingCount() ?? 0,
  });
  const summary = () => ({
    elapsedMs: Math.round(performance.now() - started), pendingStages: [...pendingStages],
    completedStages: [...completedStages], failedStages: [...failedStages],
    ...desktop?.drainStatus(), downloads: closeDownloads?.pendingCount() ?? 0,
  });
  const limit = new Promise((resolve) => {
    timer = setTimeout(() => {
      deadlineReached = true;
      log('shutdown-deadline', summary());
      listener?.closeAllConnections();
      resolve();
    }, 4_000);
  });
  async function runStage(name, operation) {
    pendingStages.add(name);
    progress(name, 'started');
    try {
      await operation();
      completedStages.push(name);
      progress(name, 'completed');
    } catch (error) {
      failedStages.push(name);
      progress(name, 'failed');
      throw error;
    } finally {
      pendingStages.delete(name);
    }
  }
  // Next seals its background-task awaiter when it closes. Requests still
  // unwinding after a renderer disconnect must finish before that happens.
  const closeNext = async () => {
    if (desktop) await runStage('request-drain', () => desktop.drain((step) => progress(step, 'completed')));
    if (!deadlineReached && nextApp) await runStage('next-close', () => nextApp.close());
  };
  await Promise.race([
    Promise.allSettled([closeNext(), closeDownloads && runStage('downloads-close', closeDownloads)]), limit,
  ]);
  clearTimeout(timer);
  log('shutdown', { ...summary(), listenerClosed: !listener?.listening });
  shutdownFinished = true;
  if (exitCode) app.exit(exitCode);
  else app.quit();
}

async function smokeRenderer() {
  const observed = await window.webContents.executeJavaScript(
    "(async () => {" +
    "const status = await fetch('/api/status', { cache: 'no-store' });" +
    "const state = await status.json();" +
    "const auth = await fetch('/api/auth', { cache: 'no-store' });" +
    "const authState = await auth.json();" +
    "const secured = await fetch('/api/live/playlist', { cache: 'no-store' });" +
    "const search = await fetch('/api/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }," +
    "  body: JSON.stringify({ wd: 'Desktop smoke', sources: [] }) });" +
    "return { status: status.status, auth: auth.status, secured: secured.status, search: search.status," +
    " authVerified: authState.verified === true," +
    " passwordRequired: state.passwordRequired === true, verified: state.verified === true," +
    " scripts: performance.getEntriesByType('resource').filter((entry) =>" +
    "  entry.name.startsWith(location.origin + '/_next/static/') && entry.initiatorType === 'script').length," +
    " stylesheets: document.styleSheets.length," +
    " isolated: typeof require === 'undefined' && typeof process === 'undefined' };" +
    "})()");
  log('smoke-renderer', observed);
  if (observed.status !== 200 || observed.auth !== 200 || observed.secured !== 400 || observed.search !== 400 ||
      !observed.passwordRequired || !observed.verified || !observed.authVerified || !observed.isolated ||
      !observed.scripts || !observed.stylesheets) {
    throw Object.assign(new Error('Packaged renderer smoke check failed'), { code: 'RENDERER_SMOKE' });
  }
}

async function observeIntegration(desktop, fixture) {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  const started = performance.now();
  const cpu = process.cpuUsage();
  histogram.enable();
  try {
    if (integration === 'initial') {
      await observeFullscreen(window, screen, log);
      await observeCanary(window, log);
    }
    await desktop.load(window, '/');
    await observeBusiness(window, log, {
      profile, phase: integration, origin: ORIGIN, fixture,
    });
  } catch {
    log('integration-check', { name: 'integration-dispatch', status: 'FAIL', detail: 'Integration probe stopped unexpectedly' });
  } finally {
    histogram.disable();
    const used = process.cpuUsage(cpu);
    const metrics = {
      elapsedMs: Math.round(performance.now() - started),
      cpuMs: Math.round((used.user + used.system) / 1000),
      rssMiB: Math.round(process.memoryUsage().rss / 1048576),
      delaySamples: histogram.count,
    };
    if (histogram.count) {
      metrics.p50Ms = Math.round(histogram.percentile(50) / 1e6);
      metrics.p95Ms = Math.round(histogram.percentile(95) / 1e6);
      metrics.p99Ms = Math.round(histogram.percentile(99) / 1e6);
      metrics.maxMs = Math.round(histogram.max / 1e6);
    }
    log('integration-check', { name: 'main-response', status: histogram.count ? 'PARTIAL' : 'NOT RUN',
      detail: 'Integration probe workload. Long playback and concurrent downloads are tracked separately.', metrics });
    log('integration-complete', { phase: integration });
  }
}

async function start() {
  const runtime = path.join(process.resourcesPath, 'libretv-runtime');
  const { manifest, runtimeRequire } = verifyRuntime(runtime);
  const password = configureNext();

  // Restart verification runs with external renderer requests and every
  // upstream-backed Next API disabled. The local auth/session path remains real.
  let offline = false;
  desktop = createDesktopServer({ offline: () => offline });
  await listen(desktop.server);
  log('owned-listener', { origin: ORIGIN });

  process.chdir(runtime);
  nextApp = runtimeRequire('next')({ dev: false, dir: runtime, hostname: HOST, port: PORT });
  await nextApp.prepare();
  if (shuttingDown) return;
  const handleNext = nextApp.getRequestHandler();
  const fixture = integration === 'initial' ? await prepareIntegrationFixtures(profile) : undefined;
  desktop.enable((request, response) => {
    const pathname = new URL(request.url, ORIGIN).pathname;
    if (offline && pathname.startsWith('/api/') &&
        !['/api/status', '/api/auth'].includes(pathname)) {
      response.writeHead(503);
      response.end();
      return;
    }
    if (fixture?.media && serveIntegrationMedia(fixture, request, response)) return;
    return handleNext(request, response);
  });
  log('next-prepared', {
    buildId: manifest.buildId, commit: manifest.commit, next: manifest.next,
    electron: process.versions.electron, node: process.versions.node, arch: process.arch,
  });

  app.setAppUserModelId('org.libretv.desktop');
  Menu.setApplicationMenu(null);
  const appSession = session.fromPartition(partition);
  try {
    await desktop.bootstrap(appSession, password);
  } catch (cause) {
    throw Object.assign(new Error('Desktop auth bootstrap failed', { cause }), { code: 'DESKTOP_AUTH' });
  }
  if (shuttingDown) return;
  log('desktop-auth-ready');
  const placement = readPlacement(profile, screen);
  window = new BrowserWindow({
    title: 'LibreTV Desktop',
    icon: path.join(runtime, 'public', 'favicon.ico'),
    ...placement.bounds,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'download-preload.cjs'),
      session: appSession, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, devTools: false, webviewTag: false,
    },
  });
  desktop.bindWindow(window);
  closeDownloads = registerDesktopDownloads({
    ipcMain, dialog: integration === 'initial' ? createIntegrationSaveDialog(profile) : dialog,
    getWindow: () => window, origin: ORIGIN, profilePath: profile,
  });
  desktop.bindMedia(closeDownloads.serveMedia);
  window.on('close', (event) => {
    const count = closeDownloads.pendingCount();
    if (shuttingDown || !count) return;
    const choice = dialog.showMessageBoxSync(window, {
      type: 'question', title: '下载尚未完成',
      message: '有 ' + count + ' 项下载正在排队、传输或保存',
      detail: '退出后需重新选择保存位置。未完成的传输需从头下载，保存中的文件将在下次启动时核对。',
      buttons: ['留在应用继续下载', '保存任务并退出'], defaultId: 0, cancelId: 0,
    });
    if (choice !== 1) event.preventDefault();
  });
  rememberPlacement(window, profile, screen, placement, log);
  window.on('closed', () => { window = undefined; });
  await desktop.load(window, '/');
  log('renderer-loaded', { route: '/' });
  if (!smoke) {
    window.show();
    return;
  }

  await smokeRenderer();
  await observeRenderer(window.webContents, log);
  await desktop.load(window, '/live');
  log('renderer-loaded', { route: '/live' });
  await smokeRenderer();
  offline = integration === 'restart';
  if (integration) await observeIntegration(desktop, fixture);
  log('smoke-ready', { control: 'file-v1' });
  await waitForSmokeClose(profile);
  log('smoke-close-requested');
  window?.close();
}

try {
  mkdirSync(sessionPath, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', sessionPath);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    logPath = path.join(profile, 'startup-' + Date.now() + '-' + process.pid + '.jsonl');
    log('starting');
    app.on('second-instance', () => {
      log('second-instance');
      if (window && (!smoke || window.isVisible())) {
        if (window.isMinimized()) window.restore();
        window.focus();
      }
    });
    app.on('window-all-closed', () => app.quit());
    app.on('before-quit', (event) => {
      if (shutdownFinished) return;
      event.preventDefault();
      if (!shuttingDown) void shutdown();
    });
    app.whenReady().then(start).catch((error) => {
      const known = ['EADDRINUSE', 'RUNTIME_ASSETS', 'DESKTOP_AUTH', 'RENDERER_SMOKE', 'SMOKE_CONTROL', 'SMOKE_CONTROL_TIMEOUT'];
      const code = known.includes(error.code) ? error.code : 'STARTUP';
      exitCode = 1;
      log('boot-failed', { code });
      if (!smoke) {
        const message = code === 'EADDRINUSE'
          ? '端口 17888 已被占用。请关闭占用它的程序后重试。'
          : code === 'RUNTIME_ASSETS'
            ? '桌面运行资源不完整。请重新解压完整的应用文件夹。'
            : code === 'DESKTOP_AUTH'
              ? '桌面登录初始化失败。请查看应用配置目录中的启动日志。'
            : 'LibreTV Desktop 无法启动。请查看应用配置目录中的启动日志。';
        dialog.showErrorBox('LibreTV Desktop', message);
      }
      app.quit();
    });
  }
} catch {
  if (!smoke) dialog.showErrorBox('LibreTV Desktop', '无法初始化桌面配置目录。请检查当前用户的写入权限。');
  app.exit(1);
}
