import { ingressPool } from '@/lib/db';
import { createFollow, handleLinkClick } from '@/lib/links';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return handleLinkClick(request, code, createFollow(ingressPool()), (event, fields) =>
    console.info(JSON.stringify({ event, ...fields })),
  );
}

export { handle as GET, handle as HEAD };
