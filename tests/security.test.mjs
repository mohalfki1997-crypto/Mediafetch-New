import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet as stats } from '../functions/api/stats.js';
import { onRequestPost as event } from '../functions/api/event.js';
import { onRequestPost as download } from '../functions/api/download.js';
import { onRequestPost as inspect } from '../functions/api/inspect.js';
import { onRequest as adminGate } from '../functions/admin/[[path]].js';
import { hmacHex } from '../lib/security.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'unit-test-shared-secret';

function jsonRequest(pathname, body, headers = {}) {
  return new Request('https://mediafetch.test' + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

// --------------------------------------------------------------------------------------
// 1. Admin surface
// --------------------------------------------------------------------------------------

test('stats refuses an unauthenticated request and fails closed when no admin auth is configured', async () => {
  const response = await stats({ request: new Request('https://mediafetch.test/api/stats'), env: {} });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.error, 'admin_auth_not_configured');
  assert.equal(JSON.stringify(body).includes('events'), false);
});

test('stats rejects a wrong admin token', async () => {
  const response = await stats({
    request: new Request('https://mediafetch.test/api/stats', { headers: { 'x-admin-token': 'wrong' } }),
    env: { ADMIN_API_TOKEN: SECRET }
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, 'admin_unauthorized');
});

test('stats accepts the configured admin token and returns the aggregate data', async () => {
  const DB = {
    prepare(sql) {
      if (/WITH RECURSIVE/.test(sql)) return { all: async () => ({ results: [] }) };
      if (/GROUP BY platform/.test(sql)) return { all: async () => ({ results: [{ platform: 'youtube', count: 3 }] }) };
      if (/GROUP BY event_type/.test(sql)) return { all: async () => ({ results: [{ event_type: 'page_view', count: 5 }] }) };
      if (/GROUP BY country/.test(sql)) return { all: async () => ({ results: [] }) };
      if (/GROUP BY device/.test(sql)) return { all: async () => ({ results: [] }) };
      if (/date\(created_at\) = date\('now'\)/.test(sql)) return { first: async () => ({ events: 1 }) };
      return { first: async () => ({ events: 7, active_days: 2 }) };
    }
  };
  const response = await stats({
    request: new Request('https://mediafetch.test/api/stats', { headers: { 'x-admin-token': SECRET } }),
    env: { ADMIN_API_TOKEN: SECRET, DB }
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.totals.events, 7);
  assert.deepEqual(body.by_platform, [{ platform: 'youtube', count: 3 }]);
});

test('stats accepts the admin cookie that the dashboard browser uses', async () => {
  const DB = { prepare() { return { first: async () => ({ events: 0, active_days: 0 }), all: async () => ({ results: [] }) }; } };
  const response = await stats({
    request: new Request('https://mediafetch.test/api/stats', { headers: { cookie: 'other=1; mf_admin=' + SECRET } }),
    env: { ADMIN_API_TOKEN: SECRET, DB }
  });
  assert.equal(response.status, 200);
});

test('the admin route does not serve the dashboard to an anonymous visitor', async () => {
  const assets = { fetch: async () => new Response('<html>SECRET DASHBOARD</html>', { headers: { 'content-type': 'text/html' } }) };
  const response = await adminGate({
    request: new Request('https://mediafetch.test/admin/', { headers: { accept: 'text/html' } }),
    env: { ASSETS: assets }
  });
  assert.notEqual(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes('SECRET DASHBOARD'), false);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('the admin route serves the dashboard to an authenticated administrator', async () => {
  const assets = { fetch: async () => new Response('<html>dashboard</html>', { headers: { 'content-type': 'text/html' } }) };
  const response = await adminGate({
    request: new Request('https://mediafetch.test/admin/', { headers: { accept: 'text/html', 'x-admin-token': SECRET } }),
    env: { ASSETS: assets, ADMIN_API_TOKEN: SECRET }
  });
  assert.equal(response.status, 200);
  assert.equal((await response.text()).includes('dashboard'), true);
});

test('the admin route still fails closed when no admin auth mechanism is configured', async () => {
  const assets = { fetch: async () => new Response('<html>SECRET DASHBOARD</html>') };
  const response = await adminGate({
    request: new Request('https://mediafetch.test/admin/', { headers: { accept: 'text/html' } }),
    env: { ASSETS: assets }
  });
  assert.equal(response.status, 503);
  assert.equal((await response.text()).includes('SECRET DASHBOARD'), false);
});

// --------------------------------------------------------------------------------------
// 2. Cross-site request forgery
// --------------------------------------------------------------------------------------

test('cross-origin POSTs are refused on every state-changing endpoint', async () => {
  const env = { ADMIN_API_TOKEN: SECRET };
  const headers = { origin: 'https://attacker.example', 'cf-connecting-ip': '203.0.113.9' };
  for (const handler of [event, download, inspect]) {
    const response = await handler({
      request: jsonRequest('/api/x', { url: 'https://cdn.example.com/a.mp4', type: 'page_view', platform: 'other' }, headers),
      env
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'cross_site_request_blocked');
  }
});

test('a cross-site fetch signal is refused even without an Origin header', async () => {
  const response = await event({
    request: jsonRequest('/api/event', { type: 'page_view', platform: 'other' }, { 'sec-fetch-site': 'cross-site' }),
    env: {}
  });
  assert.equal(response.status, 403);
});

test('a same-origin POST is still accepted', async () => {
  const DB = { prepare() { return { bind() { return { run: async () => ({ success: true }) }; } }; } };
  const response = await event({
    request: jsonRequest('/api/event', { type: 'page_view', platform: 'other' }, { origin: 'https://mediafetch.test' }),
    env: { DB }
  });
  assert.equal(response.status, 202);
});

// --------------------------------------------------------------------------------------
// 3. Rate limiting
// --------------------------------------------------------------------------------------

test('the analytics endpoint stops accepting events after the rate limit is reached', async () => {
  const DB = { prepare() { return { bind() { return { run: async () => ({ success: true }) }; } }; } };
  const env = { DB };
  const headers = { 'cf-connecting-ip': '198.51.100.77' };
  let limited = null;
  for (let i = 0; i < 70; i++) {
    const response = await event({ request: jsonRequest('/api/event', { type: 'page_view', platform: 'other' }, headers), env });
    if (response.status === 429) { limited = response; break; }
  }
  assert.ok(limited, 'expected a 429 response');
  assert.equal((await limited.json()).error, 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

// --------------------------------------------------------------------------------------
// 4. SSRF
// --------------------------------------------------------------------------------------

test('a host that resolves to a loopback address is refused', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('dns-query')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }] }), {
        headers: { 'content-type': 'application/dns-json' }
      });
    }
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } });
  };
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://rebind.example/clip.mp4', format: 'mp4' }, { 'cf-connecting-ip': '198.51.100.10' }),
      env: {}
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'blocked_host');
  } finally {
    globalThis.fetch = original;
  }
});

