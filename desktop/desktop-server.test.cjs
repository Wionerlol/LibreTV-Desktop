const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { HOST, ORIGIN, createDesktopServer } = require('./desktop-server.cjs');

const fakeCookie = '9999999999999.' + 'a'.repeat(64);
const fixturePassword = 'fixture-password';
const cookieName = 'ltv_session';
const admissionHeader = 'x-libretv-desktop-admission';

function request(route, init, initiator = ORIGIN) {
  return Object.assign(new Request(new URL(route, ORIGIN), init), { initiatorOrigin: initiator });
}

function anonymousRequest(server) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: HOST, port: server.address().port, path: '/api/status',
      headers: { Host: new URL(ORIGIN).host },
    }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', reject);
    });
    req.setTimeout(2_000, () => req.destroy(new Error('Fixture client stalled')));
    req.once('error', reject);
  });
}

async function fixture(t, { serverOptions, routes = {}, beforeLogin } = {}) {
  const bridge = createDesktopServer(serverOptions);
  const { server } = bridge;
  try {
    const ready = once(server, 'listening');
    server.listen({ host: HOST, port: 0 });
    await ready;
  } catch (error) {
    if (error.code !== 'EACCES') throw error;
    t.skip('ENVIRONMENT_BLOCKED: loopback listener returned EACCES');
    return;
  }
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });

  const events = [];
  bridge.enable(async (req, res) => {
    const addressed = req.url;
    const cookieVerified = req.headers.cookie === cookieName + '=' + fakeCookie;
    const admissionRemoved = !req.headers[admissionHeader] &&
      !req.rawHeaders.some((field, index) => index % 2 === 0 && field.toLowerCase() === admissionHeader);
    events.push({ method: req.method, addressed, cookieVerified, admissionRemoved,
      authorizationRemoved: !req.headers.authorization });
    if (addressed === '/api/auth' && req.method === 'POST') {
      const body = await new Response(ReadableStreamFromRequest(req)).json();
      assert.equal(body.password === fixturePassword, true);
      await beforeLogin?.();
      res.setHeader('Set-Cookie', cookieName + '=' + fakeCookie + '; Path=/; HttpOnly; SameSite=Lax');
      res.end('{}');
    } else if (addressed === '/api/auth') {
      res.end(JSON.stringify({ verified: cookieVerified }));
    } else if (Object.hasOwn(routes, addressed) && cookieVerified) {
      await routes[addressed](req, res);
    } else {
      res.statusCode = cookieVerified ? 200 : 401;
      res.setHeader('Set-Cookie', 'fixture_visible=ignored');
      res.end('{}');
    }
  });

  try {
    assert.equal(await anonymousRequest(server), 403);
  } catch (error) {
    if (error.code !== 'EACCES') throw error;
    t.skip('ENVIRONMENT_BLOCKED: loopback client returned EACCES');
    return;
  }
  assert.equal(events.length, 0);

  const handlers = new Map();
  const cookieCalls = [];
  let savedCookie;
  let stripHeaders;
  let beforeRequest;
  let checkPermission;
  let requestPermission;
  let page = ORIGIN + '/';
  const session = Object.assign(new EventEmitter(), {
    setPermissionCheckHandler(callback) { checkPermission = callback; },
    setPermissionRequestHandler(callback) { requestPermission = callback; },
    setDevicePermissionHandler() {},
    webRequest: { onBeforeRequest(filter, cb) { beforeRequest = cb; }, onBeforeSendHeaders(callback) { stripHeaders = callback; } },
    protocol: { handle(scheme, handler) { handlers.set(scheme, handler); } },
    cookies: {
      async set(cookie) {
        cookieCalls.push({ path: cookie.path, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, name: cookie.name });
        savedCookie = { ...cookie, hostOnly: true };
      },
      async get({ url, name }) {
        return savedCookie?.url === url && savedCookie.name === name ? [savedCookie] : [];
      },
      async remove() { savedCookie = undefined; },
    },
  });
  await bridge.bootstrap(session, fixturePassword);
  const window = { webContents: Object.assign(new EventEmitter(), {
    session, id: 3, mainFrame: { url: ORIGIN + "/" }, getURL: () => page, setWindowOpenHandler() {},
  }) };
  bridge.bindWindow(window);
  const invoke = (req) => handlers.get(new URL(req.url).protocol.slice(0, -1))(req);
  return { bridge, window, invoke, beforeRequest, stripHeaders, events, cookieCalls, checkPermission, requestPermission,
    setPage: (url) => { page = url; },
    forgetCookie: () => { savedCookie = undefined; },
    tamperCookie: () => { savedCookie = { ...savedCookie, value: fakeCookie.replace(/a$/, 'b') }; },
  };
}

