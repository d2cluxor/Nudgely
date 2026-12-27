import { isIP } from 'node:net';

/**
 * The caller's IP address, for rate limits and "last used from" notes.
 *
 * Behind our nginx (deploy/nginx/nudgely-proxy.conf) X-Real-IP is `$remote_addr`, set by nginx
 * itself, and nginx appends the same address as the LAST X-Forwarded-For entry. Anything to the
 * left of it was sent by the client and can be made up, so it is never used. Behind another
 * trusted proxy, CLIENT_IP_HEADER names the one header that proxy sets (for example
 * cf-connecting-ip); MOBILE_CLIENT_IP_HEADER is the older name for the same setting.
 * Returns null when no usable address is present.
 */
export function clientIp(
  headers: Headers,
  trustedHeader: string | undefined = process.env.CLIENT_IP_HEADER ||
    process.env.MOBILE_CLIENT_IP_HEADER ||
    undefined,
): string | null {
  if (trustedHeader) return lastAddress(headers.get(trustedHeader));
  return cleanIp(headers.get('x-real-ip')) ?? lastAddress(headers.get('x-forwarded-for'));
}

/** The right-most entry of a comma-separated list: the one our own proxy added. */
function lastAddress(value: string | null): string | null {
  if (!value) return null;
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return cleanIp(parts[parts.length - 1] ?? null);
}

/** A valid IPv4 or IPv6 address (IPv4-mapped IPv6 shortened to IPv4), or null. */
export function cleanIp(value: string | null | undefined): string | null {
  if (!value) return null;
  let s = value.trim();
  if (s.toLowerCase().startsWith('::ffff:') && isIP(s.slice(7)) === 4) s = s.slice(7);
  return isIP(s) ? s.toLowerCase() : null;
}

/**
 * The address as a rate-limit key: IPv6 callers are grouped by their /64 network (one home or
 * phone connection usually gets a whole /64, so per-address keys would let them rotate freely).
 */
export function ipBucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
    .join(':')}::/64`;
}
