const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { observeCanary } = require('./canary-acceptance.cjs');
const { verifyPackagedRoutes } = require('./integration-acceptance.cjs');

function checkRoutes(fetch) {
  return vm.runInNewContext('(' + verifyPackagedRoutes.toString() + ')()', { fetch, AbortSignal, performance });
}

test('packaged route controls require all three distinct validation replies', async () => {
  const paths = [];
  const expected = ['无效的订阅地址', '请至少选择一个点播源', '无效的点播源配置'];
  const result = await checkRoutes(async (path, options) => {
    if (path === '/api/search') {
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body).sources, []);
    }
    paths.push(path);
    return Response.json({ error: expected.shift() }, { status: 400 });
  });
  assert.deepEqual(paths, ['/api/source-list', '/api/search', '/api/detail?id=123']);
  assert.equal(result.status, 'PASS');
  assert.equal(result.metrics.searchStatus, 400);
  for (const status of [200, 400, 403]) {
    const invalid = await checkRoutes(async () => Response.json({ error: 'other' }, { status }));
    assert.equal(invalid.status, 'FAIL');
  }
});

async function checkPort(fetch) {
  const checks = {};
  const webContents = {
    executeJavaScript: (source) => vm.runInNewContext(source, { fetch, AbortSignal }),
  };
  await observeCanary({ webContents }, (stage, result) => {
    assert.equal(stage, 'integration-check');
    checks[result.name] = result;
  });
  return checks;
}

test('explicit denial is distinct from general network failure and aggregate coverage', async () => {
  const denied = await checkPort(async () => new Response(null, { status: 403 }));
  assert.equal(denied['credential-cross-port'].status, 'PASS');
  assert.equal(denied['credential-canary'].status, 'PARTIAL');
  const unavailable = await checkPort(async () => { throw new Error('unavailable'); });
  assert.equal(unavailable['credential-cross-port'].status, 'PARTIAL');
  const timeout = await checkPort(async () => { throw new DOMException('timeout', 'TimeoutError'); });
  assert.equal(timeout['credential-cross-port'].status, 'FAIL');
});

test('an unexpected request to the ephemeral test listener cannot pass a claimed denial', async () => {
  const result = await checkPort(async (url) => {
    await fetch(url);
    return new Response(null, { status: 403 });
  });
  assert.equal(result['credential-cross-port'].metrics.rendererRequests, 1);
  assert.equal(result['credential-cross-port'].status, 'FAIL');
  assert.equal(result['credential-canary'].status, 'FAIL');
});

test('batch acceptance picker is confined to the smoke profile and exercises cancel and collision',async t=>{
  const {createIntegrationSaveDialog} = require('./integration-acceptance.cjs');
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'libretv-batch-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  assert.throws(()=>createIntegrationSaveDialog(root),/isolated/);
  const profile=path.join(root,'LibreTVDesktop-smoke','a'.repeat(32));
  await fs.mkdir(profile,{recursive:true});
  const dialog=createIntegrationSaveDialog(profile);
  const pick=number=>dialog.showSaveDialog(null,{defaultPath:'../bad S01E'+number+'.mp4'});
  await assert.rejects(pick(12),/Unexpected/);
  const stream = defaultPath => dialog.showSaveDialog(null, { defaultPath });
  await assert.rejects(stream('overlap-0.ts'), /Unexpected/);
  const nine=await pick('09');
  for (const file of ['overlap-3.ts', '../overlap-1.ts', 'overlap-2.mp4']) {
    await assert.rejects(stream(file), /Unexpected/);
  }
  for (const id of [0, 1, 2]) {
    const name = 'overlap-' + id + '.ts';
    assert.equal((await stream(name)).filePath, path.join(path.dirname(nine.filePath), name));
  }
  assert.deepEqual(await pick(11),{canceled:true});
  assert.deepEqual(await pick(11),nine);
  const destinations=[nine,await pick('08'),await pick(10)].map(result=>result.filePath);
  assert.equal(new Set(destinations).size,3);
  for(const file of destinations)assert.equal(path.dirname(path.dirname(file)),profile);
});

test('batch manifests serve distinct audited segment sequences', () => {
  const { episodePlaylist } = require('./integration-acceptance.cjs');
  const head = '#EXTM3U\n';
  const segments = [0,1,2].map(n => '#EXTINF:2,\nclip-00'+n+'.ts\n');
  const end = '#EXT-X-ENDLIST\n';
  const source = Buffer.from(head+segments.join('')+end);
  for (const count of [1,2]) {
    assert.equal(episodePlaylist(source,count).toString(),head+segments.slice(0,count).join('')+end);
  }
  assert.throws(()=>episodePlaylist(Buffer.from(head),1));
});