function ReadableStreamFromRequest(req) {
  return require('node:stream').Readable.toWeb(req);
}

test('draining cancels a pending renderer lookup without waiting for its upstream timeout', async (t) => {
  const started = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const f = await fixture(t, { routes: {
    async '/api/hot-list'(_req, res) {
      res.once('close', disconnected.resolve);
      started.resolve();
      await disconnected.promise;
    },
  } });
  if (!f) return;
  const abort = new AbortController();
  const pending = f.invoke(request('/api/hot-list', { signal: abort.signal }));
  await started.promise;
  const timer = setTimeout(() => abort.abort(), 2000);
  try {
    await f.bridge.drain();
    await disconnected.promise;
    await pending;
    assert.equal(abort.signal.aborted, false);
    assert.equal(f.bridge.server.listening, false);
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
});

test('shutdown waits for an admitted Next handler after the renderer socket and listener close', async (t) => {
  const started = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const f = await fixture(t, { routes: {
    async '/api/slow-during-shutdown'(_req, res) {
      res.once('close', disconnected.resolve);
      started.resolve();
      await finish.promise;
      res.end();
    },
  } });
  if (!f) return;

  const abort = new AbortController();
  const response = f.invoke(request('/api/slow-during-shutdown', { signal: abort.signal }));
  let drained = false;
  try {
    await started.promise;
    abort.abort();
    await disconnected.promise;
    const observation = Promise.withResolvers();
    const reports = [];
    const drain = f.bridge.drain((step) => {
      reports.push({ step, ...f.bridge.drainStatus() });
      if (step === 'listener-close') observation.resolve();
    }).then(() => { drained = true; });
    await observation.promise;
    assert.deepEqual(reports.map(({ step }) => step), ['renderer-abort', 'listener-close']);
    assert.equal(reports[1].listenerListening, false);
    assert.equal(reports[1].handlers, 1);
    assert.deepEqual(reports[1].handlerKinds, ['other-api']);
    assert.equal(drained, false);
    finish.resolve();
    await drain;
    assert.equal(f.bridge.drainStatus().handlers, 0);
    assert.equal(drained, true);
    await response;
  } finally {
    finish.resolve();
  }
});

test('native fullscreen is restricted to the owned watch and live main frames', async (t) => {
  const f = await fixture(t);
  if (!f) return;
  const web = f.window.webContents;
  const check = (url, { owner = web, permission = 'fullscreen', main = true, origin = ORIGIN } = {}) => {
    const details = { requestingUrl: url, isMainFrame: main };
    let granted = null;
    f.requestPermission(owner, permission, (result) => { granted = result; }, details);
    return [f.checkPermission(owner, permission, origin, details), granted];
  };
  for (const route of ['/watch?v=fixture', '/live?channel=fixture']) {
    const url = ORIGIN + route;
    f.setPage(url);
    assert.deepEqual(check(url), [true, true]);
    assert.deepEqual(check(url, { main: false }), [false, false]);
    assert.deepEqual(check(url, { owner: null }), [false, false]);
    assert.deepEqual(check(url, { owner: { session: web.session } }), [false, false]);
    for (const permission of ['automatic-fullscreen', 'media', 'geolocation', 'pointerLock', 'keyboardLock']) {
      assert.deepEqual(check(url, { permission }), [false, false]);
    }
    for (const untrusted of [undefined, 'about:blank', 'blob:' + url, 'http://127.0.0.1:17889/live',
      'http://user@127.0.0.1:17888/live', ORIGIN + '/api/proxy', ORIGIN + '/']) {
      assert.deepEqual(check(untrusted), [false, false]);
    }
    assert.equal(f.checkPermission(web, 'fullscreen', ORIGIN, undefined), false);
    assert.equal(f.checkPermission(web, 'fullscreen', 'https://example.invalid',
      { requestingUrl: url, isMainFrame: true }), false);
  }
  for (const route of ['/', '/api/status', '/_next/static/test.js']) {
    const url = ORIGIN + route;
    f.setPage(url);
    assert.deepEqual(check(url), [false, false]);
  }
});

test('Main bootstraps a scoped HttpOnly cookie and admits only the policy-approved request', async (t) => {
  const f = await fixture(t);
  if (!f) return;
  assert.deepEqual(f.events.map(({ method, addressed, cookieVerified }) => [method, addressed, cookieVerified]),
    [['POST', '/api/auth', false], ['GET', '/api/auth', true]]);
  assert.equal(f.cookieCalls.length, 1);
  const [stored] = f.cookieCalls;
  assert.equal(stored.name, cookieName);
  assert.equal(stored.httpOnly, true);
  assert.equal(stored.sameSite, 'strict');
  assert.match(stored.path, /^\/\.libretv-session\/[a-f0-9]{48}$/);

  const reply = await f.invoke(request('/api/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Cookie: 'fixture=other', Authorization: 'fixture',
      [admissionHeader]: 'fixture',
    },
    body: '{}',
  }));
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.has('set-cookie'), false);
  assert.match(reply.headers.get('content-security-policy'), /^sandbox;/);
  await reply.text();
  assert.equal(f.events.at(-1).cookieVerified, true);
  assert.equal(f.events.every((entry) => entry.admissionRemoved && entry.authorizationRemoved), true);
});

