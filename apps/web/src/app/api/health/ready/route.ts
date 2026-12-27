import { databaseReachable } from '@nudgely/db';
import { appPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

/**
 * Readiness for the load balancer and uptime monitors: 200 when this web process can reach the
 * database, 503 when it cannot. Public, and says nothing else.
 */
export async function GET() {
  const ok = await databaseReachable(appPool());
  return Response.json(
    { status: ok ? 'ok' : 'down', service: 'web', database: ok ? 'ok' : 'unreachable' },
    { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } },
  );
}
