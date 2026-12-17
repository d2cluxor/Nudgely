import { describe, expect, it } from 'vitest';
import { readConfig } from './config';

describe('worker config', () => {
  it('prefers the worker URL and applies defaults', () => {
    expect(readConfig({ DATABASE_URL: 'a', DATABASE_URL_WORKER: 'w' })).toEqual({
      databaseUrl: 'w',
      poolSize: 24,
      healthPort: null,
      shutdownTimeoutMs: 30_000,
      queues: { segments: 4, campaigns: 4, analytics: 2, commerce: 4, journeys: 4, webhooks: 4 },
    });
  });

  it('rejects missing or bad values', () => {
    expect(() => readConfig({})).toThrow(/DATABASE_URL_WORKER/);
    expect(() => readConfig({ DATABASE_URL: 'a', WORKER_SEGMENT_CONCURRENCY: '0' })).toThrow(
      /between 1 and 32/,
    );
    expect(() =>
      readConfig({ DATABASE_URL: 'a', WORKER_SEGMENT_CONCURRENCY: '8', WORKER_DB_POOL: '18' }),
    ).toThrow(/must exceed/);
    expect(readConfig({ DATABASE_URL: 'a', WORKER_HEALTH_PORT: '3002' }).healthPort).toBe(3002);
  });
});