test('protocol refuses foreign or missing initiators and limits app writes', async (t) => {
  const f = await fixture(t);
  if (!f) return;
  assert.equal((await f.invoke(new Request(ORIGIN + '/'))).status, 403);
  assert.equal((await f.invoke(request('/api/status', {}, 'https://another.example'))).status, 403);
  assert.equal((await f.invoke(request('/api/auth', { method: 'POST' }))).status, 405);
  assert.equal((await f.invoke(request('/api/search', { method: 'POST', body: '{}' }))).status, 415);
  assert.equal((await f.invoke(request('/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(2 * 1024 * 1024 + 1),
  }))).status, 413);
  assert.equal((await f.invoke(request('http://127.0.0.1:17889/media.m3u8'))).status, 403);
  assert.equal((await f.invoke(request('https://another.example/media.m3u8', {}, 'https://foreign.example'))).status, 403);
  assert.equal(f.events.length, 2);

  f.window.loadURL = async (url) => {
    const reply = await f.invoke(new Request(url));
    assert.equal(reply.status, 200);
    await reply.text();
  };
  await f.bridge.load(f.window, '/');
  assert.equal((await f.invoke(new Request(ORIGIN + '/'))).status, 403);
  assert.equal((await f.invoke(new Request(ORIGIN + '/fixture-worker.js'))).status, 403);
  assert.equal((await f.invoke(request('/fixture-worker.js', {}, null))).status, 403);
  const worker = await f.invoke(request('/fixture-worker.js'));
  assert.equal(worker.status, 200);
  await worker.text();
});

test('native webRequest never attaches desktop credentials to an outgoing request', async (t) => {
  const f = await fixture(t);
  if (!f) return;
  for (const url of [ORIGIN + '/', 'http://127.0.0.1:17889/', 'https://another.example/']) {
    const headers = await new Promise((resolve) => f.stripHeaders({
      url,
      requestHeaders: { Cookie: 'fixture', Cookie2: 'fixture', 'X-LibreTV-Desktop-Admission': 'fixture', Range: 'bytes=0-1' },
    }, ({ requestHeaders }) => resolve(requestHeaders)));
    assert.deepEqual(headers, { Range: 'bytes=0-1' });
  }
});

