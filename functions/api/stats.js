// Aggregate project statistics.
//
// This endpoint exposes the analytics database, so it requires an authenticated
// administrator. Unauthenticated requests are refused before any query runs.
//
//   POST /api/stats  (Cloudflare Access service token, or ADMIN_API_TOKEN)

import { authenticateAdmin, enforceRateLimit, error, json } from '../../lib/security.js';

export async function onRequestGet({ request, env }) {
  const auth = await authenticateAdmin(request, env);
  if (!auth.ok) {
    const headers = auth.status === 401 ? { 'www-authenticate': 'Bearer realm="MediaFetch Admin"' } : {};
    return error(auth.code, auth.message, auth.status, headers);
  }

  const limit = await enforceRateLimit(env, request, { bucket: 'stats', limit: 120, windowSeconds: 60 });
  if (!limit.allowed) {
    return error('rate_limited', 'Too many requests. Please slow down.', 429, { 'retry-after': String(limit.retryAfter) });
  }

  if (!env?.DB) return error('analytics_unavailable', 'The analytics database is not configured.', 503);

  try {
    const [totals, byPlatform, byType, byCountry, byDevice, today, last7Days] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS events, COUNT(DISTINCT date(created_at)) AS active_days FROM events').first(),
      env.DB.prepare('SELECT platform, COUNT(*) AS count FROM events GROUP BY platform ORDER BY count DESC').all(),
      env.DB.prepare('SELECT event_type, COUNT(*) AS count FROM events GROUP BY event_type ORDER BY count DESC').all(),
      env.DB.prepare("SELECT country, COUNT(*) AS count FROM events GROUP BY country ORDER BY count DESC LIMIT 15").all(),
      env.DB.prepare('SELECT device, COUNT(*) AS count FROM events GROUP BY device ORDER BY count DESC').all(),
      env.DB.prepare("SELECT COUNT(*) AS events FROM events WHERE date(created_at) = date('now')").first(),
      env.DB.prepare(`WITH RECURSIVE days(day) AS (
        SELECT date('now','-6 days')
        UNION ALL SELECT date(day,'+1 day') FROM days WHERE day < date('now')
      )
      SELECT days.day, COUNT(events.id) AS count FROM days
      LEFT JOIN events ON date(events.created_at) = days.day
      GROUP BY days.day ORDER BY days.day`).all()
    ]);
    return json({
      totals,
      today,
      by_platform: byPlatform.results ?? [],
      by_type: byType.results ?? [],
      by_country: byCountry.results ?? [],
      by_device: byDevice.results ?? [],
      last_7_days: last7Days.results ?? []
    }, 200);
  } catch {
    return error('storage_error', 'The analytics database could not be read.', 500);
  }
}
