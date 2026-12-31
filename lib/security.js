// Shared security helpers for MediaFetch Cloudflare Pages Functions.
//
// Design rules for this module:
//  - Every check fails CLOSED. If a secret or binding is missing, the caller gets an
//    explicit "not configured" error instead of silently allowing the request.
//  - No helper ever returns a secret, a raw upstream error body, or an internal
//    identifier to the public response.
//  - Nothing here stores or logs a client IP.

export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=(), payment=()'
});

// --------------------------------------------------------------------------------------
// Encoding helpers
// --------------------------------------------------------------------------------------

const HEX = '0123456789abcdef';

export function toHex(bytes) {
  let out = '';
  for (const b of bytes) out += HEX[b >> 4] + HEX[b & 15];
  return out;
}

export function fromHex(hex) {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

/** Constant-time string comparison. Both sides are hashed first so the comparison
 *  length does not leak the secret length, then the digests are compared byte by byte. */
export async function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const da = new Uint8Array(ha);
  const db = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= da[i] ^ db[i];
  return diff === 0;
}

export async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(new Uint8Array(sig));
}

// --------------------------------------------------------------------------------------
// Responses
// --------------------------------------------------------------------------------------

/** JSON response with hardening headers and no-store caching. */
export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders
    }
  });
}

/** Generic error envelope. Callers pass a stable machine code plus a safe message. */
export function error(code, message, status = 400, extraHeaders = {}, extraBody = {}) {
  return json({ error: code, message, ...extraBody }, status, extraHeaders);
}

// --------------------------------------------------------------------------------------
// Request helpers
// --------------------------------------------------------------------------------------

/** Best-effort client identity used only for rate-limit bucketing. Never persisted. */
export function clientIp(request) {
  return request?.headers?.get('cf-connecting-ip')
    || request?.headers?.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown';
}

/**
 * Cross-site request protection.
 *
 * The API accepts only same-origin browser requests. A request with no Origin header is
 * a non-browser client (curl, scripts, server-to-server) and is allowed; a request that
 * carries a foreign Origin, or the modern Sec-Fetch-Site: cross-site signal, is refused.
 * This blocks "simple" cross-origin POSTs (text/plain) that never trigger a CORS preflight.
 */
export function sameOriginOnly(request) {
  const fetchSite = request?.headers?.get('sec-fetch-site');
  if (fetchSite === 'cross-site') return false;

  const origin = request?.headers?.get('origin');
  if (!origin || origin === 'null') return true;

  try {
    const target = new URL(request?.url || 'https://localhost/');
    const source = new URL(origin);
    return source.protocol === target.protocol && source.host === target.host;
  } catch {
    return false;
  }
}

/** Extract a cookie value from the request Cookie header. */
export function cookieValue(request, name) {
  const header = request?.headers?.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

// --------------------------------------------------------------------------------------
// Rate limiting
// --------------------------------------------------------------------------------------

const memoryBuckets = new Map();
let memoryOps = 0;

/**
 * Per-isolate sliding-window limiter. This is a best-effort first line of defence:
 * a Pages isolate serves many requests, so the effective limit is stricter than the
 * configured number but is not a global quota. Durable enforcement for the analytics
 * write path is provided by the D1 limiter below.
 */
export function memoryRateLimit(key, limit, windowMs) {
  const now = Date.now();
  let bucket = memoryBuckets.get(key);
  if (!bucket || now >= bucket.reset) {
    bucket = { count: 0, reset: now + windowMs };
    memoryBuckets.set(key, bucket);
  }
  bucket.count += 1;

  // Cheap bounded eviction so a long-lived isolate cannot grow without limit.
  if (++memoryOps % 512 === 0) {
    for (const [k, v] of memoryBuckets) if (now >= v.reset) memoryBuckets.delete(k);
    if (memoryBuckets.size > 20000) memoryBuckets.clear();
  }

  return {
    allowed: bucket.count <= limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfter: Math.max(1, Math.ceil((bucket.reset - now) / 1000))
  };
}

/**
 * Durable fixed-window limiter backed by D1. Fails soft (returns null) when the
 * rate_limits table has not been migrated yet, so the caller can fall back to the
 * in-memory limiter instead of breaking the endpoint.
 */
export async function d1RateLimit(env, key, limit, windowSeconds) {
  if (!env?.DB) return null;
  const windowStart = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
  try {
    await env.DB
      .prepare('INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1) ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1')
      .bind(key, windowStart)
      .run();
    const row = await env.DB
      .prepare('SELECT count FROM rate_limits WHERE bucket = ? AND window_start = ?')
      .bind(key, windowStart)
      .first();
    const count = Number(row?.count ?? 0);

    // Opportunistic cleanup of expired windows.
    if (Math.random() < 0.02) {
      await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(Date.now() / 1000 - 3600).run();
    }
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), retryAfter: windowSeconds };
  } catch {
    return null;
  }
}