test('external media fails closed when a hostname resolves to loopback', async (t) => {
  const f = await fixture(t);
  if (!f) return;
  const dns = require('node:dns/promises');
  const lookup = t.mock.method(dns, 'lookup', async (name, options) => {
    assert.equal(name, 'media.fixture.test');
    assert.equal(options.all, true);
    return [{ address: HOST, family: 4 }];
  });
  const port = f.bridge.server.address().port;
  const reply = await f.invoke(request('http://media.fixture.test:' + port + '/fixture.m3u8'));
  assert.equal(reply.status, 403);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(f.events.length, 2);
});

test('authenticated media reads retain encoded paths and writes require an exact route', async (t) => {
  const f = await fixture(t);
  if (!f) return;
  const route = '/api/proxy/https%3A%2F%2Fmedia.fixture.test%2Fplaylist.m3u8';
  const reply = await f.invoke(request(route));
  assert.equal(reply.status, 200);
  await reply.text();
  assert.equal(f.events.at(-1).addressed, route);
  assert.equal(f.events.at(-1).cookieVerified, true);
  const method = 'POST';
  const headers = { 'Content-Type': 'application/json' };
  const rejected = await f.invoke(request('/api/search%2F', { method, headers, body: '{}' }));
  assert.equal(rejected.status, 405);
  assert.equal(f.events.length, 3);
});

