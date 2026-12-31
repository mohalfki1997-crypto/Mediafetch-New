import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet as health } from '../functions/api/health.js';
import { onRequestGet as capabilities } from '../functions/api/capabilities.js';

test('health does not claim analytics is connected when D1 is absent', async () => {
  const response = await health({ env: {} });
  const data = await response.json();
  assert.equal(data.status, 'online');
  assert.equal(data.analytics, 'not_configured');
  assert.equal(data.social_platform_downloads, false);
});

test('health reports D1 connectivity only after a successful query', async () => {
  const DB = { prepare(sql) { assert.match(sql, /SELECT 1/); return { first: async () => ({ ok: 1 }) }; } };
  const response = await health({ env: { DB } });
  assert.equal((await response.json()).analytics, 'connected');
});

test('health reports an unavailable D1 binding without leaking errors', async () => {
  const DB = { prepare() { return { first: async () => { throw new Error('private database detail'); } }; } };
  const data = await (await health({ env: { DB } })).json();
  assert.equal(data.analytics, 'unavailable');
  assert.doesNotMatch(JSON.stringify(data), /private database detail/);
});

test('capabilities reflects live D1 availability and keeps social downloads disabled', async () => {
  const noDb = await (await capabilities({ env: {} })).json();
  assert.equal(noDb.build, '19');
  assert.equal(noDb.analytics, false);
  assert.equal(noDb.social_platform_downloads, false);
  const DB = { prepare() { return { first: async () => ({ ok: 1 }) }; } };
  const withDb = await (await capabilities({ env: { DB } })).json();
  assert.equal(withDb.analytics, true);
});

test('build 19 information pages are present and linked from the home page', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = new URL('../public/', import.meta.url);
  const home = fs.readFileSync(new URL('index.html', root), 'utf8');
  for (const page of ['help', 'faq', 'about', 'privacy', 'terms', 'contact']) {
    assert.ok(fs.existsSync(new URL(`${page}/index.html`, root)), `${page} page exists`);
    assert.ok(home.includes(`href="/${page}/"`), `${page} linked from home`);
  }
});
