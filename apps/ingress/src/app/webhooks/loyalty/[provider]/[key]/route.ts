import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { handleLoyaltyWebhook } from '@/lib/loyalty';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ provider: string; key: string }> };

export async function POST(request: Request, ctx: Ctx) {
  return handleLoyaltyWebhook(request, await ctx.params, {
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
