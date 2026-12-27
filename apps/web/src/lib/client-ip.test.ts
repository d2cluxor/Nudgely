import { describe, expect, it } from 'vitest';
import { cleanIp, clientIp, ipBucket } from './client-ip';

const h = (o: Record<string, string>) => new Headers(o);

describe('clientIp', () => {
  it('uses X-Real-IP, which nginx sets itself', () => {
    expect(clientIp(h({ 'x-real-ip': '203.0.113.9' }), undefined)).toBe('203.0.113.9');
  });

  it('ignores a spoofed left-most X-Forwarded-For entry', () => {
    // The client sent "1.2.3.4"; nginx appended the real address.
    const headers = h({ 'x-forwarded-for': '1.2.3.4, 203.0.113.9' });
    expect(clientIp(headers, undefined)).toBe('203.0.113.9');
    expect(
      clientIp(h({ 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '203.0.113.9' }), undefined),
    ).toBe('203.0.113.9');
  });

  it('prefers the configured trusted header and never falls back past it', () => {
    const headers = h({ 'cf-connecting-ip': '198.51.100.7', 'x-real-ip': '10.0.0.1' });
    expect(clientIp(headers, 'cf-connecting-ip')).toBe('198.51.100.7');
    expect(clientIp(h({ 'x-real-ip': '10.0.0.1' }), 'cf-connecting-ip')).toBeNull();
  });

  it('returns null for garbage or missing headers', () => {
    expect(clientIp(h({}), undefined)).toBeNull();
    expect(clientIp(h({ 'x-real-ip': 'not-an-ip' }), undefined)).toBeNull();
    expect(clientIp(h({ 'x-forwarded-for': '1.2.3.4, evil' }), undefined)).toBeNull();
  });

  it('normalises IPv4-mapped and upper-case IPv6 addresses', () => {
    expect(cleanIp('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(cleanIp('2001:DB8::1')).toBe('2001:db8::1');
  });
});

describe('ipBucket', () => {
  it('groups IPv6 by /64 and leaves IPv4 alone', () => {
    expect(ipBucket('203.0.113.9')).toBe('203.0.113.9');
    expect(ipBucket('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:0db8:0001:0002::/64');
    expect(ipBucket('2001:db8:1:2::9')).toBe('2001:0db8:0001:0002::/64');
    expect(ipBucket('2001:db8::1')).toBe('2001:0db8:0000:0000::/64');
  });
});
