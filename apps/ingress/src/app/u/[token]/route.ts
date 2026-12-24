import { ingressPool } from '@/lib/db';
import { createUnsubscribeDeps, handleUnsubscribe } from '@/lib/email';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handleUnsubscribe(request, token, createUnsubscribeDeps(ingressPool()), (event, fields) =>
    console.info(JSON.stringify({ event, ...fields })),
  );
}

export { handle as GET, handle as POST };
