import { ingressPool } from '@/lib/db';
import { overLimit, tooManyPage } from '@/lib/limits';
import { createSubPageDeps, handleSubPage } from '@/lib/subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const wait = await overLimit(ingressPool(), 'pay', request);
  if (wait) return tooManyPage(wait);
  return handleSubPage(request, token, createSubPageDeps(ingressPool()));
}

export { handle as GET, handle as POST };
