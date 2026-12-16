import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { handleShopifyWebhook } from '@/lib/shopify';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: Request) {
  return handleShopifyWebhook(request, {
    secrets: [process.env.SHOPIFY_API_SECRET ?? '', process.env.SHOPIFY_API_SECRET_PREVIOUS ?? ''],
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
