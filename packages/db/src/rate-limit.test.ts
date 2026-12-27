import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createPool } from './with-workspace';
import { databaseReachable, hitRateLimit, hitRateLimitSoft, rateLimitBucket, serviceHealth } from './rate-limit';

const url = process.env.DATABASE_URL_TEST;

describe('rateLimitBucket', () => {
  it('hashes scope and key apart', () => {
    expect(rateLimitBucket('a', 'b')).toHaveLength(32);
    expect(rateLimitBucket('a', 'b').equals(rateLimitBucket('ab', ''))).toBe(false);
  });
});

describe.skipIf(!url)('shared rate limits against Postgres', () => {
  const pool = createPool(url!, 2);
  afterAll(() => pool.end());

  it('allows up to the limit, then refuses until the window resets', async () => {
    const key = randomUUID();
    const rule = { limit: 2, windowSeconds: 60 };
    const a = await hitRateLimit(pool, 'test', key, rule);
    const b = await hitRateLimit(pool, 'test', key, rule);
    const c = await hitRateLimit(pool, 'test', key, rule);
    expect([a.allowed, b.allowed, c.allowed]).toEqual([true, true, false]);
    expect(a.remaining).toBe(1);
    expect(c.remaining).toBe(0);
    expect(c.resetSeconds).toBeGreaterThan(0);
    // Another key is untouched.
    expect((await hitRateLimit(pool, 'test', randomUUID(), rule)).allowed).toBe(true);
  });

  it('lets requests through when the limiter itself fails', async () => {
    let seen = false;
    const r = await hitRateLimitSoft(pool, 'test', 'x', { limit: 0, windowSeconds: 60 }, () => (seen = true));
    expect(r.allowed).toBe(true);
    expect(seen).toBe(true);
  });
});

describe.skipIf(!url)('service health', () => {
  const pool = createPool(url!, 2);
  afterAll(() => pool.end());

  it('reports counts and plain-word problems', async () => {
    const h = await serviceHealth(pool);
    expect(['ok', 'degraded']).toContain(h.status);
    expect(Array.isArray(h.problems)).toBe(true);
    expect(h.status === 'ok').toBe(h.problems.length === 0);
    expect(typeof h.messages_stuck).toBe('number');
    expect(await databaseReachable(pool)).toBe(true);
  });
});
