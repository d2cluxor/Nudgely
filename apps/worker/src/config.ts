export interface WorkerConfig {
  databaseUrl: string;
  poolSize: number;
  healthPort: number | null;
  shutdownTimeoutMs: number;
  queues: Record<string, number>;
}

const int = (
  v: string | undefined,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number => {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
};

/** Reads and validates worker settings. Fails fast at start rather than mid-job. */
export function readConfig(env: Record<string, string | undefined>): WorkerConfig {
  const databaseUrl = env.DATABASE_URL_WORKER || env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL_WORKER (or DATABASE_URL) is required');
  const segments = int(env.WORKER_SEGMENT_CONCURRENCY, 'WORKER_SEGMENT_CONCURRENCY', 1, 32, 4);
  const campaigns = int(env.WORKER_CAMPAIGN_CONCURRENCY, 'WORKER_CAMPAIGN_CONCURRENCY', 1, 32, 4);
  const analytics = int(env.WORKER_ANALYTICS_CONCURRENCY, 'WORKER_ANALYTICS_CONCURRENCY', 1, 16, 2);
  const commerce = int(env.WORKER_COMMERCE_CONCURRENCY, 'WORKER_COMMERCE_CONCURRENCY', 1, 16, 4);
  const journeys = int(env.WORKER_JOURNEY_CONCURRENCY, 'WORKER_JOURNEY_CONCURRENCY', 1, 16, 4);
  const webhooks = int(env.WORKER_WEBHOOK_CONCURRENCY, 'WORKER_WEBHOOK_CONCURRENCY', 1, 16, 4);
  const busy = segments + campaigns + analytics + commerce + journeys + webhooks;
  const poolSize = int(env.WORKER_DB_POOL, 'WORKER_DB_POOL', 2, 80, Math.max(4, busy + 2));
  if (poolSize < busy + 1)
    throw new Error(
      'WORKER_DB_POOL must exceed the total queue concurrency (sweeps need a connection too)',
    );
  const port = int(env.WORKER_HEALTH_PORT, 'WORKER_HEALTH_PORT', 0, 65535, 0);
  return {
    databaseUrl,
    poolSize,
    healthPort: port || null,
    shutdownTimeoutMs: int(
      env.WORKER_SHUTDOWN_TIMEOUT_MS,
      'WORKER_SHUTDOWN_TIMEOUT_MS',
      1000,
      600_000,
      30_000,
    ),
    queues: { segments, campaigns, analytics, commerce, journeys, webhooks },
  };
}
