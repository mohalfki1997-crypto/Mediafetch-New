// SSRF protection for the remote-media proxy.
//
// The WHATWG URL parser already normalises every numeric IPv4 notation (decimal, octal,
// hexadecimal, short form) into dotted-decimal, so literal addresses are handled by
// inspecting url.hostname. The residual risk is a public hostname whose DNS records
// point at a private, loopback or metadata address (localtest.me, 127.0.0.1.nip.io, ...).
// That case is handled by resolving the name through DNS-over-HTTPS and rejecting any
// answer that lands in a non-public range.
//
// Failure policy: a resolver outage fails OPEN (the download is attempted) so a
// third-party resolver outage cannot take the site down. A resolver that positively
// returns a private address always fails CLOSED.

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.packet.net',
  'metadata.platformequinix.com',
  'kubernetes.default',
  'kubernetes.default.svc'
]);

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.lan',
  '.corp',
  '.private',
  '.home.arpa'
];

// --------------------------------------------------------------------------------------
// Address classification
// --------------------------------------------------------------------------------------

export function isPrivateIPv4(octets) {
  const [a, b] = octets;
  if (a === 0) return true;                                 // 0.0.0.0/8
  if (a === 10) return true;                                // 10.0.0.0/8
  if (a === 127) return true;                               // 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;        // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true;                  // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true;         // 172.16.0.0/12
  if (a === 192 && b === 168) return true;                  // 192.168.0.0/16
  if (a === 192 && b === 0) return true;                    // 192.0.0.0/24 / 192.0.2.0/24
  if (a === 192 && b === 88) return true;                   // 192.88.99.0/24
  if (a === 198 && (b === 18 || b === 19)) return true;     // 198.18.0.0/15
  if (a >= 224) return true;                                // multicast + reserved
  return false;
}

/** Parse a dotted-decimal IPv4 string into octets, or null when it is not one. */
export function parseIPv4(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const octets = match.slice(1, 5).map((n) => Number(n));
  if (octets.some((n) => n > 255)) return null;
  return octets;
}

/** Expand an IPv6 literal into 16 bytes. Returns null when it cannot be parsed. */
export function parseIPv6(value) {
  let text = String(value || '');
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (!text.includes(':')) return null;

  // Expand an embedded dotted-quad tail (::ffff:127.0.0.1).
  text = text.replace(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u, (match) => {
    const octets = parseIPv4(match);
    if (!octets) return match;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    return hi + ':' + lo;
  });

  const halves = text.split('::');
  if (halves.length > 2) return null;

  const toGroups = (part) => (part === '' ? [] : part.split(':').map((g) => parseInt(g || '0', 16)));
  const left = toGroups(halves[0]);
  const right = halves.length === 2 ? toGroups(halves[1]) : [];
  if (left.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
  if (right.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;

  let groups;
  if (halves.length === 2) {
    const fill = 8 - left.length - right.length;
    if (fill < 0) return null;
    groups = [...left, ...Array(fill).fill(0), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  groups.forEach((group, index) => {
    bytes[index * 2] = (group >> 8) & 0xff;
    bytes[index * 2 + 1] = group & 0xff;
  });
  return bytes;
}

export function isPrivateIPv6(bytes) {
  const zeroPrefix = (count) => {
    for (let i = 0; i < count; i++) if (bytes[i] !== 0) return false;
    return true;
  };
  if (zeroPrefix(10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    // IPv4-mapped (::ffff:a.b.c.d) -> classify the embedded IPv4 address.
    return isPrivateIPv4([bytes[12], bytes[13], bytes[14], bytes[15]]);
  }
  if (zeroPrefix(15) && bytes[15] === 1) return true;                       // ::1
  if (zeroPrefix(16)) return true;                                          // ::
  if ((bytes[0] & 0xfe) === 0xfc) return true;                              // fc00::/7
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;         // fe80::/10
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32
  if (bytes[0] === 0xff) return true;                                       // ff00::/8 multicast
  return false;
}

// --------------------------------------------------------------------------------------
// Hostname screening
// --------------------------------------------------------------------------------------

/** Blocked hostnames and suffixes. Purely lexical, no network access. */
export function isBlockedHostname(host) {
  const name = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!name) return true;
  if (BLOCKED_HOSTNAMES.has(name)) return true;
  return BLOCKED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** True when the host is a literal address that points at a non-public range. */
export function isPrivateAddressLiteral(host) {
  const name = String(host || '').toLowerCase().replace(/\.$/, '');
  const v4 = parseIPv4(name);
  if (v4) return isPrivateIPv4(v4);
  const v6 = parseIPv6(name);
  if (v6) return isPrivateIPv6(v6);
  return false;
}

// --------------------------------------------------------------------------------------
// DNS-over-HTTPS resolution
// --------------------------------------------------------------------------------------

const dnsCache = new Map();
const DNS_TTL_MS = 60_000;
const DNS_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

// DNS record type codes as they appear in a DNS-over-HTTPS JSON answer.
const DNS_TYPE_CODES = { A: 1, AAAA: 28 };

async function dohQuery(name, type) {
  const wanted = DNS_TYPE_CODES[type] ?? type;
  const response = await fetch(DNS_ENDPOINT + '?name=' + encodeURIComponent(name) + '&type=' + type, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error('doh_http_' + response.status);
  const body = await response.json();
  if (!body || body.Status !== 0) return [];
  const answers = Array.isArray(body.Answer) ? body.Answer : [];
  return answers.filter((a) => Number(a.type) === wanted).map((a) => String(a.data || ''));
}

/** Resolve a hostname to its A and AAAA records. Returns null when resolution failed. */
export async function resolveHostname(hostname) {
  const name = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const cached = dnsCache.get(name);
  if (cached && Date.now() - cached.at < DNS_TTL_MS) return cached.value;

  let value = null;
  try {
    const [v4, v6] = await Promise.all([dohQuery(name, 'A'), dohQuery(name, 'AAAA')]);
    const addresses = [...v4, ...v6].filter(Boolean);
    value = addresses.length ? addresses : [];
  } catch {
    value = null; // resolver unavailable
  }
  dnsCache.set(name, { at: Date.now(), value });
  return value;
}

/**
 * Decide whether a remote host may be contacted.
 *
 * Returns { blocked: boolean, reason: string }.
 *  - blocked: true  -> the host must not be fetched.
 *  - blocked: false -> the host may be fetched.
 */
export async function isUnsafeRemoteHost(hostname, { dnsGuard = true } = {}) {
  const name = String(hostname || '').toLowerCase().replace(/\.$/, '');

  if (isBlockedHostname(name)) return { blocked: true, reason: 'blocked_hostname' };
  if (isPrivateAddressLiteral(name)) return { blocked: true, reason: 'private_address' };
  if (!dnsGuard) return { blocked: false, reason: 'dns_guard_disabled' };

  const addresses = await resolveHostname(name);
  if (addresses === null) return { blocked: false, reason: 'resolver_unavailable' };
  if (addresses.length === 0) return { blocked: false, reason: 'no_dns_answer' };

  for (const address of addresses) {
    const v4 = parseIPv4(address);
    if (v4 && isPrivateIPv4(v4)) return { blocked: true, reason: 'dns_private_address' };
    const v6 = parseIPv6(address);
    if (v6 && isPrivateIPv6(v6)) return { blocked: true, reason: 'dns_private_address' };
  }
  return { blocked: false, reason: 'public_address' };
}