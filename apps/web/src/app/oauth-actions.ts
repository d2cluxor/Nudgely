'use server';

import { revalidatePath } from 'next/cache';
import { OAuthError, revokeOAuthGrant } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { oauthEndpoints } from '@/lib/oauth';
import { approveConsent, consentKey, denyConsent } from '@/lib/oauth-consent';
import { getSession, requireRealMembership as requireMembership } from '@/lib/session';

/**
 * Allow or Cancel on /oauth/authorize, and Disconnect in Settings → Developer → Connected apps.
 * Every OAuth parameter comes from the signed consent ticket (lib/oauth-consent.ts), which is
 * bound to the signed-in user; the form only says which workspace. The browser is sent back to
 * the app by the page (window.location), so the CSP form-action list needs no app hosts.
 */
type Result = { url?: string; error?: string };
const SIGNED_OUT = 'You were signed out. Go back to the app and connect again.';
const key = () => consentKey(process.env.BETTER_AUTH_SECRET ?? '');

export async function approveOAuthAction(ticket: string, workspaceId: string): Promise<Result> {
  const session = await getSession();
  if (!session) return { error: SIGNED_OUT };
  return approveConsent(appPool(), {
    key: key(),
    ticket,
    userId: session.user.id,
    workspaceId,
    issuer: oauthEndpoints().issuer,
  });
}

export async function denyOAuthAction(ticket: string): Promise<Result> {
  const session = await getSession();
  if (!session) return { error: SIGNED_OUT };
  return denyConsent({
    key: key(),
    ticket,
    userId: session.user.id,
    issuer: oauthEndpoints().issuer,
  });
}

export async function revokeOAuthGrantAction(
  slug: string,
  grantId: string,
): Promise<{ ok?: boolean; error?: string }> {
  const { user, membership } = await requireMembership(slug);
  try {
    await revokeOAuthGrant(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      grantId,
    );
  } catch (err) {
    if (err instanceof OAuthError) return { error: err.message };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/developer`);
  return { ok: true };
}
