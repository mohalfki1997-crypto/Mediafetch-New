// Public, non-sensitive runtime status.
//
// This endpoint never exposes database details, internal identifiers, deployment
// configuration or the presence of an administrative control, which would tell an
// attacker which protections are in place.

import { json } from '../../lib/security.js';

export async function onRequestGet({ env }) {
  let analytics = 'not_configured';
  if (env?.DB) {
    try {
      await env.DB.prepare('SELECT 1 AS ok').first();
      analytics = 'connected';
    } catch {
      analytics = 'unavailable';
    }
  }
  return json({
    service: 'mediafetch-api',
    status: 'online',
    analytics,
    downloads: 'direct_media_and_samples',
    social_platform_downloads: Boolean(env?.MEDIA_ENGINE_URL)
  });
}
