import { ingressPool } from '@/lib/db';
import { createPhotoDeps, handleReviewPhoto } from '@/lib/subscriptions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  return handleReviewPhoto(file, createPhotoDeps(ingressPool()));
}
