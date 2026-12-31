// Records a coarse analytics event.
//
// The endpoint accepts only same-origin requests, applies a durable per-client rate
// limit, and stores exactly the allowlisted columns. It never stores an IP address,
// a full URL, a raw User-Agent string or any request body field beyond the allowlist.

import { enforceRateLimit, error, json, sameOriginOnly } from '../../lib/security.js';

const TYPES = new Set(['page_view', 'link_check', 'sample_download_click']);
const PLATFORMS = new Set(['youtube', 'facebook', 'instagram', 'tiktok', 'x', 'other']);

function deviceClass(ua = '') {
  if (/tablet|ipad/i.test(ua)) return 'tablet';
  if (/mobile|android|iphone/i.test(ua)) return 'mobile';
  if (ua) return 'desktop';
  return 'unknown';
}

export async function onRequestPost({ request, env }) {
  if (!sameOriginOnly(request)) {
    return error('cross_site_request_blocked', 'This endpoint only accepts same-origin requests.', 403);
  }

  const limit = await enforceRateLimit(env, request, { bucket: 'event', limit: 60, windowSeconds: 60 });
  if (!limit.allowed) {
    return error('rate_limited', 'Too many events. Please slow down.', 429, { 'retry-after': String(limit.retryAfter) });
  }

  let body;
  try { body = await request.json(); } catch { return error('invalid_json', 'Invalid JSON body.', 400); }
  if (!body || !TYPES.has(body.type) || !PLATFORMS.has(body.platform ?? 'other')) {
    return error('invalid_event', 'Unsupported event type or platform.', 400);
  }
  if (!env?.DB) return error('analytics_unavailable', 'The analytics database is not configured.', 503);

  // Store only coarse metadata supplied by Cloudflare/request headers; never store IP, full URL, or raw UA.
  const country = /^[A-Z]{2}$/.test(request.cf?.country ?? '') ? request.cf.country : 'unknown';
  const device = deviceClass(request.headers.get('user-agent') ?? '');
  try {
    await env.DB.prepare('INSERT INTO events (event_type, platform, country, device) VALUES (?, ?, ?, ?)')
      .bind(body.type, body.platform ?? 'other', country, device).run();
    return json({ ok: true }, 202);
  } catch {
    return error('storage_error', 'The analytics database could not be written.', 500);
  }
}
