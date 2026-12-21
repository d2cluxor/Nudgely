import { ingressPool } from '@/lib/db';
import { createIngest } from '@/lib/ingest';
import { handleWhatsAppVerify, handleWhatsAppWebhook } from '@/lib/whatsapp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return handleWhatsAppVerify(request, process.env.META_WEBHOOK_VERIFY_TOKEN ?? '');
}

export function POST(request: Request) {
  return handleWhatsAppWebhook(request, {
    appSecrets: [process.env.META_APP_SECRET ?? '', process.env.META_APP_SECRET_PREVIOUS ?? ''],
    verifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN ?? '',
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
