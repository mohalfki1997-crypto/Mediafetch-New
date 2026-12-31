// Local preview server for MediaFetch.
//
// Serves the static site from public/ and routes /api/* and /admin/* to the real
// Pages Functions, with an in-memory stand-in for the D1 binding. It exists so the
// hardened build can be exercised exactly the way a browser exercises it, without a
// Cloudflare account.
//
// Usage:
//   ADMIN_API_TOKEN=local-token node tools/local-preview-server.mjs
//   then open http://127.0.0.1:8788/
//
// This file is a development tool. It is never deployed to Cloudflare.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const port = Number(process.env.PORT || 8788);
const adminToken = process.env.ADMIN_API_TOKEN || 'local-preview-admin-token';

const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
const health = (await load('functions/api/health.js')).onRequestGet;
const capabilities = (await load('functions/api/capabilities.js')).onRequestGet;
const inspect = (await load('functions/api/inspect.js')).onRequestPost;
const download = (await load('functions/api/download.js')).onRequestPost;
const event = (await load('functions/api/event.js')).onRequestPost;
const stats = (await load('functions/api/stats.js')).onRequestGet;
const admin = (await load('functions/admin/[[path]].js')).onRequest;

// --------------------------------------------------------------------------------------
// In-memory stand-in for the D1 binding
// --------------------------------------------------------------------------------------

function createMockD1() {
  const events = [];
  const rateCounters = new Map();
  return {
    prepare(sql) {
      if (/INSERT INTO events/i.test(sql)) {
        return { bind: (...values) => ({ run: async () => { events.push(values); return { success: true }; } }) };
      }
      if (/INSERT INTO rate_limits/i.test(sql)) {
        return { bind: (bucket) => ({
          run: async () => {
            const key = String(bucket);
            rateCounters.set(key, (rateCounters.get(key) || 0) + 1);
            return { success: true };
          }
        }) };
      }
      if (/SELECT count FROM rate_limits/i.test(sql)) {
        return { bind: (bucket) => ({ first: async () => ({ count: rateCounters.get(String(bucket)) || 1 }) }) };
      }
      if (/DELETE FROM rate_limits/i.test(sql)) return { bind: () => ({ run: async () => ({}) }) };
      if (/SELECT 1 AS ok/i.test(sql)) return { first: async () => ({ ok: 1 }) };
      if (/WITH RECURSIVE/i.test(sql)) {
        return { all: async () => ({ results: [] }) };
      }
      if (/COUNT\(\*\) AS events, COUNT\(DISTINCT/i.test(sql)) {
        return { first: async () => ({ events: events.length, active_days: events.length ? 1 : 0 }) };
      }
      if (/date\(created_at\) = date\('now'\)/i.test(sql)) {
        return { first: async () => ({ events: events.length }) };
      }
      if (/GROUP BY platform/i.test(sql)) {
        return { all: async () => ({ results: [{ platform: 'youtube', count: 1 }] }) };
      }
      if (/GROUP BY event_type/i.test(sql)) {
        return { all: async () => ({ results: [{ event_type: 'page_view', count: events.length }] }) };
      }
      if (/GROUP BY country/i.test(sql)) {
        return { all: async () => ({ results: [{ country: 'SD', count: events.length }] }) };
      }
      if (/GROUP BY device/i.test(sql)) {
        return { all: async () => ({ results: [{ device: 'desktop', count: events.length }] }) };
      }
      return { first: async () => ({}), all: async () => ({ results: [] }) };
    }
  };
}

// --------------------------------------------------------------------------------------
// Static asset serving, including the public/_headers rules
// --------------------------------------------------------------------------------------

let headerRules = [];

async function loadHeaderRules() {
  const text = await readFile(path.join(publicDir, '_headers'), 'utf8');
  headerRules = [];
  let current = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^[A-Za-z0-9-]+:/.test(trimmed)) {
      current = trimmed;
      headerRules.push({ pattern: current, headers: {} });
    } else if (current) {
      const index = trimmed.indexOf(':');
      headerRules[headerRules.length - 1].headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
    }
  }
}

function applyHeaderRules(pathname, headers) {
  for (const rule of headerRules) {
    const pattern = rule.pattern;
    let matched = false;
    if (pattern === '/*') matched = true;
    else if (pattern.endsWith('*')) matched = pathname.startsWith(pattern.slice(0, -1));
    else matched = pathname === pattern;
    if (matched) for (const [key, value] of Object.entries(rule.headers)) headers.set(key, value);
  }
}

async function serveAsset(request) {
  const url = new URL(request.url);
  let pathname = decodeURIComponent(url.pathname);
  let filePath = path.join(publicDir, pathname);
  if (!filePath.startsWith(publicDir)) return new Response('Forbidden', { status: 403 });
  try {
    const info = await import('node:fs/promises').then((fs) => fs.stat(filePath));
    if (info.isDirectory()) filePath = path.join(filePath, 'index.html');
  } catch {
    if (!path.extname(filePath)) filePath = path.join(filePath, 'index.html');
  }
  try {
    const body = await readFile(filePath);
    const type = filePath.endsWith('.html') ? 'text/html; charset=utf-8'
      : filePath.endsWith('.mp4') ? 'video/mp4'
      : filePath.endsWith('.mp3') ? 'audio/mpeg'
      : filePath.endsWith('.css') ? 'text/css; charset=utf-8'
      : filePath.endsWith('.js') ? 'text/javascript; charset=utf-8'
      : 'application/octet-stream';
    const headers = new Headers({ 'content-type': type });
    applyHeaderRules(pathname, headers);
    return new Response(body, { headers });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

// --------------------------------------------------------------------------------------
// Server
// --------------------------------------------------------------------------------------

await loadHeaderRules();

const env = {
  ADMIN_API_TOKEN: adminToken,
  DB: createMockD1(),
  ASSETS: { fetch: (request) => serveAsset(request) },
  SSRF_DNS_GUARD: process.env.SSRF_DNS_GUARD || '0'
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1'));
  const pathname = url.pathname;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const request = new Request(url.toString(), {
    method: req.method,
    headers: req.headers,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : body
  });

  const context = { request, env, next: async () => new Response('Not found', { status: 404 }) };
  let response = null;

  if (pathname === '/api/health') response = await health(context);
  else if (pathname === '/api/capabilities') response = await capabilities(context);
  else if (pathname === '/api/inspect') response = await inspect(context);
  else if (pathname === '/api/download') response = await download(context);
  else if (pathname === '/api/event') response = await event(context);
  else if (pathname === '/api/stats') response = await stats(context);
  else if (pathname === '/admin' || pathname.startsWith('/admin/')) response = await admin(context);
  else response = await serveAsset(request);

  const headers = new Headers(response.headers);
  applyHeaderRules(pathname, headers);
  const payload = Buffer.from(await response.arrayBuffer());
  headers.set('content-length', String(payload.length));
  res.writeHead(response.status, Object.fromEntries(headers.entries()));
  res.end(payload);
});

server.listen(port, '127.0.0.1', () => {
  console.log('MediaFetch local preview on http://127.0.0.1:' + port);
  console.log('ADMIN_API_TOKEN=' + adminToken);
});