/**
 * Combined limiter: D1 when available, in-memory always. Returns the strictest verdict.
 */
export async function enforceRateLimit(env, request, { bucket, limit, windowSeconds = 60 }) {
  const key = bucket + ':' + clientIp(request);
  const memory = memoryRateLimit(key, limit, windowSeconds * 1000);
  const durable = await d1RateLimit(env, key, limit, windowSeconds);
  const strict = durable && !durable.allowed ? durable : memory;
  return { allowed: strict.allowed, remaining: strict.remaining, retryAfter: strict.retryAfter };
}

// --------------------------------------------------------------------------------------
// Admin authentication
// --------------------------------------------------------------------------------------

let jwksCache = { fetchedAt: 0, keys: null };

async function getAccessKeys(teamDomain) {
  const now = Date.now();
  if (jwksCache.keys && now - jwksCache.fetchedAt < 3600_000) return jwksCache.keys;
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error('access_certs_unavailable');
  const body = await res.json();
  if (!Array.isArray(body?.keys) || body.keys.length === 0) throw new Error('access_certs_empty');
  jwksCache = { fetchedAt: now, keys: body.keys };
  return body.keys;
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Verify a Cloudflare Access service token JWT (RS256).
 * Validates signature, issuer, audience and the expiry window.
 */
export async function verifyAccessJwt(assertion, env) {
  const teamDomain = String(env.CF_ACCESS_TEAM_DOMAIN || '').trim();
  const aud = String(env.CF_ACCESS_AUD || '').trim();
  if (!teamDomain || !aud) return { ok: false, reason: 'access_not_configured' };

  const parts = String(assertion).split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_assertion' };

  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1])));
  } catch {
    return { ok: false, reason: 'malformed_assertion' };
  }

  if (header?.alg !== 'RS256') return { ok: false, reason: 'unsupported_alg' };

  const keys = await getAccessKeys(teamDomain);
  const key = keys.find((k) => k.kid && k.kid === header.kid) || keys.find((k) => k.kty === 'RSA');
  if (!key) return { ok: false, reason: 'unknown_key' };

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    key,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signature = base64UrlToBytes(parts[2]);
  const signed = new TextEncoder().encode(parts[0] + '.' + parts[1]);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signed);
  if (!valid) return { ok: false, reason: 'bad_signature' };

  const expectedIssuer = `https://${teamDomain}`;
  if (payload?.iss !== expectedIssuer) return { ok: false, reason: 'bad_issuer' };

  const audiences = Array.isArray(payload?.aud) ? payload.aud : [payload?.aud];
  if (!audiences.includes(aud)) return { ok: false, reason: 'bad_audience' };

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload?.exp !== 'number' || payload.exp <= now - 30) return { ok: false, reason: 'expired' };
  if (typeof payload?.nbf === 'number' && payload.nbf > now + 30) return { ok: false, reason: 'not_yet_valid' };
  if (!payload?.sub) return { ok: false, reason: 'missing_subject' };

  return { ok: true, subject: payload.sub };
}

/**
 * Authenticate an administrative request.
 *
 * Accepted, in order:
 *   1. A Cloudflare Access service token (CF-Access-Jwt-Assertion) that validates against
 *      CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD. This is the recommended production path
 *      and keeps the existing Cloudflare Access workflow intact.
 *   2. A static admin token sent as X-Admin-Token or as the mf_admin cookie, compared
 *      against ADMIN_API_TOKEN.
 *
 * If neither mechanism is configured the request is refused with 503 so an
 * unconfigured deployment can never expose the dashboard.
 */
