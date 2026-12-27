import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { overLimit, tooManyJson } from '@/lib/limits';
import { CORS, handleStorefrontEvents } from '@/lib/storefront';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  if (request.method === 'POST') {
    const wait = await overLimit(ingressPool(), 'storefront', request);
    if (wait) return tooManyJson(wait, CORS);
  }
  return handleStorefrontEvents(
    request,
    workspaceId,
    createIngest(ingressPool()),
    (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  );
}

export { handle as POST, handle as OPTIONS };