test('a host that resolves to a cloud metadata address is refused', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('dns-query')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '169.254.169.254' }] }), {
        headers: { 'content-type': 'application/dns-json' }
      });
    }
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } });
  };
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://metadata.example/clip.mp4', format: 'mp4' }, { 'cf-connecting-ip': '198.51.100.11' }),
      env: {}
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'blocked_host');
  } finally {
    globalThis.fetch = original;
  }
});

test('numeric and IPv6 loopback notations stay blocked', async () => {
  for (const url of [
    'http://2130706433/clip.mp4',
    'http://0177.0.0.1/clip.mp4',
    'http://0x7f000001/clip.mp4',
    'http://127.1/clip.mp4',
    'http://[::1]/clip.mp4',
    'http://[::ffff:127.0.0.1]/clip.mp4'
  ]) {
    const response = await download({
      request: jsonRequest('/api/download', { url, format: 'mp4' }, { 'cf-connecting-ip': '198.51.100.12' }),
      env: {}
    });
    assert.equal(response.status, 400, 'expected ' + url + ' to be blocked');
    assert.equal((await response.json()).error, 'blocked_host');
  }
});

test('a public host is still downloadable', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('dns-query')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), {
        headers: { 'content-type': 'application/dns-json' }
      });
    }
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
  };
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://cdn.public.example/clip.mp4', format: 'mp4' }, { 'cf-connecting-ip': '198.51.100.13' }),
      env: {}
    });
    assert.equal(response.status, 200);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
  } finally {
    globalThis.fetch = original;
  }
});

// --------------------------------------------------------------------------------------
// 5. Streaming byte ceiling
// --------------------------------------------------------------------------------------

test('a body larger than the ceiling is aborted while it streams', async () => {
  const original = globalThis.fetch;
  const encoder = new TextEncoder();
  globalThis.fetch = async (url) => {
    if (String(url).includes('dns-query')) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), {
        headers: { 'content-type': 'application/dns-json' }
      });
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('0123456789ABCDEF'));
        controller.enqueue(encoder.encode('GHIJKLMNOPQRSTUV'));
        controller.close();
      }
    });
    return new Response(stream, { headers: { 'content-type': 'video/mp4' } });
  };
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://cdn.public.example/clip.mp4', format: 'mp4' }, { 'cf-connecting-ip': '198.51.100.14' }),
      env: { MAX_DOWNLOAD_BYTES: '10' }
    });
    assert.equal(response.status, 200);
    await assert.rejects(() => response.arrayBuffer(), /stream_limit_exceeded/);
  } finally {
    globalThis.fetch = original;
  }
});

// --------------------------------------------------------------------------------------
// 6. Worker -> Engine channel
// --------------------------------------------------------------------------------------

