// Public, truthful feature manifest for the current MediaFetch build.
//
// The manifest describes product features only. It never lists internal bindings,
// deployment identifiers, secrets or the state of an administrative control.

import { json } from '../../lib/security.js';

export async function onRequestGet({ env } = {}) {
  let analytics = false;
  if (env?.DB) {
    try { await env.DB.prepare('SELECT 1 AS ok').first(); analytics = true; }
    catch { analytics = false; }
  }
  return json({
    product: 'MediaFetch',
    build: '19',
    language: ['ar', 'en'],
    link_inspection: true,
    platform_recognition: ['youtube', 'facebook', 'instagram', 'tiktok', 'x'],
    bundled_sample_downloads: [
      { id: 'sample-mp4', format: 'mp4', path: '/samples/mediafetch-demo.mp4' },
      { id: 'sample-mp3', format: 'mp3', path: '/samples/mediafetch-demo.mp3' }
    ],
    social_platform_downloads: Boolean(env?.MEDIA_ENGINE_URL),
    direct_remote_media_download: true,
    direct_media_max_bytes: 104857600,
    remote_url_conversion: false,
    analytics_api: true,
    analytics,
    admin_authentication: true,
    admin_dashboard_ui: true
  });
}
