import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/download.js';

const req = url => new Request('https://mediafetch.test/api/download', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, format: 'mp4' })
});

test('rejects social page URLs instead of pretending to extract them', async () => {
  const r = await onRequestPost({ request: req('https://www.youtube.com/watch?v=abc') });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, 'authorization_required');
});

test('rejects local and private network hosts', async () => {
  for (const url of ['http://127.0.0.1/video.mp4','http://192.168.1.4/video.mp4','http://localhost/video.mp4','http://169.254.169.254/latest/meta-data/video.mp4']) {
    const r = await onRequestPost({ request: req(url) });
    assert.equal(r.status, 400);
  }
});

test('rejects non-direct media URLs', async () => {
  const r = await onRequestPost({ request: req('https://example.com/watch?id=1') });
  assert.equal(r.status, 422);
});

test('streams a valid direct media response as an attachment', async t => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1,2,3]), { headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const r = await onRequestPost({ request: req('https://cdn.example.com/clip.mp4') });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="clip.mp4"');
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1,2,3]);
});

test('rejects upstream redirects', async t => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/clip.mp4' } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const r = await onRequestPost({ request: req('https://cdn.example.com/clip.mp4') });
  assert.equal(r.status, 422);
});
