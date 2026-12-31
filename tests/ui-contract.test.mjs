import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('frontend contains the capability status element consumed by its script', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="capabilityStatus"/);
  assert.match(html, /getElementById\('capabilityStatus'\)/);
});

test('frontend exposes a download action through the MediaFetch download API', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="downloadLink"/);
  assert.match(html, /fetch\('\/api\/download'/);
  assert.match(html, /downloadLink\.onclick/);
});
