import type { Pool } from '@nudgely/db';
import { describe, expect, it, vi } from 'vitest';
import { isOneClickBody } from './email';
import { overLimit, tooManyJson, tooManyPage } from './limits';

const poolAnswering = (allowed: boolean) => {
  const query = vi.fn(async () => ({ rows: [{ allowed, remaining: 0, reset_s: 42 }] }));
  return { pool: { query } as unknown as Pool, query };
};
const req = (headers: Record<string, string>) => new Request('https://go.test/pay/x', { headers });

describe('overLimit', () => {
  it('counts by the address nginx reported, not the spoofed one', async () => {
    const { pool, query } = poolAnswering(true);
    expect(await overLimit(pool, 'pay', req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.5' }))).toBe(
      null,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns the wait when over the limit', async () => {
    const { pool } = poolAnswering(false);
    expect(await overLimit(pool, 'pay', req({ 'x-real-ip': '203.0.113.5' }))).toBe(42);
  });

  it('lets the request through when the limiter fails', async () => {
    const pool = {
      query: vi.fn(async () => {
        throw new Error('db down');
      }),
    } as unknown as Pool;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await overLimit(pool, 'storefront', req({ 'x-real-ip': '203.0.113.5' }))).toBe(null);
    err.mockRestore();
  });

  it('skips requests without an address only outside production; in production they share one limit', async () => {
    const before = process.env.APP_ENV;
    try {
      process.env.APP_ENV = 'test';
      const { pool: p2, query } = poolAnswering(false);
      expect(await overLimit(p2, 'storefront', req({}))).toBe(null);
      expect(query).not.toHaveBeenCalled();
      delete process.env.APP_ENV;
      const { pool: p3, query: q3 } = poolAnswering(false);
      expect(await overLimit(p3, 'storefront', req({}))).toBe(42);
      expect(q3).toHaveBeenCalledTimes(1);
    } finally {
      if (before === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = before;
    }
  });
});

describe('429 responses', () => {
  it('carry Retry-After and the page rules', () => {
    const page = tooManyPage(30);
    expect(page.status).toBe(429);
    expect(page.headers.get('retry-after')).toBe('30');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const json = tooManyJson(10, { 'access-control-allow-origin': '*' });
    expect(json.headers.get('retry-after')).toBe('10');
    expect(json.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('isOneClickBody', () => {
  it('spots RFC 8058 one-click requests', () => {
    expect(isOneClickBody('List-Unsubscribe=One-Click')).toBe(true);
    expect(isOneClickBody('a=1&List-Unsubscribe=One-Click')).toBe(true);
    expect(isOneClickBody('')).toBe(false);
  });
});
