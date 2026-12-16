import { createPool, type Pool } from '@nudgely/db';

let pool: Pool | undefined;

/**
 * Ingress connects as a login role that is a member of app_ingress only (doc 00 §6.5).
 * Small pool: Vercel functions are short-lived; Supavisor does the real pooling.
 */
export function ingressPool(): Pool {
  const url = process.env.INGRESS_DATABASE_URL;
  if (!url) throw new Error('INGRESS_DATABASE_URL is not set');
  pool ??= createPool(url, 3);
  return pool;
}
