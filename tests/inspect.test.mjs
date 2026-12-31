import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPost } from '../functions/api/inspect.js';

async function inspect(body) {
  const request = new Request('https://mediafetch.test/api/inspect', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const response = await onRequestPost({ request });
  return { status: response.status, data: await response.json() };
}

test('recognizes supported social platform hostnames', async () => {
  for (const [url, id] of [
    ['https://youtu.be/example', 'youtube'],
    ['https://www.facebook.com/example', 'facebook'],
    ['https://www.instagram.com/example', 'instagram'],
    ['https://www.tiktok.com/@user/video/1', 'tiktok'],
    ['https://x.com/user/status/1', 'x']
  ]) {
    const { status, data } = await inspect({ url, format: 'mp4', authorized: true });
    assert.equal(status, 503); assert.equal(data.platform, id); assert.equal(data.downloads_enabled, false);
  }
});

test('classifies direct video and audio files for the implemented download endpoint', async () => {
  const video = await inspect({ url: 'https://media.example/video.mp4', format: 'mp4' });
  assert.equal(video.data.direct_media_type, 'video');
  assert.equal(video.data.requested_type_matches, true);
  assert.equal(video.data.downloads_enabled, true);
  const audio = await inspect({ url: 'https://media.example/song.mp3', format: 'mp3' });
  assert.equal(audio.data.direct_media_type, 'audio');
  assert.equal(audio.data.requested_type_matches, true);
  assert.equal(audio.data.downloads_enabled, true);
});

test('rejects malformed, non-http and credential-bearing URLs', async () => {
  for (const url of ['not a url', 'javascript:alert(1)', 'https://user:pass@example.com/a.mp4']) {
    const result = await inspect({ url, format: 'mp4' });
    assert.equal(result.status, 400);
  }
});

test('does not mistake a deceptive hostname for a platform', async () => {
  const { data } = await inspect({ url: 'https://youtube.com.attacker.example/video.mp4', format: 'mp4' });
  assert.equal(data.platform, 'other');
});

test('rejects invalid JSON and overlong URLs', async () => {
  const bad = await onRequestPost({ request: new Request('https://mediafetch.test/api/inspect', { method: 'POST', body: '{' }) });
  assert.equal(bad.status, 400);
  const long = await inspect({ url: 'https://example.com/' + 'a'.repeat(2050), format: 'mp4' });
  assert.equal(long.status, 400);
});
