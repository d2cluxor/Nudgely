import { handleMobile } from '@/lib/api-mobile';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Params = { params: Promise<{ path: string[] }> };

const devOrigins = () =>
  (process.env.MOBILE_DEV_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const handle = async (req: Request, { params }: Params) => {
  const res = await handleMobile(req, (await params).path);
  const origin = req.headers.get('origin') ?? '';
  if (origin && devOrigins().includes(origin)) {
    res.headers.set('access-control-allow-origin', origin);
    res.headers.set('vary', 'origin');
  }
  return res;
};

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;

/**
 * Preflight for the browser build of the phone app during development only (native apps send no
 * Origin). Origins come from MOBILE_DEV_ORIGINS (comma-separated).
 */
export async function OPTIONS(req: Request) {
  const origin = req.headers.get('origin') ?? '';
  if (!devOrigins().includes(origin)) return new Response(null, { status: 204 });
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, PUT, DELETE',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '600',
      vary: 'origin',
    },
  });
}
