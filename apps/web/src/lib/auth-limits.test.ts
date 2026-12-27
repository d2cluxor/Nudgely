import { describe, expect, it } from 'vitest';
import {
  AUTH_IP_RULES,
  authLimiterKey,
  ruleFor,
  normalEmail,
  tooManyMessage,
  waitText,
  withRetryAfter,
} from './auth-limits';

describe('auth limits', () => {
  it('has the agreed per-address rules', () => {
    expect(AUTH_IP_RULES['/sign-in/*']).toEqual({ window: 300, max: 10 });
    expect(AUTH_IP_RULES['/sign-up/*']).toEqual({ window: 3600, max: 5 });
    expect(AUTH_IP_RULES['/request-password-reset']).toEqual({ window: 3600, max: 10 });
  });

  it('skips local addresses only outside production; in production they share one bucket', () => {
    expect(authLimiterKey('203.0.113.9|/sign-in/email', true)).toBe('203.0.113.9|/sign-in/*');
    expect(authLimiterKey('2001:0db8:0000:0000:0000:0000:0000:0000|/sign-in/email', false)).toBe(
      '2001:0db8:0000:0000:0000:0000:0000:0000|/sign-in/*',
    );
    for (const local of [
      'no-trusted-ip',
      '127.0.0.1',
      '::1',
      '0000:0000:0000:0000:0000:0000:0000:0000',
    ]) {
      expect(authLimiterKey(`${local}|/sign-up/email`, false)).toBeNull();
      expect(authLimiterKey(`${local}|/sign-up/email`, true)).toBe('unknown-address|/sign-up/*');
    }
  });

  it('counts unknown paths under one key per address', () => {
    expect(ruleFor('/two-factor/verify-totp')).toBe('/two-factor/verify-totp');
    expect(ruleFor('/sign-up/email')).toBe('/sign-up/*');
    expect(ruleFor('/random-abc123')).toBe('*');
    expect(authLimiterKey('203.0.113.9|/random-abc123', true)).toBe('203.0.113.9|*');
  });

  it('normalises emails', () => {
    expect(normalEmail('  Asha@Example.COM ')).toBe('asha@example.com');
    expect(normalEmail('nope')).toBeNull();
    expect(normalEmail(42)).toBeNull();
  });

  it('says how long to wait in plain words', () => {
    expect(waitText(5)).toBe('a minute');
    expect(waitText(61)).toBe('2 minutes');
    expect(waitText(3600)).toBe('an hour');
    expect(waitText(7201)).toBe('3 hours');
    expect(tooManyMessage(300)).toBe('Too many attempts. Wait 5 minutes and try again.');
  });

  it('adds Retry-After and a clear message to Better Auth 429s', async () => {
    const res = await withRetryAfter(
      new Response(JSON.stringify({ message: 'Too many requests. Please try again later.' }), {
        status: 429,
        headers: { 'x-retry-after': '120', 'content-type': 'application/json' },
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('120');
    expect(await res.json()).toMatchObject({
      message: 'Too many attempts. Wait 2 minutes and try again.',
    });
    const ok = new Response('{}', { status: 200 });
    expect(await withRetryAfter(ok)).toBe(ok);
  });
});
