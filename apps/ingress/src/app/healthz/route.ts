import { databaseReachable } from '@nudgely/db';
import { ingressPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

/** Liveness; with ?ready=1 also checks the database (503 when it cannot be reached). */
export async function GET(req: Request) {
  if (new URL(req.url).searchParams.get('ready') !== '1')
    return Response.json({ status: 'ok', service: 'ingress' });
  const ok = await databaseReachable(ingressPool());
  return Response.json(
    { status: ok ? 'ok' : 'down', service: 'ingress', database: ok ? 'ok' : 'unreachable' },
    { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store' } },
  );
}
