const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { mediaRange, serveMedia } = require('./download-playback.cjs');

test('download range supports suffix and bounded seeks and rejects overlap requests', () => {
  assert.deepEqual(mediaRange('bytes=1-', 5), [1, 4]);
  assert.deepEqual(mediaRange('bytes=-2', 5), [3, 4]);
  assert.deepEqual(mediaRange('bytes=3-80', 5), [3, 4]);
  for (const range of ['bytes=4-1', 'bytes=5-', 'bytes=0-1,3-4', 'bytes=-', 'bytes=-0']) {
    assert.equal(mediaRange(range, 5), null);
  }
});

test('download seek streams the exact requested bytes from an open descriptor', async t => {
  const file = await fs.open(__filename, 'r');
  t.after(() => file.close());
  const stat = await file.stat({ bigint: true });
  const read = range => serveMedia({ file, size: Number(stat.size), modified: stat.mtimeNs, type: 'video/mp4' },
    new Request('http://localhost/', { headers: { range } }), new AbortController().signal);
  const response = await read('bytes=1-4');
  assert.equal(response.status, 206);
  assert.equal(await response.text(), 'onst');
  assert.equal((await read('bytes=9999999-')).status, 416);
});
