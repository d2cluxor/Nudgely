'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { shopifyClient } from '@nudgely/adapters';
import { shopifyAppHandle, shopifyBillingTestMode, shopifyPricingMode } from '@nudgely/core';
import {
  BillingError,
  cancelShopifyBilling,
  shopifyManagedPricingTarget,
  startShopifyBilling,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership, verificationBlock } from '@/lib/session';
import { appBaseUrl } from '@/lib/shopify';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof BillingError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Only the workspace owner can pay or change the plan.';
  return null;
}

/** Pay for a plan through the brand's Shopify bill: sends the browser to Shopify's approval page. */
export async function startShopifyBillingAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  // Managed pricing: Shopify's own plan page, never a charge we create.
  if (shopifyPricingMode(process.env) === 'managed') return openShopifyPlansAction(slug, _prev);
  let url: string;
  try {
    const r = await startShopifyBilling(
      appPool(),
      credentialVault(),
      await actorFor(slug),
      { plan: String(form.get('plan') ?? '') },
      {
        api: shopifyClient(),
        test: shopifyBillingTestMode(process.env),
        returnUrl: (id) => `${appBaseUrl()}/w/${slug}/settings/billing/shopify-return?charge=${id}`,
      },
    );
    url = r.url;
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  redirect(url);
}

/**
 * Shopify App Pricing (SHOPIFY_PRICING_MODE=managed): open Shopify's hosted plan page for the
 * linked store. The plan the merchant picks there reaches us through the app_subscriptions/update
 * webhook and Shopify's API; nothing is charged by Nudgely.
 */
export async function openShopifyPlansAction(slug: string, _prev: FormState): Promise<FormState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  if (shopifyPricingMode(process.env) !== 'managed')
    return { error: 'Choose a plan below to pay through Shopify.' };
  let url: string;
  try {
    url = await shopifyManagedPricingTarget(
      appPool(),
      await actorFor(slug),
      shopifyAppHandle(process.env),
    );
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  redirect(url);
}

/** Stop the Shopify charge; the plan works until the paid period ends. */
export async function cancelShopifyBillingAction(slug: string): Promise<FormState> {
  try {
    await cancelShopifyBilling(appPool(), credentialVault(), await actorFor(slug), shopifyClient());
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/billing`);
  return { ok: true };
}