test('only trusted requests trigger a single reauthentication, and logout survives further requests', { timeout: 5_000 }, async (t) => {
  const f = await fixture(t);
  if (!f) return;
  f.tamperCookie();
  assert.equal((await f.invoke(new Request(ORIGIN + '/api/status'))).status, 403);
  assert.equal(f.events.length, 2);
  const replies = await Promise.all(Array.from({ length: 12 }, () => f.invoke(request('/api/status'))));
  await Promise.all(replies.map(async (reply) => {
    assert.equal(reply.status, 200);
    await reply.text();
  }));
  assert.equal(f.events.filter((event) => event.method === 'POST' && event.addressed === '/api/auth').length, 2);
  assert.equal(f.cookieCalls.length, 2);
  assert.equal(f.cookieCalls[0].path, f.cookieCalls[1].path);
  f.forgetCookie();
  const restored = await f.invoke(request('/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }));
  assert.equal(restored.status, 200);
  await restored.text();
  assert.equal(f.events.filter((event) => event.addressed === '/api/search').length, 1);
  assert.equal(f.cookieCalls.length, 3);
  const logout = await f.invoke(request('/api/auth', { method: 'DELETE' }));
  assert.equal(logout.status, 200);
  await logout.text();
  assert.equal((await f.invoke(request('/api/status'))).status, 401);
  assert.equal(f.cookieCalls.length, 3);
  assert.equal(f.events.at(-1).method, 'DELETE');
  assert.equal(f.events.at(-1).cookieVerified, true);
});

test('RSC and range requests preserve required headers and app redirects cannot escape the origin', { timeout: 5_000 }, async (t) => {
  const f = await fixture(t, { routes: {
    '/watch?_rsc=fixture': (req, res) => {
      assert.equal(req.headers.rsc, '1');
      assert.equal(req.headers['next-router-state-tree'], 'fixture');
      res.setHeader('Content-Type', 'text/x-component');
      res.end('fixture-rsc');
    },
    '/api/proxy?url=fixture-piece.ts': (req, res) => {
      assert.equal(req.headers.range, 'bytes=1-3');
      res.writeHead(206, { 'Content-Range': 'bytes 1-3/4', 'Content-Length': 3,
        'Content-Type': 'video/mp2t', 'Accept-Ranges': 'bytes' });
      res.end(Buffer.from([1, 2, 3]));
    },
    '/redirect-app': (_req, res) => res.writeHead(302, { Location: '/live' }).end(),
    '/redirect-port': (_req, res) => res.writeHead(307, { Location: 'http://127.0.0.1:17889/fake' }).end(),
    '/redirect-external': (_req, res) => res.writeHead(302, { Location: 'https://other.example/fake' }).end(),
  } });
  if (!f) return;
  const rsc = await f.invoke(request('/watch?_rsc=fixture', { headers: { RSC: '1', 'Next-Router-State-Tree': 'fixture' } }));
  assert.equal(rsc.headers.get('content-type'), 'text/x-component');
  assert.doesNotMatch(rsc.headers.get('content-security-policy'), /^sandbox/);
  assert.equal(await rsc.text(), 'fixture-rsc');
  const partial = await f.invoke(request('/api/proxy?url=fixture-piece.ts', { headers: { Range: 'bytes=1-3' } }));
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-security-policy'), "sandbox; default-src 'none'; frame-ancestors 'none'");
  assert.equal(partial.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(partial.headers.get('content-range'), 'bytes 1-3/4');
  assert.deepEqual([...new Uint8Array(await partial.arrayBuffer())], [1, 2, 3]);
  const same = await f.invoke(request('/redirect-app'));
  assert.equal(same.status, 302);
  assert.equal(same.headers.get('location'), '/live');
  await same.text();
  for (const target of ['/redirect-port', '/redirect-external']) {
    const blocked = await f.invoke(request(target));
    assert.equal(blocked.status, 502);
    assert.equal(blocked.headers.has('location'), false);
  }
});

test('cancel and timeout close app sockets before and after response headers', { timeout: 8_000 }, async (t) => {
  const lifecycle = new EventEmitter();
  let bytesWritten = 0;
  const targetTotal = 16 * 1024 * 1024;
  const f = await fixture(t, { serverOptions: { appHeaderTimeout: 350 }, routes: {
    '/abort-before-headers': (_req, res) => {
      res.once('close', () => lifecycle.emit('abort-closed'));
      lifecycle.emit('waiting');
    },
    '/never-headers': (_req, res) => {
      res.once('close', () => lifecycle.emit('timeout-closed'));
    },
    '/slow-reader.flv': async (_req, res) => {
      res.once('close', () => lifecycle.emit('reader-closed'));
      res.writeHead(200, { 'Content-Type': 'video/x-flv' });
      const chunk = Buffer.alloc(16 * 1024);
      while (bytesWritten < targetTotal && !res.destroyed) {
        bytesWritten += chunk.length;
        if (!res.write(chunk)) {
          const aborted = AbortSignal.timeout(2_000);
          try { await once(res, 'drain', { signal: aborted }); }
          catch { break; }
        }
      }
      if (!res.destroyed) res.end();
    },
  } });
  if (!f) return;
  const waiting = once(lifecycle, 'waiting');
  const abortClosed = once(lifecycle, 'abort-closed');
  const controller = new AbortController();
  const first = f.invoke(request('/abort-before-headers', { signal: controller.signal }));
  await waiting;
  controller.abort();
  assert.equal((await first).status, 502);
  await abortClosed;

  const timeoutClosed = once(lifecycle, 'timeout-closed');
  assert.equal((await f.invoke(request('/never-headers'))).status, 504);
  await timeoutClosed;

  const readerClosed = once(lifecycle, 'reader-closed');
  const stream = await f.invoke(request('/slow-reader.flv'));
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  assert.equal((await reader.read()).done, false);
  await wait(60);
  assert.ok(bytesWritten < targetTotal);
  await reader.cancel();
  await readerClosed;
  const status = await f.invoke(request('/api/status'));
  assert.equal(status.status, 200);
  await status.text();
});

test('public redirect hops are resolved independently and receive only media headers', { timeout: 6_000 }, async (t) => {
  const f = await fixture(t);
  if (!f) return;
  const received = [];
  const upstream = http.createServer((req, res) => {
    received.push({ path: req.url, headers: req.headers });
    const cors = { 'Access-Control-Allow-Origin': req.headers.origin, 'Set-Cookie': 'fixture=ignored' };
    if (req.url === '/playlist.m3u8') {
      res.writeHead(302, { ...cors, Location: 'http://second.media.fixture.test/piece.ts' }).end();
    } else if (req.url === '/private-redirect') {
      res.writeHead(307, { ...cors, Location: 'http://127.0.0.1:17889/fake' }).end();
    } else {
      res.writeHead(206, { ...cors, 'Content-Type': 'video/mp2t', 'Content-Range': 'bytes 0-1/2' }).end('ok');
    }
  });
  const started = once(upstream, 'listening');
  upstream.listen({ host: HOST, port: 0 });
  await started;
  t.after(async () => {
    const closed = once(upstream, 'close');
    upstream.close();
    upstream.closeAllConnections();
    await closed;
  });
  const resolutions = [];
  t.mock.method(require('node:dns/promises'), 'lookup', async (name) => {
    resolutions.push(name);
    return [{ address: name.startsWith('second') ? '8.8.4.4' : '8.8.8.8', family: 4 }];
  });
  const pins = [];
  // Replace only the fixture's final transport. No public address is contacted.
  const nativeRequest = http.request;
  t.mock.method(http, 'request', (url, settings, respond) => {
    settings.lookup(url.hostname, {}, (error, address) => {
      assert.equal(error, null);
      pins.push(address);
    });
    return nativeRequest({
      host: HOST, port: upstream.address().port, path: url.pathname + url.search,
      headers: settings.headers, method: settings.method, agent: false, signal: settings.signal,
    }, respond);
  });

  const headers = { Origin: ORIGIN, Range: 'bytes=0-1', Cookie: 'fixture', Authorization: 'fixture',
    Referer: ORIGIN + '/watch', [admissionHeader]: 'fixture' };
  const first = await f.invoke(request('http://first.media.fixture.test/playlist.m3u8', { headers }));
  assert.equal(first.status, 302);
  assert.equal(first.headers.has('set-cookie'), false);
  const location = first.headers.get('location');
  await first.text();
  const piece = await f.invoke(request(location, { headers: { ...headers, Origin: 'null' } }));
  assert.equal(piece.status, 206);
  assert.equal(piece.headers.get('content-range'), 'bytes 0-1/2');
  assert.equal(await piece.text(), 'ok');
  const blocked = await f.invoke(request('http://first.media.fixture.test/private-redirect', { headers }));
  assert.equal(blocked.status, 502);
  assert.equal(blocked.headers.has('location'), false);
  assert.deepEqual(resolutions, ['first.media.fixture.test', 'second.media.fixture.test', 'first.media.fixture.test']);
  assert.deepEqual(pins, ['8.8.8.8', '8.8.4.4', '8.8.8.8']);
  assert.equal(received.length, 3);
  for (const { headers: outbound } of received) {
    assert.equal(outbound.cookie, undefined);
    assert.equal(outbound.authorization, undefined);
    assert.equal(outbound[admissionHeader], undefined);
    assert.equal(outbound.referer, undefined);
    assert.equal(outbound.range, 'bytes=0-1');
  }
  assert.equal(received[1].headers.origin, 'null');
});

test('slow system lookup times out, holds finite slots and releases them on settlement', { timeout: 6_000 }, async (t) => {
  const f = await fixture(t, { serverOptions: { mediaHeaderTimeout: 400 } });
  if (!f) return;
  const pending = [];
  const lookup = t.mock.method(require('node:dns/promises'), 'lookup',
    () => new Promise((resolve) => pending.push(resolve)));
  const url = 'https://slow.media.fixture.test/asset.jpg';
  const stalled = Array.from({ length: 33 }, () => f.invoke(request(url)));
  assert.equal((await stalled.at(-1)).status, 429);
  assert.equal(lookup.mock.callCount(), 32);
  await Promise.all(stalled.slice(0, -1).map(async (call) => assert.equal((await call).status, 504)));
  assert.equal((await f.invoke(request(url))).status, 429);
  for (const finish of pending) finish([{ address: HOST, family: 4 }]);
  await Promise.resolve();
  lookup.mock.mockImplementation(async () => [{ address: HOST, family: 4 }]);
  assert.equal((await f.invoke(request(url))).status, 403);
});

test('sign-out interrupts renewal in flight and never reinstalls the cookie', { timeout: 5_000 }, async (t) => {
  const renewal = new EventEmitter();
  let attempts = 0;
  let finish;
  const f = await fixture(t, { beforeLogin: async () => {
    attempts += 1;
    if (attempts === 1) return;
    finish = () => renewal.emit('finish');
    const completed = once(renewal, 'finish');
    renewal.emit('started');
    await completed;
  } });
  if (!f) return;
  t.after(() => finish?.());
  f.forgetCookie();
  const started = once(renewal, 'started');
  const restoring = f.invoke(request('/api/status'));
  await started;
  const logout = await f.invoke(request('/api/auth', { method: 'DELETE' }));
  assert.equal(logout.status, 401);
  assert.equal((await restoring).status, 502);
  finish();
  assert.equal((await f.invoke(request('/api/status'))).status, 401);
  assert.equal(f.cookieCalls.length, 1);
});

test('aborting a streaming JSON POST cancels the upload and leaves Next untouched', { timeout: 5_000 }, async (t) => {
  const f = await fixture(t);
  if (!f) return;
  const lifecycle = new EventEmitter();
  let bodyStarted = false;
  const body = new ReadableStream({
    pull() {
      if (!bodyStarted) {
        bodyStarted = true;
        lifecycle.emit('reading');
      }
      return new Promise(() => {});
    },
    cancel() { lifecycle.emit('cancelled'); },
  }, { highWaterMark: 0 });
  const reading = once(lifecycle, 'reading');
  const cancelled = once(lifecycle, 'cancelled');
  const sender = new AbortController();
  const outgoing = f.invoke(request('/api/search', { method: 'POST', body, duplex: 'half',
    headers: { 'Content-Type': 'application/json' }, signal: sender.signal,
  }));
  await reading;
  sender.abort();
  assert.equal((await outgoing).status, 502);
  await cancelled;
  assert.equal(f.events.length, 2);
});

test('local playback stays inside an authenticated video request, with no fallback to Next', async t => {
  const h = await fixture(t);
  if (!h) return;
  const route = '/api/local-download/sample';
  const video = { headers: { range: 'bytes=0-' } };
  const admit = (change = {}) => {
    let result;
    h.beforeRequest({ url: ORIGIN + route, resourceType: 'media', method: 'GET',
      webContentsId: 3, frame: h.window.webContents.mainFrame, ...change }, decision => { result = decision; });
    return !result.cancel;
  };
  for (const change of [{ frame: null }, { frame: { url: ORIGIN } }, { webContentsId: 4 },
    { resourceType: 'xhr' }, { resourceType: undefined }, { method: 'POST' }]) assert.equal(admit(change), false);
  assert.equal((await h.invoke(request(route, { headers: { 'sec-fetch-dest': 'video' } }))).status, 403);
  let reads = 0;
  h.bridge.bindMedia(id => {
    assert.equal(id, 'sample');
    reads++;
    return new Response('media');
  });
  assert.equal((await h.invoke(request(route))).status, 403);
  assert.ok(admit());
  assert.equal((await h.invoke(request(route, video, 'https://example.org'))).status, 403);
  assert.equal((await h.invoke(request(route + '?file=x', video))).status, 403);
  assert.ok(admit());
  assert.equal(await (await h.invoke(request(route, video))).text(), 'media');
  assert.equal((await h.invoke(request(route, video))).status, 403);
  await h.invoke(request('/api/auth', { method: 'DELETE' }));
  assert.ok(admit());
  assert.equal((await h.invoke(request(route, video))).status, 401);
  assert.equal(reads, 1);
  assert.ok(!h.events.some(row => row.addressed.startsWith(route)));
});

for (const phase of ['before headers', 'during body']) {
  test('cancelled Next asset still reaches response finish ' + phase, async (t) => {
    const started = Promise.withResolvers();
    const unblock = Promise.withResolvers();
    const events = [];
    const path = '/_next/static/chunks/fixture.js';
    const f = await fixture(t, { routes: {
      async [path](_req, res) {
        res.once('finish', () => events.push('finish'));
        res.once('close', () => events.push('close'));
        if (phase === 'during body') res.write('prefix');
        started.resolve();
        await unblock.promise;
        res.end(Buffer.alloc(512 * 1024));
      },
    } });
    if (!f) return;
    const abort = new AbortController();
    const pending = f.invoke(request(path, { signal: abort.signal }));
    await started.promise;
    if (phase === 'during body') await (await pending).body.cancel();
    abort.abort();
    const drain = f.bridge.drain();
    await wait(25);
    unblock.resolve();
    await pending;
    await drain;
    assert.equal(events[0], 'finish');
    assert.equal(f.bridge.drainStatus().handlers, 0);
  });
}

test('榜单退出诊断区分上游、连接关闭和处理器返回，不记录请求内容', { timeout: 5000 }, async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200);
    res.write('partial');
  });
  upstream.listen(0, HOST);
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const reading = Promise.withResolvers();
  const closed = Promise.withResolvers();
  upstream.once('connection', socket => socket.once('close', closed.resolve));
  const route = '/api/hot-list?id=private-fixture';
  const f = await fixture(t, { routes: {
    async [route](_req, res) {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const reply = await fetch('http://' + HOST + ':' + upstream.address().port + '/private-fixture', {
        signal: controller.signal,
      });
      reading.resolve();
      await reply.text().catch(() => {});
    },
  } });
  if (!f) return;
  const pending = f.invoke(request(route));
  await reading.promise;
  await f.bridge.drain();
  await Promise.all([pending, closed.promise]);
  const status = f.bridge.drainStatus();
  assert.equal(status.handlers, 0);
  assert.doesNotMatch(JSON.stringify(status), /private-fixture|ltv_session|fixture-password/);
  const [trace] = status.chartRequests;
  assert.ok(trace.headersMs >= trace.fetchMs);
  assert.ok(trace.clientClosedMs >= trace.headersMs);
  assert.ok(trace.handlerDoneMs >= trace.clientClosedMs);
  assert.ok(trace.transportErrorMs >= trace.headersMs);
  assert.equal(trace.transportDoneMs, undefined);
});

