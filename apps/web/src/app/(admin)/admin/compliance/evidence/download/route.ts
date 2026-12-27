import { SecurityProgramError, exportEvidence } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { staffForRoute } from '@/lib/staff';

const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

/** Evidence CSV for auditors (owner staff only; each export is logged in Postgres). */
export async function GET(req: Request) {
  const who = await staffForRoute(['owner']);
  if ('status' in who) {
    const msg =
      who.status === 401
        ? 'Sign in first.'
        : who.status === 403
          ? 'Confirm your two-step sign-in code in the console first.'
          : 'Not found';
    return new Response(msg, { status: who.status, headers: TEXT });
  }
  const q = new URL(req.url).searchParams;
  try {
    const out = await exportEvidence(
      appPool(),
      who.userId,
      q.get('kind') ?? '',
      q.get('from') ?? '',
      q.get('to') ?? '',
    );
    return new Response(out.csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${out.filename}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof SecurityProgramError)
      return new Response(err.message, {
        status: err.code === 'forbidden' ? 403 : 400,
        headers: TEXT,
      });
    throw err;
  }
}
