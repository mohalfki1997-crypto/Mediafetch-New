// Browser verification for the hardened MediaFetch build.
//
// Drives the real UI in headless Chromium against the local preview server and checks
// that the core product behaviour still works and that no browser-level security
// control blocks the page.
//
// Usage: node tools/verify-browser.mjs

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright may only be installed globally; resolve it from the global module root
// so the script runs without adding a dependency to the project.
function loadPlaywright() {
  try {
    return createRequire(import.meta.url)('playwright');
  } catch {
    return createRequire('/usr/local/lib/node_modules/')('playwright');
  }
}
const { chromium } = loadPlaywright();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 8791;
const base = 'http://127.0.0.1:' + port;
const adminToken = 'browser-verify-token';

const results = [];
function check(name, passed, detail = '') {
  results.push({ name, passed, detail });
  console.log((passed ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  -- ' + detail : ''));
}

const server = spawn(process.execPath, [path.join(root, 'tools/local-preview-server.mjs')], {
  cwd: root,
  env: { ...process.env, PORT: String(port), ADMIN_API_TOKEN: adminToken },
  stdio: ['ignore', 'pipe', 'pipe']
});
server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

const browser = await chromium.launch();
const context = await browser.newContext();
const consoleIssues = [];
const page = await context.newPage();
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warning') consoleIssues.push(msg.type() + ': ' + msg.text());
});
page.on('pageerror', (err) => consoleIssues.push('pageerror: ' + err.message));

try {
  if (!(await waitForServer())) throw new Error('preview server did not start');

  // ---- home page -------------------------------------------------------------------
  await page.goto(base + '/', { waitUntil: 'load' });
  check('home page renders with the MediaFetch title', (await page.title()) === 'MediaFetch');
  check('capability status element is populated',
    (await page.locator('#capabilityStatus').innerText()).length > 10,
    await page.locator('#capabilityStatus').innerText());

  const securityHeaders = await page.evaluate(async () => {
    const res = await fetch('/');
    const out = {};
    res.headers.forEach((v, k) => { out[k] = v; });
    return out;
  });
  check('static responses carry X-Frame-Options: DENY', securityHeaders['x-frame-options'] === 'DENY', securityHeaders['x-frame-options']);
  check('static responses carry a Content-Security-Policy', Boolean(securityHeaders['content-security-policy']));

  // ---- link inspection -------------------------------------------------------------
  await page.fill('#url', 'https://download.samplelib.com/mp4/sample-5s.mp4');
  await page.selectOption('#format', 'mp4');
  await page.check('#authorized');
  await page.click('#go');
  await page.waitForFunction(() => {
    const text = document.getElementById('status').textContent;
    return text && !text.includes('جارٍ فحص');
  }, { timeout: 20000 });
  const statusText = await page.locator('#status').innerText();
  const platformText = await page.locator('#platform').innerText();
  check('link inspection recognises a non-platform media URL', platformText.includes('Other') || platformText.includes('مصدر'), platformText);
  check('link inspection returns an actionable message', statusText.length > 10, statusText);
  check('a direct media candidate is offered for download', await page.locator('#downloadLink').isVisible());

  // ---- real end-to-end download through the hardened endpoint -----------------------
  const downloadResult = await page.evaluate(async () => {
    const res = await fetch('/api/download', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://samplelib.com/mp4/sample-5s.mp4', format: 'mp4', authorized: true })
    });
    const buffer = await res.arrayBuffer();
    return { status: res.status, bytes: buffer.byteLength, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition') };
  });
  check('a real remote media file downloads end to end',
    downloadResult.status === 200 && downloadResult.bytes > 1000,
    JSON.stringify(downloadResult));
  check('the download is served as an attachment',
    (downloadResult.disposition || '').includes('attachment'), downloadResult.disposition || '');

  // ---- admin surface ---------------------------------------------------------------
  const anonStats = await page.evaluate(async () => {
    const res = await fetch('/api/stats');
    return { status: res.status, body: (await res.text()).slice(0, 200) };
  });
  check('the stats API refuses an anonymous browser request',
    anonStats.status === 401 || anonStats.status === 503, 'HTTP ' + anonStats.status);
  check('the stats API returns no analytics data to an anonymous caller',
    !anonStats.body.includes('by_platform'), anonStats.body);

  await page.goto(base + '/admin/', { waitUntil: 'load' });
  const deniedText = await page.locator('body').innerText();
  check('the admin page is blocked for an anonymous visitor',
    deniedText.includes('محمي') || deniedText.includes('authenticated'),
    deniedText.slice(0, 80).replace(/\n/g, ' '));
  check('the blocked admin page shows no statistics', !deniedText.includes('إجمالي الأحداث المسجلة'));

  await context.addCookies([{ name: 'mf_admin', value: adminToken, domain: '127.0.0.1', path: '/' }]);
  await page.goto(base + '/admin/', { waitUntil: 'load' });
  await page.waitForFunction(() => {
    const el = document.getElementById('state');
    return el && (el.textContent.includes('تم تحميل') || el.textContent.includes('تعذر'));
  }, { timeout: 15000 });
  const adminText = await page.locator('body').innerText();
  check('the admin dashboard loads for an authenticated administrator',
    adminText.includes('إجمالي الأحداث المسجلة'), adminText.slice(0, 60).replace(/\n/g, ' '));
  check('the admin dashboard reports a successful load',
    (await page.locator('#state').innerText()).includes('تم تحميل البيانات بنجاح'));

  await page.screenshot({ path: path.join(root, 'docs/preview-admin.png'), fullPage: true });
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.screenshot({ path: path.join(root, 'docs/preview-home.png'), fullPage: true });

  const cspIssues = consoleIssues.filter((i) => /Content Security Policy|Refused to/i.test(i));
  check('no Content-Security-Policy violations were logged', cspIssues.length === 0, cspIssues.join(' | '));

  // The verification deliberately probes /api/stats and /admin/ without credentials,
  // so the browser logs the expected 401 responses. Only unexpected errors count.
  const unexpected = consoleIssues.filter((i) => !/Failed to load resource/i.test(i));
  check('no unexpected console errors were logged', unexpected.length === 0, unexpected.join(' | '));
} catch (error) {
  check('browser verification ran without throwing', false, error.message);
} finally {
  await browser.close();
  server.kill('SIGTERM');
}

const failed = results.filter((r) => !r.passed);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' browser checks passed');
process.exit(failed.length === 0 ? 0 : 1);