import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { handleSmsWebhook } from '@/lib/sms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ provider: string; key: string }> };

async function handle(request: Request, ctx: Ctx) {
  return handleSmsWebhook(request, await ctx.params, {
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}

export const POST = handle;
export const GET = handle;
