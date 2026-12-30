import { NextResponse, type NextRequest } from 'next/server';
import { shopifyClient } from '@nudgely/adapters';
import { can, isShopDomain, missingScopes } from '@nudgely/core';
import { verifyShopifyQueryHmac } from '@nudgely/crypto';
import { connectShopifyStore, recordShopifySetup, StoreError } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireRealMembership as requireMembership } from '@/lib/session';
import {
  appBaseUrl,
  readState,
  shopifyWebhookUrl,
  STATE_COOKIE,
  storefrontBaseUrl,
} from '@/lib/shopify';

export const dynamic = 'force-dynamic';

/**
 * Shopify sends the merchant back here after they approve the app. We check Shopify's
 * signature and our state cookie, swap the code for an offline token, save the store, then
 * subscribe to webhooks and turn on the storefront pixel (best effort: shown on the Store page).
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const state = readState(req.cookies.get(STATE_COOKIE)?.value, q.get('state'));
  const done = (slug: string | null, query: string) => {
    const page = state?.from === 'setup' ? 'setup?step=store&' : 'settings/store?';
    const res = NextResponse.redirect(
      slug ? `${appBaseUrl()}/w/${slug}/${page}${query}` : `${appBaseUrl()}/workspaces`,
    );
    res.cookies.delete({ name: STATE_COOKIE, path: '/api/shopify' });
    return res;
  };
  if (!state) return done(null, '');
  const fail = (code: string) => done(state.slug, `shopify_error=${code}`);
  if (q.get('error')) return fail('denied');
  const shop = q.get('shop') ?? '';
  if (!isShopDomain(shop) || shop !== state.shop) return fail('bad_shop');
  if (
    !verifyShopifyQueryHmac(q, process.env.SHOPIFY_API_SECRET ?? '') &&
    !verifyShopifyQueryHmac(q, process.env.SHOPIFY_API_SECRET_PREVIOUS ?? '')
  )
    return fail('bad_signature');
  const { user, membership } = await requireMembership(state.slug);
  if (!can(membership.role, 'stores.manage')) return fail('forbidden');
  const actor = { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };

  const client = shopifyClient();
  let token: { accessToken: string; scope: string };
  let info: Awaited<ReturnType<typeof client.shopInfo>>;
  try {
    token = await client.exchangeCode(shop, q.get('code') ?? '');
    if (missingScopes(token.scope).length) return fail('scopes');
    info = await client.shopInfo(shop, token.accessToken);
  } catch {
    return fail('failed');
  }
  try {
    await connectShopifyStore(appPool(), credentialVault(), actor, {
      shop,
      accessToken: token.accessToken,
      scopes: token.scope
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      externalShopId: info.externalShopId || `shop:${shop}`,
      name: info.name,
      currency: info.currency,
      timezone: info.timezone,
    });
  } catch (err) {
    if (err instanceof StoreError)
      return fail(/another workspace/.test(err.message) ? 'exists' : 'other_store');
    throw err;
  }

  // Webhooks and the pixel: failures here don't undo the connection; the Store page shows them.
  const hookUrl = shopifyWebhookUrl();
  let webhooks: { created: number; failed: string[] } = {
    created: 0,
    failed: ['No public ingress address (INGRESS_PUBLIC_URL)'],
  };
  if (hookUrl) {
    try {
      webhooks = await client.registerWebhooks(shop, token.accessToken, hookUrl);
    } catch (err) {
      webhooks = { created: 0, failed: [err instanceof Error ? err.message : 'error'] };
    }
  }
  let pixel: 'created' | 'exists' | 'failed' = 'failed';
  const ingress = storefrontBaseUrl();
  if (ingress) {
    try {
      pixel = await client.createWebPixel(shop, token.accessToken, {
        accountID: membership.workspaceId,
        endpoint: ingress,
      });
    } catch {
      pixel = 'failed';
    }
  }
  await recordShopifySetup(appPool(), membership.workspaceId, { webhooks, pixel });
  return done(state.slug, 'connected=1');
}