for (const started of [false, true]) {
  test('榜单取消与 Next 返回交错时' + (started ? '已提交的有限响应可以完成' : '发送响应前同步关闭服务端'), {timeout: 4000}, async t => {
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    let finished = false;
    const f = await fixture(t, { routes: {
      async '/api/hot-list'(_req, res) {
        res.once('finish', () => { finished = true; });
        if (started) res.write('{"items":');
        ready.resolve(res);
        await release.promise;
        // Like pipeToNodeResponse, do not start writing after the socket closes.
        if (res.destroyed) return;
        res.end('[]}');
      },
    } });
    if (!f) return;
    const controller = new AbortController();
    const pending = f.invoke(request('/api/hot-list', { signal: controller.signal }));
    const res = await ready.promise;
    if (started) await pending;
    controller.abort();
    const closedBeforeWrite = res.destroyed;
    const draining = f.bridge.drain();
    if (started) await wait(40);
    release.resolve();
    await Promise.all([draining, pending]);
    assert.equal(closedBeforeWrite, !started);
    assert.equal(finished, started);
    assert.equal(f.bridge.drainStatus().handlers, 0);
  });
}

test('榜单管道已监听背压但首个写入尚在微任务中，退出仍收齐 finish 和处理器', { timeout: 4000 }, async t => {
  const trace = [];
  const draining = Promise.withResolvers();
  const f = await fixture(t, { routes: {
    async '/api/hot-list'(_req, res) {
      // Match Next's pipeToNodeResponse ordering without requiring the web
      // workspace in the standalone desktop test installation.
      const finished = once(res, 'finish');
      const drain = () => {};
      res.on('drain', drain);
      res.once('close', () => res.off('drain', drain));
      queueMicrotask(() => {
        trace.push(['abort', res.headersSent]);
        draining.resolve(f.bridge.drain());
      });
      await Response.json({ items: [] }).body.pipeTo(new WritableStream({
        write(chunk) {
          trace.push(['write', res.destroyed]);
          res.flushHeaders();
          res.write(chunk);
        },
        async close() {
          res.end();
          await finished;
          trace.push(['finish', res.writableFinished]);
        },
      }));
    },
  } });
  if (!f) return;
  await Promise.all([f.invoke(request('/api/hot-list')), draining.promise]);
  assert.deepEqual(trace, [['abort', false], ['write', false], ['finish', true]]);
  assert.equal(f.bridge.drainStatus().handlers, 0);
  assert.equal(f.bridge.server.listening, false);
  assert.equal(f.bridge.drainStatus().sockets, 0);
  assert.equal(f.bridge.drainStatus().appRequests, 0);
});