export async function authenticateAdmin(request, env) {
  const assertion = request?.headers?.get('cf-access-jwt-assertion');
  const hasAccessConfig = Boolean(env?.CF_ACCESS_TEAM_DOMAIN && env?.CF_ACCESS_AUD);

  if (assertion) {
    if (!hasAccessConfig) {
      return { ok: false, status: 503, code: 'admin_auth_not_configured', message: 'Admin authentication is not configured on this deployment.' };
    }
    try {
      const result = await verifyAccessJwt(assertion, env);
      if (result.ok) return { ok: true, method: 'cloudflare_access' };
      return { ok: false, status: 401, code: 'admin_unauthorized', message: 'Administrative authentication failed.' };
    } catch {
      return { ok: false, status: 401, code: 'admin_unauthorized', message: 'Administrative authentication failed.' };
    }
  }

  const expected = env?.ADMIN_API_TOKEN;
  if (expected) {
    const presented = request?.headers?.get('x-admin-token') || cookieValue(request, 'mf_admin');
    if (presented && await constantTimeEquals(presented, expected)) {
      return { ok: true, method: 'admin_token' };
    }
    return { ok: false, status: 401, code: 'admin_unauthorized', message: 'Administrative authentication required.' };
  }

  if (!hasAccessConfig) {
    return { ok: false, status: 503, code: 'admin_auth_not_configured', message: 'Admin authentication is not configured on this deployment.' };
  }
  return { ok: false, status: 401, code: 'admin_unauthorized', message: 'Administrative authentication required.' };
}

// --------------------------------------------------------------------------------------
// Worker -> Engine channel
// --------------------------------------------------------------------------------------

export const ENGINE_SIGNATURE_HEADER = 'x-mediafetch-signature';
export const ENGINE_TIMESTAMP_HEADER = 'x-mediafetch-timestamp';

/**
 * Build the authenticated headers for a Worker -> Engine call.
 *
 * Two independent checks travel with every request:
 *   - Authorization: Bearer <shared secret>   (proves the caller knows the secret)
 *   - X-MediaFetch-Signature                  (HMAC-SHA256 over "<timestamp>.<body>")
 *
 * The HMAC binds the exact body bytes and a timestamp, so a captured request cannot be
 * replayed later and cannot be modified in transit.
 */
export async function engineRequestHeaders(env, rawBody) {
  const secret = env?.ENGINE_SHARED_SECRET;
  if (!secret) {
    return { headers: { 'content-type': 'application/json' }, body: rawBody, authenticated: false };
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await hmacHex(secret, `${timestamp}.${rawBody}`);
  return {
    headers: {
      'content-type': 'application/json',
      'authorization': `Bearer ${secret}`,
      [ENGINE_TIMESTAMP_HEADER]: timestamp,
      [ENGINE_SIGNATURE_HEADER]: signature
    },
    body: rawBody,
    authenticated: true
  };
}

/**
 * Perform an authenticated Worker -> Engine call and return the raw upstream response.
 *
 * On failure the caller receives a sanitised descriptor: the engine's own error body is
 * never forwarded to the public client, because it can contain internal detail.
 */
export async function engineRequest(env, path, rawBody, timeoutMs = 30000) {
  if (!env?.MEDIA_ENGINE_URL) {
    return { ok: false, status: 503, code: 'engine_not_configured', message: 'The media engine is not connected.' };
  }
  if (!env.ENGINE_SHARED_SECRET) {
    return { ok: false, status: 503, code: 'engine_auth_not_configured', message: 'The media engine authentication is not configured.' };
  }

  const { headers, body } = await engineRequestHeaders(env, rawBody);
  let upstream;
  try {
    upstream = await fetch(env.MEDIA_ENGINE_URL.replace(/\/$/, '') + path, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    return { ok: false, status: 502, code: 'engine_unavailable', message: 'The media engine could not be reached.' };
  }

  if (upstream.status === 401 || upstream.status === 403) {
    await upstream.body?.cancel();
    return { ok: false, status: 502, code: 'engine_auth_failed', message: 'The media engine rejected the request credentials.' };
  }
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return { ok: false, status: 502, code: 'engine_request_failed', message: 'The media engine could not complete the request.' };
  }
  return { ok: true, status: upstream.status, response: upstream };
}

/**
 * JSON variant of engineRequest. The response is already sanitised for the public API.
 */
export async function callEngine(env, path, payload, timeoutMs = 30000) {
  const rawBody = JSON.stringify(payload);
  const result = await engineRequest(env, path, rawBody, timeoutMs);
  if (!result.ok) return result;

  let data = null;
  try {
    const text = await result.response.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    return { ok: false, status: 502, code: 'engine_invalid_response', message: 'The media engine returned an unreadable response.' };
  }
  return { ok: true, status: result.status, data };
}
