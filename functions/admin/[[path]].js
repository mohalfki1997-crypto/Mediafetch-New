// Gate for the /admin/* area.
//
// The admin dashboard is a static asset. This handler runs before the asset is served
// and refuses the request unless it carries a valid administrative credential
// (Cloudflare Access service token, or the ADMIN_API_TOKEN).
//
// The dashboard HTML itself contains no data - every figure is loaded from /api/stats,
// which applies the same check - so the sensitive surface is protected twice.

import { authenticateAdmin, SECURITY_HEADERS } from '../../lib/security.js';

const DENIED_HTML = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>MediaFetch - غير مصرح</title>
<style>:root{color-scheme:dark;--bg:#0b1020;--panel:#151f35;--line:#2b3857;--text:#f4f7ff;--muted:#aab6d0;--accent:#67e8c2}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,Arial;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{width:min(560px,92%);background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:32px}
h1{margin:0 0 10px;font-size:22px}.muted{color:var(--muted);line-height:1.8}a{color:var(--accent)}code{background:#0b1325;border:1px solid var(--line);border-radius:6px;padding:2px 6px;direction:ltr;display:inline-block}
</style></head><body><main><h1>الوصول إلى لوحة الإدارة محمي</h1>
<p class="muted">هذه الصفحة تتطلب هوية إدارية موثقة. سجّل الدخول عبر Cloudflare Access أو استخدم رمز الإدارة المعتمد في الترويسة.</p>
<p class="muted">This area requires an authenticated administrator session.</p>
<p><a href="/">العودة إلى الموقع / Back to the site</a></p>
</main></body></html>`;

export async function onRequest(context) {
  const { request, env } = context;

  const auth = await authenticateAdmin(request, env);
  if (!auth.ok) {
    const wantsHtml = (request.headers.get('accept') || '').includes('text/html');
    const status = auth.status === 503 ? 503 : 401;
    const headers = {
      ...SECURITY_HEADERS,
      'cache-control': 'no-store',
      'content-type': wantsHtml ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8'
    };
    if (!wantsHtml) {
      headers['content-type'] = 'application/json; charset=utf-8';
      return new Response(JSON.stringify({ error: auth.code, message: auth.message }), { status, headers });
    }
    return new Response(DENIED_HTML, { status, headers });
  }

  const assets = env?.ASSETS;
  if (!assets) {
    return new Response(JSON.stringify({ error: 'assets_unavailable', message: 'The static asset binding is not available.' }), {
      status: 503,
      headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    });
  }

  let response = await assets.fetch(request);
  if (response.status === 404) {
    // /admin/ is served from /admin/index.html; retry with the explicit path.
    const url = new URL(request.url);
    if (!url.pathname.endsWith('/index.html')) {
      const fallback = new URL(url.toString());
      fallback.pathname = fallback.pathname.replace(/\/$/, '') + '/index.html';
      response = await assets.fetch(new Request(fallback.toString(), request));
    }
  }

  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  headers.set('cache-control', 'no-store');
  headers.set('x-robots-tag', 'noindex, nofollow');
  return new Response(response.body, { status: response.status, headers });
}
