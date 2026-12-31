import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('admin dashboard reads aggregate stats and has no fake password form', async () => {
  const html = await readFile(new URL('../public/admin/index.html', import.meta.url), 'utf8');
  assert.match(html, /fetch\('\/api\/stats'/);
  assert.match(html, /Cloudflare Access/);
  assert.doesNotMatch(html, /type=["']password["']/i);
  assert.match(html, /إجمالي الأحداث المسجلة/);
});

test('home page does not expose an admin link to visitors', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /href="\/admin\/"/);
  assert.doesNotMatch(html, /id="preview"/);
});

test('admin dashboard renders seven-day activity returned by stats API', async () => {
  const html = await readFile(new URL('../public/admin/index.html', import.meta.url), 'utf8');
  assert.match(html, /id=\"trend\"/);
  assert.match(html, /last_7_days/);
  assert.match(html, /function trend\(/);
});
