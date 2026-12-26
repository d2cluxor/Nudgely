import { handleAppWebhook } from '@/lib/app-webhooks';
import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ key: string }> };

export async function POST(request: Request, ctx: Ctx) {
  return handleAppWebhook(request, await ctx.params, {
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
