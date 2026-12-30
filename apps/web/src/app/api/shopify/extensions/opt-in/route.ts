import { EXTENSION_CORS_HEADERS } from '@nudgely/core';
import { handleOptIn } from '@/lib/shopify-extensions';
import { shopifyExtDeps } from '@/lib/shopify-extensions-deps';

/** Thank-you / order status page WhatsApp opt-in block (A5): checkout session token. */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handle = async (req: Request) => {
  try {
    return await handleOptIn(req, shopifyExtDeps());
  } catch (err) {
    console.error('shopify extension error', err);
    return Response.json(
      { message: 'Something went wrong. Try again.' },
      { status: 500, headers: EXTENSION_CORS_HEADERS },
    );
  }
};

export const GET = handle;
export const POST = handle;
export const OPTIONS = handle;
