import { ingressPool } from '@/lib/db';
import { createFollowCustom, handleCustomLink } from '@/lib/short-links';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A brand's custom short link: https://<link domain>/<slug> (migration 086). */
async function handle(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return handleCustomLink(request, slug, createFollowCustom(ingressPool()), (event, fields) =>
    console.info(JSON.stringify({ event, ...fields })),
  );
}

export { handle as GET, handle as HEAD };
