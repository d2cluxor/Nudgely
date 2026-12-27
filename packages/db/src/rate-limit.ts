import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { withRole } from './with-workspace';

/**
 * Shared fixed-window rate limits (migration 079). The count lives in Postgres, so every web,
 * ingress and worker process (and a restart) agrees. The key is hashed before it is sent, so no
 * raw IP address, email or token is stored. Works from any login role that may run
 * app.rate_limit_hit (app_user, app_ingress, app_auth): no workspace context is needed.
 */
export interface RateLimitRule {
  /** Most hits allowed in one window. */
  limit: number;
  /** Window length in seconds (1 to 86400). */
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Seconds until the window resets (at least 1). */
  resetSeconds: number;
}

/** The stored bucket for a scope (e.g. "signin") and a key (e.g. an IP address). */
export function rateLimitBucket(scope: string, key: string): Buffer {
  return createHash('sha256').update(`nudgely-rl\0${scope}\0${key}`).digest();
}

/** Counts one hit against scope+key and says whether it is still within the rule. */
export async function hitRateLimit(
  pool: Pool,
  scope: string,
  key: string,
  rule: RateLimitRule,
  cost = 1,
): Promise<RateLimitResult> {
  const r = await pool.query<{ allowed: boolean; remaining: number; reset_s: number }>(
    'select allowed, remaining, reset_s from app.rate_limit_hit($1, $2, $3, $4)',
    [rateLimitBucket(scope, key), rule.limit, rule.windowSeconds, cost],
  );
  const row = r.rows[0]!;
  return { allowed: row.allowed, remaining: row.remaining, resetSeconds: row.reset_s };
}

/**
 * Like hitRateLimit, but a database error lets the request through (a limiter outage must not
 * take sign-in or webhooks down) and is reported to onError.
 */
export async function hitRateLimitSoft(
  pool: Pool,
  scope: string,
  key: string,
  rule: RateLimitRule,
  onError?: (err: unknown) => void,
): Promise<RateLimitResult> {
  try {
    return await hitRateLimit(pool, scope, key, rule);
  } catch (err) {
    onError?.(err);
    return { allowed: true, remaining: rule.limit, resetSeconds: rule.windowSeconds };
  }
}

// -- service health ------------------------------------------------------------------------

export interface ServiceHealth {
  status: 'ok' | 'degraded';
  /** What is wrong, in plain words. Empty when status is ok. */
  problems: string[];
  worker_last_tick_s: number | null;
  webhooks_waiting: number;
  webhooks_failed_1h: number;
  messages_stuck: number;
  outbound_webhooks_failed_1h: number;
  retention_last_run_s: number | null;
}

/** Counts and ages only (migration 079): safe to hand to an uptime monitor. */
export async function serviceHealth(pool: Pool): Promise<ServiceHealth> {
  return withRole(pool, 'app_user', async (db) => {
    const r = await db.query<{ v: ServiceHealth }>('select app.service_health() as v');
    return r.rows[0]!.v;
  });
}

/** True when the database answers within timeoutMs. */
export async function databaseReachable(pool: Pool, timeoutMs = 3000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pool.query('select 1').then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
