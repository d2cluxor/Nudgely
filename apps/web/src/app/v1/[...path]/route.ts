import { handleApi } from '@/lib/api-v1';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Params = { params: Promise<{ path: string[] }> };
const handle = async (req: Request, { params }: Params) => handleApi(req, (await params).path);

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const PUT = handle;
export const DELETE = handle;
