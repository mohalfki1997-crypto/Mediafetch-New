// Streams a publicly reachable direct media file to the browser.
// This endpoint does not extract media from social-platform pages or bypass access controls.
//
// Security controls applied here:
//   - same-origin only (blocks cross-site request forgery)
//   - per-client rate limiting
//   - SSRF screening of the target host, including a DNS resolution check
//   - a hard byte ceiling enforced WHILE the body streams, not only after it completes
//   - the engine channel is authenticated and the engine's error body is never echoed

import { enforceRateLimit, engineRequest, error, sameOriginOnly } from '../../lib/security.js';
import { isUnsafeRemoteHost } from '../../lib/ssrf.js';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const SOCIAL_HOSTS = [
  'youtube.com','youtu.be','facebook.com','fb.watch','instagram.com',
  'tiktok.com','x.com','twitter.com'
];
const MEDIA_TYPES = new Set([
  'video/mp4','video/webm','video/quicktime','video/x-m4v',
  'audio/mpeg','audio/mp4','audio/aac','audio/ogg','audio/wav','audio/flac',
  'application/octet-stream'
]);

export async function onRequestPost({ request, env }) {
  const MAX_BYTES = Number(env?.MAX_DOWNLOAD_BYTES) > 0 ? Number(env.MAX_DOWNLOAD_BYTES) : DEFAULT_MAX_BYTES;
  if (!sameOriginOnly(request)) {
    return error('cross_site_request_blocked', 'This endpoint only accepts same-origin requests.', 403);
  }

  const limit = await enforceRateLimit(env, request, { bucket: 'download', limit: 20, windowSeconds: 60 });
  if (!limit.allowed) {
    return error('rate_limited', 'Too many download requests. Please slow down.', 429, { 'retry-after': String(limit.retryAfter) });
  }

  let body;
  try { body = await request.json(); } catch { return error('invalid_json', 'Invalid JSON body.', 400); }
  if (!body || typeof body.url !== 'string' || body.url.length > 2048) {
    return error('invalid_url', 'Provide a media URL up to 2048 characters.', 400);
  }

  let url;
  try {
    url = new URL(body.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
  } catch { return error('invalid_url', 'Only valid HTTP or HTTPS URLs are accepted.', 400); }

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (isSocialHost(host)) {
    if (!body.authorized) {
      return error('authorization_required', 'Confirm that you own the content or have permission to download it.', 400);
    }
    if (!env?.MEDIA_ENGINE_URL) {
      return error('engine_not_configured', 'MediaFetch Engine is not connected yet.', 503);
    }
    const payload = {
      url: url.toString(),
      format: body.format,
      quality: body.quality || 'best',
      authorized: true
    };
    const engine = await engineRequest(env, '/download', JSON.stringify(payload), 120000);
    if (!engine.ok) {
      if (engine.code === 'engine_not_configured') return error('engine_not_configured', 'MediaFetch Engine is not connected yet.', 503);
      if (engine.code === 'engine_auth_not_configured') {
        return error('engine_auth_not_configured', 'The media engine authentication is not configured.', 503);
      }
      if (engine.code === 'engine_unavailable') return error('engine_unavailable', 'MediaFetch Engine could not be reached.', 502);
      return error('engine_download_failed', 'The media engine could not complete the download.', 502);
    }
    const upstream = engine.response;
    const headers = new Headers({
      'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
      'content-disposition': upstream.headers.get('content-disposition') || 'attachment; filename="mediafetch-download"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    });
    const length = upstream.headers.get('content-length');
    if (length) headers.set('content-length', length);
    return new Response(capStream(upstream.body, MAX_BYTES), { status: 200, headers });
  }

  if (isBlockedHost(host)) {
    return error('blocked_host', 'This host is not eligible for remote media fetching.', 400);
  }

  // Resolve the name and refuse any host that points at a private or metadata range.
  const dnsGuard = env?.SSRF_DNS_GUARD !== '0';
  const verdict = await isUnsafeRemoteHost(host, { dnsGuard });
  if (verdict.blocked) {
    return error('blocked_host', 'This host is not eligible for remote media fetching.', 400);
  }

  const ext = url.pathname.toLowerCase().split('.').pop();
  const videoExt = ['mp4','webm','mov','m4v'].includes(ext);
  const audioExt = ['mp3','m4a','aac','ogg','wav','flac'].includes(ext);
  if (!videoExt && !audioExt) {
    return error('not_direct_media', 'The URL must point directly to an MP4, WebM, MOV, M4V, MP3, M4A, AAC, OGG, WAV or FLAC file.', 422);
  }
  const requested = body.format === 'mp3' ? 'audio' : body.format === 'mp4' ? 'video' : null;
  if (!requested || (requested === 'video' && !videoExt) || (requested === 'audio' && !audioExt)) {
    return error('format_mismatch', 'The selected format does not match the direct media file. Conversion is not provided.', 422);
  }

  let upstream;
  try {
    upstream = await fetch(url.toString(), {
      method: 'GET', redirect: 'manual',
      headers: { 'Accept': 'video/*,audio/*,application/octet-stream;q=0.8' },
      signal: AbortSignal.timeout(20000)
    });
  } catch {
    return error('upstream_unavailable', 'The source could not be reached.', 502);
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel();
    return error('redirect_not_allowed', 'Redirected media URLs are not accepted. Use the final direct media URL.', 422);
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel();
    return error('upstream_error', `The source returned HTTP ${upstream.status}.`, 502);
  }
  const type = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!MEDIA_TYPES.has(type) || (requested === 'video' && !type.startsWith('video/') && type !== 'application/octet-stream') || (requested === 'audio' && !type.startsWith('audio/') && type !== 'application/octet-stream')) {
    await upstream.body.cancel();
    return error('unsupported_content_type', 'The source did not return a recognized media content type.', 415);
  }
  const length = Number(upstream.headers.get('content-length') || 0);
  if (length > MAX_BYTES) {
    await upstream.body.cancel();
    return error('file_too_large', 'Files larger than 100 MB are not supported by this endpoint.', 413);
  }

  const filename = safeFilename(url.pathname.split('/').pop() || `media.${ext}`);
  const headers = new Headers({
    'content-type': type === 'application/octet-stream' ? (videoExt ? 'video/mp4' : 'audio/mpeg') : type,
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  if (length) headers.set('content-length', String(length));
  return new Response(capStream(upstream.body, MAX_BYTES), { status: 200, headers });
}

/** Enforce the byte ceiling while the body is still streaming. */
function capStream(body, maxBytes) {
  if (!body) return body;
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { controller.close(); return; }
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        controller.error(new Error('stream_limit_exceeded'));
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    }
  });
}

function isSocialHost(host) {
  return SOCIAL_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`));
}
function isBlockedHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.includes(':')) return true; // reject IPv6 literals
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const p = host.split('.').map(Number);
    if (p.some(n => n > 255)) return true;
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
      (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
  }
  return false;
}
function safeFilename(name) {
  let decoded = name;
  try { decoded = decodeURIComponent(name); } catch {}
  return decoded.replace(/[\\/\r\n"\0]/g, '_').slice(0, 120) || 'media-download';
}
