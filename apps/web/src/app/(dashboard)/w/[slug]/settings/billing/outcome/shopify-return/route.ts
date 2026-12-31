import { NextResponse, type NextRequest } from 'next/server';
import { shopifyClient } from '@nudgely/adapters';
import { confirmShopifyOutcome } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';
import { appBaseUrl } from '@/lib/shopify';

export const dynamic = 'force-dynamic';

/**
 * Shopify sends the owner back here after the outcome subscription's approval page
 * (?enrolment=<our id>&charge_id=<Shopify's>). Nothing in the URL is trusted: we ask Shopify's API
 * for the subscription's status and enrol only when it is ACTIVE. Declined or expired approvals
 * end the request; the daily outcome job checks pending ones again.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { membership } = await requireMembership(slug);
  const enrolmentId = req.nextUrl.searchParams.get('enrolment') ?? '';
  const r = await confirmShopifyOutcome(
    appPool(),
    credentialVault(),
    membership.workspaceId,
    shopifyClient(),
    enrolmentId ? { enrolmentId } : {},
  );
  const flag =
    r === 'active' ? 'shopify=active' : r === 'ended' ? 'shopify=declined' : 'shopify=pending';
  return NextResponse.redirect(`${appBaseUrl()}/w/${slug}/settings/billing/outcome?${flag}`, 303);
}
