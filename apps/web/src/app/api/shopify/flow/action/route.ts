import { handleFlowAction } from '@/lib/shopify-extensions';
import { shopifyExtDeps } from '@/lib/shopify-extensions-deps';

/** Shopify Flow action runtime URL (A5): every Nudgely action posts here; `handle` says which. */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request) {
  try {
    return await handleFlowAction(req, shopifyExtDeps());
  } catch (err) {
    console.error('shopify flow action error', err);
    // 5xx: Flow retries the run later (and our run id makes the retry safe).
    return Response.json(
      { message: 'Nudgely had a problem. Shopify Flow will retry.' },
      { status: 500 },
    );
  }
}
