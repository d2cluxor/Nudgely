import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { handleSubscriptionWebhook } from '@/lib/subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ gateway: string; workspaceId: string }> };

export async function POST(request: Request, ctx: Ctx) {
  return handleSubscriptionWebhook(request, await ctx.params, {
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
