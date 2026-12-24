import { ingressPool } from '@/lib/db';
import { handleResendWebhook } from '@/lib/email';
import { createIngest } from '@/lib/ingest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: Request) {
  return handleResendWebhook(request, {
    secrets: [
      process.env.RESEND_WEBHOOK_SECRET ?? '',
      process.env.RESEND_WEBHOOK_SECRET_PREVIOUS ?? '',
    ],
    ingest: createIngest(ingressPool()),
    log: (event, fields) => console.info(JSON.stringify({ event, ...fields })),
  });
}
