import { NextResponse, type NextRequest } from 'next/server';
import { shopifyClient } from '@nudgely/adapters';
import { shopifyManagedPricingOptions } from '@nudgely/core';
import { confirmShopifyBilling } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';
import { appBaseUrl } from '@/lib/shopify';

export const dynamic = 'force-dynamic';

/**
 * Shopify sends the merchant back here after the plan charge's approval page (?charge=<our id>
 * &charge_id=<Shopify's>). Nothing in the URL is trusted: we ask Shopify's API which charges
 * are active. The worker checks again every 10 minutes. With Shopify App Pricing
 * (SHOPIFY_PRICING_MODE=managed) this is also the "Check my Shopify plan" link: a plan chosen on
 * Shopify's page is picked up here.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { membership } = await requireMembership(slug);
  const chargeId = req.nextUrl.searchParams.get('charge') ?? '';
  const managed = shopifyManagedPricingOptions(process.env);
  const r = await confirmShopifyBilling(
    appPool(),
    credentialVault(),
    membership.workspaceId,
    shopifyClient(),
    { ...(chargeId ? { chargeId } : {}), ...(managed ? { managed } : {}) },
  );
  const flag = r === 'active' ? 'paid=1' : r === 'ended' ? 'shopify=declined' : 'pending=1';
  return NextResponse.redirect(
    `${appBaseUrl()}/w/${slug}/settings/billing?${flag}#shopify-billing`,
    303,
  );
}
