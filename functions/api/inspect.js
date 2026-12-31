// Identifies a URL's hostname only. It does not fetch the URL or extract media.
//
// Security controls applied here:
//   - same-origin only (blocks cross-site request forgery)
//   - per-client rate limiting, because every social-platform check costs an engine call
//   - the engine channel is authenticated; the engine's own error text is not echoed back

import { callEngine, enforceRateLimit, error, json, sameOriginOnly } from '../../lib/security.js';

const PLATFORMS = [
  { id: "youtube", label: "YouTube", hosts: ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be"] },
  { id: "facebook", label: "Facebook", hosts: ["facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch", "www.fb.watch"] },
  { id: "instagram", label: "Instagram", hosts: ["instagram.com", "www.instagram.com"] },
  { id: "tiktok", label: "TikTok", hosts: ["tiktok.com", "www.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"] },
  { id: "x", label: "X", hosts: ["x.com", "www.x.com", "twitter.com", "www.twitter.com"] }
];

export async function onRequestPost({ request, env }) {
  if (!sameOriginOnly(request)) {
    return error('cross_site_request_blocked', 'This endpoint only accepts same-origin requests.', 403);
  }

  const limit = await enforceRateLimit(env, request, { bucket: 'inspect', limit: 30, windowSeconds: 60 });
  if (!limit.allowed) {
    return error('rate_limited', 'Too many link checks. Please slow down.', 429, { 'retry-after': String(limit.retryAfter) });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return error('invalid_json', 'Invalid JSON body.', 400);
  }
  if (!body || typeof body.url !== 'string' || body.url.length > 2048) {
    return error('invalid_url', 'Provide a URL up to 2048 characters.', 400);
  }
  let parsed;
  try {
    parsed = new URL(body.url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
  } catch {
    return error('invalid_url', 'Only valid HTTP or HTTPS URLs are accepted.', 400);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const match = PLATFORMS.find(p => p.hosts.includes(host));
  const format = ['mp4', 'mp3'].includes(body.format) ? body.format : null;
  if (match) {
    if (!body.authorized) {
      return error('authorization_required', 'أكد أنك تملك المحتوى أو لديك إذن بتنزيله.', 400,
        {}, { platform: match.id, platform_label: match.label, downloads_enabled: false });
    }
    if (!env?.MEDIA_ENGINE_URL) {
      return error('engine_not_configured', 'محرك المنصات غير مربوط بالخدمة بعد. يلزم نشر خدمة MediaFetch Engine وربط عنوانها.', 503,
        {}, { platform: match.id, platform_label: match.label, downloads_enabled: false });
    }
    const result = await callEngine(env, '/inspect', { url: parsed.toString(), authorized: true }, 25000);
    if (!result.ok) {
      const status = result.status === 503 ? 503 : 502;
      return error(result.code || 'engine_request_failed', 'تعذر فحص الرابط.', status,
        {}, { platform: match.id, platform_label: match.label, downloads_enabled: false });
    }
    return json({
      platform: match.id,
      platform_label: match.label,
      downloads_enabled: true,
      engine: true,
      info: result.data,
      message: 'تم استخراج معلومات الوسائط. اختر الصيغة والجودة ثم نزّل.'
    });
  }
  const quality = body.quality === 'original' ? 'original' : null;
  const path = parsed.pathname.toLowerCase();
  const ext = path.includes('.') ? path.split('.').pop() : '';
  const directVideo = ['mp4', 'webm', 'mov', 'm4v'].includes(ext);
  const directAudio = ['mp3', 'm4a', 'aac', 'ogg', 'wav', 'flac'].includes(ext);
  const directMedia = directVideo || directAudio;
  const requestedTypeMatches = (format === 'mp4' && directVideo) || (format === 'mp3' && directAudio);
  return json({
    platform: match?.id || 'other',
    platform_label: match?.label || 'Other / مصدر آخر',
    format,
    quality,
    direct_media_candidate: directMedia,
    direct_media_type: directVideo ? 'video' : directAudio ? 'audio' : null,
    requested_type_matches: requestedTypeMatches,
    downloads_enabled: directMedia && requestedTypeMatches,
    download_endpoint: directMedia && requestedTypeMatches ? '/api/download' : null,
    message: directMedia
      ? (requestedTypeMatches
        ? 'الرابط يبدو أنه يشير إلى ملف وسائط مباشر. يمكنك محاولة تنزيله عبر MediaFetch إذا كنت تملك حق الوصول إليه. الحد الأقصى 100 MB، ولا يوجد تحويل صيغ.'
        : 'امتداد الملف المباشر لا يطابق الصيغة المختارة. لا يوجد تحويل صيغ في هذه النسخة.')
      : 'تم التعرف على نطاق الرابط فقط. لم يتم جلب محتوى الرابط أو بدء تنزيل. روابط المنصات تحتاج تكاملاً مصرحاً به.'
  });
}
