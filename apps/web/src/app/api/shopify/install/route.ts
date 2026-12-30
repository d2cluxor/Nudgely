import { NextResponse, type NextRequest } from 'next/server';
import { can, normalizeShopDomain, SHOPIFY_SCOPES, shopifyInstallUrl } from '@nudgely/core';
import { requireRealMembership as requireMembership } from '@/lib/session';
import {
  appBaseUrl,
  newState,
  shopifyAppConfigured,
  shopifyRedirectUri,
  STATE_COOKIE,
  stateCookieOptions,
} from '@/lib/shopify';

export const dynamic = 'force-dynamic';

/** Start the Shopify OAuth install for a workspace: /api/shopify/install?slug=…&shop=… */
export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get('slug') ?? '';
  if (!/^[a-z0-9-]{1,64}$/.test(slug)) return NextResponse.redirect(`${appBaseUrl()}/workspaces`);
  // Started from the setup wizard: come back there afterwards.
  const from = req.nextUrl.searchParams.get('from') === 'setup' ? 'setup' : null;
  const back = (code: string) =>
    NextResponse.redirect(
      `${appBaseUrl()}/w/${slug}/${from ? 'setup?step=store&' : 'settings/store?'}shopify_error=${code}`,
    );
  const { membership } = await requireMembership(slug);
  if (!can(membership.role, 'stores.manage')) return back('forbidden');
  if (!shopifyAppConfigured()) return back('not_configured');
  const shop = normalizeShopDomain(req.nextUrl.searchParams.get('shop') ?? '');
  if (!shop) return back('bad_shop');
  const { nonce, cookie } = newState(slug, shop, from);
  const res = NextResponse.redirect(
    shopifyInstallUrl({
      shop,
      clientId: process.env.SHOPIFY_API_KEY ?? '',
      scopes: SHOPIFY_SCOPES,
      redirectUri: shopifyRedirectUri(),
      state: nonce,
    }),
  );
  res.cookies.set(STATE_COOKIE, cookie, stateCookieOptions);
  return res;
}
