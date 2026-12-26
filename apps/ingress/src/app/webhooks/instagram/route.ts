import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { handleInstagramWebhook } from '@/lib/instagram';
import { handleWhatsAppVerify } from '@/lib/whatsapp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const verifyToken = () =>
  process.env.META_IG_WEBHOOK_VERIFY_TOKEN || process.env.META_WEBHOOK_VERIFY_TOKEN || '';

export function GET(request: Request) {
  return handleWhatsAppVerify(request, verifyToken());
}

export function POST(request: Request) {
  return handleInstagramWebhook(request, {
    // Instagram Login apps have their own app secret; fall back to the Meta app secret.
    appSecrets: [
      process.env.META_IG_APP_SECRET || process.env.META_APP_SECRET || '',
      process.env.META_IG_APP_SECRET_PREVIOUS ?? '',
    ],
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
