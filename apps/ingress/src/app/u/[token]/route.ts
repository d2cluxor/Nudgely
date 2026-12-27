import { ingressPool } from '@/lib/db';
import { createUnsubscribeDeps, handleUnsubscribe, isOneClickBody } from '@/lib/email';
import { overLimit, tooManyPage } from '@/lib/limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  // Mail apps send one-click unsubscribes from shared servers, so those get a much larger
  // allowance of their own (the body is chosen by the caller, so it cannot mean "no limit").
  const oneClick = request.method === 'POST' && isOneClickBody(await request.clone().text());
  const wait = await overLimit(
    ingressPool(),
    oneClick ? 'unsubscribeOneClick' : 'unsubscribe',
    request,
  );
  if (wait) return tooManyPage(wait);
  return handleUnsubscribe(request, token, createUnsubscribeDeps(ingressPool()), (event, fields) =>
    console.info(JSON.stringify({ event, ...fields })),
  );
}

export { handle as GET, handle as POST };
