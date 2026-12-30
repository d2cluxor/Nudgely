import { NextResponse, type NextRequest } from 'next/server';
import { settlePayment } from '@nudgely/db';
import { platformBilling } from '@/lib/billing';
import { appPool } from '@/lib/db';
import { appBaseUrl } from '@/lib/shopify';
import { requireRealMembership as requireMembership } from '@/lib/session';

export const dynamic = 'force-dynamic';

/**
 * The gateway (Cashfree or Razorpay) sends the merchant back here after paying. Nothing in the
 * URL is trusted: we ask the gateway's API whether the link is paid. The worker checks again
 * every 5 minutes.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { membership } = await requireMembership(slug);
  const id = req.nextUrl.searchParams.get('payment') ?? '';
  const { gateway, supplier } = platformBilling();
  const r = await settlePayment(appPool(), membership.workspaceId, id, { gateway, supplier });
  const flag = r === 'paid' || r === 'already_paid' ? 'paid=1' : 'pending=1';
  return NextResponse.redirect(`${appBaseUrl()}/w/${slug}/settings/billing?${flag}`, 303);
}
