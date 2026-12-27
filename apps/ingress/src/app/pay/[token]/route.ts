import { ingressPool } from '@/lib/db';
import { overLimit, tooManyPage } from '@/lib/limits';
import { createPayDeps, handlePay } from '@/lib/pay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const wait = await overLimit(ingressPool(), 'pay', request);
  if (wait) return tooManyPage(wait);
  return handlePay(request, token, createPayDeps(ingressPool()), (event, fields) =>
    console.info(JSON.stringify({ event, ...fields })),
  );
}

export { handle as GET, handle as POST };
