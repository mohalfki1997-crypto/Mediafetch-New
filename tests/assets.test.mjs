import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/samples');

test('bundled MP4 sample is a real ISO-BMFF media file', async () => {
  const file = await readFile(path.join(root, 'mediafetch-demo.mp4'));
  assert.ok(file.length > 1000);
  assert.equal(file.toString('ascii', 4, 8), 'ftyp');
});

test('bundled MP3 sample has an MPEG audio frame header', async () => {
  const file = await readFile(path.join(root, 'mediafetch-demo.mp3'));
  assert.ok(file.length > 1000);
  assert.ok(file[0] === 0x49 && file.toString('ascii', 0, 3) === 'ID3' || (file[0] === 0xff && (file[1] & 0xe0) === 0xe0));
});

test('both sample assets are non-empty and separately packaged', async () => {
  const [mp4, mp3] = await Promise.all([
    stat(path.join(root, 'mediafetch-demo.mp4')),
    stat(path.join(root, 'mediafetch-demo.mp3'))
  ]);
  assert.ok(mp4.size > 0 && mp3.size > 0);
  assert.notEqual(mp4.size, mp3.size);
});