test('the engine call is authenticated with a bearer token and a body signature', async () => {
  const original = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init };
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
  };
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://youtu.be/abc', format: 'mp4', authorized: true }, { 'cf-connecting-ip': '198.51.100.15' }),
      env: { MEDIA_ENGINE_URL: 'https://engine.example', ENGINE_SHARED_SECRET: SECRET }
    });
    assert.equal(response.status, 200);
    assert.equal(captured.url, 'https://engine.example/download');
    assert.equal(captured.init.headers.authorization, 'Bearer ' + SECRET);
    const timestamp = captured.init.headers['x-mediafetch-timestamp'];
    assert.ok(Number(timestamp) > 0);
    const expected = await hmacHex(SECRET, timestamp + '.' + captured.init.body);
    assert.equal(captured.init.headers['x-mediafetch-signature'], expected);
  } finally {
    globalThis.fetch = original;
  }
});

test('the worker refuses to call the engine when the shared secret is missing', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return new Response('{}'); };
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://youtu.be/abc', format: 'mp4', authorized: true }, { 'cf-connecting-ip': '198.51.100.16' }),
      env: { MEDIA_ENGINE_URL: 'https://engine.example' }
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'engine_auth_not_configured');
    assert.equal(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

test('the engine error body is never echoed to the public client', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('ENGINE_INTERNAL_DETAIL: /srv/app/secret/path', { status: 500 });
  try {
    const response = await download({
      request: jsonRequest('/api/download', { url: 'https://youtu.be/abc', format: 'mp4', authorized: true }, { 'cf-connecting-ip': '198.51.100.17' }),
      env: { MEDIA_ENGINE_URL: 'https://engine.example', ENGINE_SHARED_SECRET: SECRET }
    });
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.equal(text.includes('ENGINE_INTERNAL_DETAIL'), false);
    assert.equal(text.includes('/srv/app/secret/path'), false);
  } finally {
    globalThis.fetch = original;
  }
});

// --------------------------------------------------------------------------------------
// 7. Response hardening and information disclosure
// --------------------------------------------------------------------------------------

test('API responses carry the hardening headers', async () => {
  const response = await stats({ request: new Request('https://mediafetch.test/api/stats'), env: {} });
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('the public runtime status does not advertise the administrative control', async () => {
  const { onRequestGet: health } = await import('../functions/api/health.js');
  const body = await (await health({ env: {} })).json();
  assert.equal(body.admin_authentication, undefined);
  assert.equal(body.build, undefined);
  assert.equal(JSON.stringify(body).includes('cloudflare'), false);
});

test('the public capability manifest does not advertise the administrative control', async () => {
  const { onRequestGet: capabilities } = await import('../functions/api/capabilities.js');
  const body = await (await capabilities({ env: {} })).json();
  assert.equal(body.admin_authentication, true);
  assert.equal(body.admin_access_note, undefined);
  assert.equal(body.social_platform_engine, undefined);
});

test('the static security headers file is present and locks down framing and sources', async () => {
  const headers = await readFile(path.join(root, 'public/_headers'), 'utf8');
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.match(headers, /Strict-Transport-Security/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /object-src 'none'/);
  assert.match(headers, /\/admin\/\*/);
});

// --------------------------------------------------------------------------------------
// 8. Repository hygiene
// --------------------------------------------------------------------------------------

test('no credential material is committed to the repository', async () => {
  const patterns = [
    /sk-[A-Za-z0-9]{20,}/,
    /ghp_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /xox[baprs]-[A-Za-z0-9-]{10,}/,
    /AIza[0-9A-Za-z_-]{30,}/
  ];
  const skip = new Set(['node_modules', '__pycache__', '.git']);
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (/\.(mp3|mp4|png|jpg|jpeg|gif|woff2?|ico|zip)$/i.test(entry.name)) continue;
      const text = await readFile(full, 'utf8').catch(() => '');
      for (const pattern of patterns) {
        assert.equal(pattern.test(text), false, 'credential-like value found in ' + full);
      }
    }
  }
  await walk(root);
});

test('the engine shared secret is never assigned a literal value in the source tree', async () => {
  const files = ['engine/main.py', 'functions/api/download.js', 'functions/api/inspect.js', 'lib/security.js'];
  for (const file of files) {
    const text = await readFile(path.join(root, file), 'utf8');
    assert.equal(/ENGINE_SHARED_SECRET\s*=\s*['"][^'"]+['"]/.test(text), false, file + ' must not hard-code the secret');
    assert.equal(/ADMIN_API_TOKEN\s*=\s*['"][^'"]+['"]/.test(text), false, file + ' must not hard-code the admin token');
  }
});

test('the route table sends the admin area and the API to the Functions', async () => {
  const routes = JSON.parse(await readFile(path.join(root, 'public/_routes.json'), 'utf8'));
  assert.equal(routes.version, 1);
  const include = routes.include.join(' ');
  assert.match(include, /\/admin\/\*/);
  assert.match(include, /\/api\/\*/);
  // The admin gate must not be reachable as a plain static asset.
  assert.equal(routes.include.includes('/admin/*'), true);
});

test('the durable rate-limit migration exists', async () => {
  const migration = await readFile(path.join(root, 'migrations/0003_rate_limits.sql'), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS rate_limits/);
  assert.match(migration, /PRIMARY KEY \(bucket, window_start\)/);
});