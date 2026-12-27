import { timingSafeEqual } from 'node:crypto';
import { databaseReachable, serviceHealth } from '@nudgely/db';
import { appPool } from '@/lib/db';

export const dynamic = 'force-dynamic';

function tokenOk(req: Request): boolean {
  const want = process.env.HEALTH_TOKEN ?? '';
  if (want.length < 24) return false;
  const auth = req.headers.get('authorization') ?? '';
  // Header only: a token in the URL would end up in access logs and monitor histories.
  const got = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whole-service status for an uptime monitor (DEPLOY.md, "Uptime checks"): worker ticking,
 * webhook and message backlogs, data clean-up. 200 when everything is fine, 503 with the
 * problems in plain words otherwise. Counts only, no customer data. Needs HEALTH_TOKEN (at least
 * 24 characters) as a Bearer token (Authorization header); without it the route does not exist.
 */
export async function GET(req: Request) {
  if (!tokenOk(req)) return new Response('Not found', { status: 404 });
  const headers = { 'cache-control': 'no-store' };
  if (!(await databaseReachable(appPool())))
    return Response.json(
      { status: 'down', problems: ['database unreachable'] },
      { status: 503, headers },
    );
  try {
    const h = await serviceHealth(appPool());
    return Response.json(
      { service: 'nudgely', ...h },
      { status: h.status === 'ok' ? 200 : 503, headers },
    );
  } catch {
    return Response.json(
      { status: 'down', problems: ['health query failed'] },
      { status: 503, headers },
    );
  }
}
